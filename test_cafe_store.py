from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from cafe_store import capture
from pilot_store import PilotStore
from platform_client import Companion

URL = "https://job-boards.greenhouse.io/demo/jobs/123"
JOB = dict(title="Engineer", company="Example", category="one-page", canonical=URL, applyUrl=URL + "?ref=one")
JR = dict(id="jr123", title="Engineer", company="Example", matchScore=93, applyUrl=URL.replace("job-boards", "boards"),
          sourceUrl="https://jobright.ai/jobs/info/jr123")


class CafeTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = PilotStore(Path(tmp.name) / "test.db")

    def test_atomic_applicant_inventory_and_handoff(self):
        with ThreadPoolExecutor(3) as pool:
            states = list(pool.map(lambda _: capture(self.store, "A", None, JOB)["status"], range(3)))
        self.assertCountEqual(states, ["added", "duplicate", "duplicate"])
        self.assertEqual(capture(self.store, "B", None, JOB)["status"], "added")
        self.assertEqual(capture(self.store, "A", None, dict(JOB, canonical=URL+"4", applyUrl=URL+"4"))["status"], "added")
        jobs = self.store.scrape_list(applicant="A")["jobs"]
        self.assertEqual(len(jobs), 2)
        self.assertEqual(jobs[0]["discoverySource"], "hiringcafe")
        self.assertIsNone(jobs[0]["matchScore"])
        self.assertEqual(self.store.scrape_handoff_add("A", [jobs[0]["id"]])["accepted"], 1)
        self.assertEqual(self.store.scrape_clear("one-page", applicant="A", below_score=80), 0)

    def test_scored_first(self):
        prior = self.store.scrape_upsert(JR, "A")
        self.assertEqual(capture(self.store, "A", None, JOB)["status"], "duplicate")
        self.assertEqual(self.store.scrape_list(applicant="A")["jobs"], [prior])

    def test_scored_second(self):
        capture(self.store, "A", None, JOB)
        first = self.store.scrape_list(applicant="A")["jobs"][0]
        self.store.scrape_upsert(JR, "A")
        self.assertEqual(self.store.scrape_list(applicant="A")["jobs"], [dict(first, matchScore=93)])

    def test_ashby_tracking_and_scope(self):
        url = "https://jobs.ashbyhq.com/demo/01234567-89ab-cdef-0123-456789abcdef"
        job = dict(JOB, canonical=url+"/application", applyUrl=url+"?utm_source=test")
        scope = Companion(self.store).bind("A", "https://example.org", "space", 7, "device")["scope"]
        self.assertEqual(capture(self.store, "A", scope, job)["status"], "added")
        self.assertEqual(capture(self.store, "A", scope, dict(job, applyUrl=url))["status"], "duplicate")
        self.assertEqual(self.store.scrape_list(applicant="A", scope=scope)["jobs"][0]["category"], "one-page")
        self.assertFalse(self.store.scrape_list(applicant="A")["jobs"])
        with self.assertRaises(ValueError):
            capture(self.store, "B", scope, job)

    def test_invalid_and_applied(self):
        with self.assertRaises(ValueError):
            capture(self.store, "A", None, dict(JOB, applyUrl="https://evil.example.org/123"))
        with self.store.transaction() as db:
            db.execute("INSERT INTO submissions VALUES (?,?,?,?,?,?,?,?,?)",
                       ("a","greenhouse/demo/123",URL,"Example","Engineer","submitted","id","fixture","now"))
        self.assertEqual(capture(self.store, "A", None, JOB)["status"], "applied")
        self.assertFalse(self.store.scrape_list(applicant="A")["jobs"])
        self.assertEqual(capture(self.store, "A", None, JOB, skip_applied=False)["status"], "added")

    def test_saved_links_isolation_resolution_and_reopen(self):
        from cafe_store import discovery_links
        link = "https://hiringcafe.com/job/engineer-example"
        item = {"link": link, "reason": "restricted"}
        review = {"action": "review"}
        discovery_links(self.store, "A", None, {"updates": [item, item]})
        other = PilotStore(self.store.path)
        self.assertEqual(discovery_links(other, "A", None, review)["total"], 1)
        self.assertEqual(discovery_links(other, "B", None, review)["total"], 0)
        self.assertEqual(discovery_links(other, "A", None, {"links": [link]})["known"], {link: None})
        scope = Companion(other).bind("A", "https://example.org", "space", 7, "device")["scope"]
        self.assertEqual(discovery_links(other, "A", scope, review)["total"], 0)
        discovery_links(other, "A", None, {"updates": [dict(item, target=URL, reason="resolved"), item]})
        self.assertEqual(discovery_links(other, "A", None, review)["total"], 0)
        self.assertEqual(discovery_links(other, "A", None, {"links": [link]})["known"], {link: URL})
        with self.assertRaises(ValueError):
            discovery_links(other, "A", None, {"links": [link + "?token=x"]})
        self.assertFalse(other.scrape_list(applicant="A")["jobs"])

    def test_retry_backoff_and_claims(self):
        from cafe_store import discovery_links
        from unittest.mock import patch
        origin = "https://hiringcafe.com"
        links = [origin + "/job/item-" + str(i) for i in range(7)]

        def call(owner="A", **payload):
            return discovery_links(self.store, owner, None, dict(origin=origin, **payload))

        with patch("time.time", return_value=100000) as clock:
            call(updates=[dict(link=url, reason="restricted") for url in links])
            self.assertEqual(call(retry=True)["due"], [])
            block = call(blocked="limited", retryAfter=900)
            self.assertEqual(block["retryAt"], 100900000)
            clock.return_value += 600
            self.assertEqual(call(retry=True)["due"], [])
            call(updates=[dict(link=url, reason="restricted") for url in links])
            clock.return_value += 301
            self.assertEqual(call("B", retry=True)["due"], [])
            first = call(retry=True)["due"]
            second = call(retry=True)["due"]
            self.assertEqual(len(first), 5)
            self.assertEqual(first + second, links)
            self.assertFalse(call(retry=True)["due"])
            call(updates=[dict(link=links[0], reason="resolved", target=URL)])
            self.assertEqual(call(action="review")["total"], 6)
            self.assertEqual(call(blocked="challenge")["retryAt"], 101501000)
            clock.return_value += 601
            self.assertNotIn(links[0], call(retry=True)["due"])

    def test_retry_existing_backlog_without_scan(self):
        from cafe_store import discovery_links, retry_backlogs
        from unittest.mock import patch
        origin = "https://hiringcafe.com"
        with patch("time.time", return_value=100000) as clock:
            def call(**payload):
                return discovery_links(self.store, "A", None, dict(origin=origin, **payload))
            call(updates=[dict(link=origin+"/job/"+str(i), reason="restricted") for i in range(8)])
            clock.return_value += 301
            self.assertEqual(retry_backlogs(self.store, ["B"])["backlogs"], [])
            self.assertEqual(retry_backlogs(self.store, ["A"])["backlogs"][0]["remaining"], 8)
            self.assertEqual(call(statusOnly=True)["due"], [])
            claimed = [call(retry=True, single=True)["due"][0] for _ in range(8)]
            self.assertEqual(len(set(claimed)), 8)
            self.assertEqual(call(retry=True, single=True)["due"], [])
            self.assertEqual(call(links=claimed)["known"], dict.fromkeys(claimed))

    def test_dynamic_retry_reservation_and_reasons(self):
        from cafe_store import discovery_links
        from unittest.mock import patch
        origin = "https://hiringcafe.com"
        def call(**payload):
            return discovery_links(self.store, "A", None, dict(origin=origin, **payload))
        with patch("time.time", return_value=100000) as clock:
            link = origin + "/job/test"
            call(updates=[dict(link=link, reason="render_pending")])
            clock.return_value += 301
            self.assertEqual(call(retry=True, single=True)["due"], [])
            self.assertEqual(call(retry=True, single=True, rendered=True)["due"], [link])
            for reason, delay in (("inaccessible", 300), ("button_missing", 3600), ("ambiguous", 3600), ("unsupported", 86400)):
                call(updates=[dict(link=link, reason=reason)])
                clock.return_value += delay-1
                self.assertEqual(call(retry=True, rendered=True)["due"], [])
                clock.return_value += 1
                self.assertEqual(call(retry=True, rendered=True)["due"], [link])

    def test_captured_employer_link_review_does_not_add_jobs(self):
        from cafe_store import discovery_links
        link = "https://hiringcafe.com/job/example"
        employer = "https://example.org/careers?jobId=1"
        def call(**payload):
            return discovery_links(self.store, "A", None, payload)
        call(updates=[dict(link=link, reason="unsupported", employerUrl=employer)])
        self.assertEqual(call(action="review")["links"][0]["employerUrl"], employer)
        self.assertFalse(self.store.scrape_list(applicant="A")["jobs"])
        with self.assertRaises(ValueError):
            call(updates=[dict(link=link, reason="unsupported", employerUrl=employer+"&token=secret")])

    def test_priority_retries_require_outbound_resolver(self):
        from cafe_store import discovery_links
        from unittest.mock import patch
        origin = "https://hiringcafe.com"
        with patch("time.time", return_value=100000) as clock:
            def call(**params):
                return discovery_links(self.store, "A", None, dict(origin=origin, **params))
            call(updates=[dict(link=origin+"/job/a", reason="outbound_pending"),
                          dict(link=origin+"/job/b", reason="click_pending")])
            clock.return_value += 301
            self.assertEqual(call(retry=True, rendered=True)["due"], [])
            self.assertEqual(call(retry=True, rendered=True, outbound=True)["due"],
                             [origin+"/job/b", origin+"/job/a"])
