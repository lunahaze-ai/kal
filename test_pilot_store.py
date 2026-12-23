from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from uuid import uuid4

from pilot_store import LEGACY_HEADER, PilotStore, QueueRevisionError


class PilotStoreTests(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.directory = Path(scratch.name)
        self.path = self.directory / "pilot.sqlite3"
        self.legacy = self.directory / "legacy.md"
        self.posting = {"url": "https://job-boards.greenhouse.io/example/jobs/123",
                        "employer": "Example", "role": "Engineer"}

    def action(self, action, applicant="Person A", attempt=None, outcome=None):
        return PilotStore(self.path).history(action, applicant, self.posting, attempt, outcome,
                                             "fixture", self.legacy)

    def test_restart_preserves_queue_order_without_live_answer_values(self):
        PilotStore(self.path).save_queue([{"id": "a", "preview": {"email": "private"}},
                                         {"id": "b", "status": "queued"}])
        self.assertEqual(PilotStore(self.path).load_queue(), [{"id": "a"}, {"id": "b", "status": "queued"}])

    def test_each_browser_keeps_its_own_queue(self):
        first, second = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
        store = PilotStore(self.path)
        store.save_queue([{"id": "a", "status": "waiting"}], first)
        store.save_queue([{"id": "b", "status": "waiting"}, {"id": "c", "status": "queued"}], second)
        store.save_queue([{"id": "a", "status": "filled"}], first)
        self.assertEqual(store.load_queue(first), [{"id": "a", "status": "filled"}])
        self.assertEqual([job["id"] for job in store.load_queue(second)], ["b", "c"])
        self.assertEqual(sorted(job["id"] for job in store.load_all_queues()), ["a", "b", "c"])
        store.save_queue([], second)
        self.assertEqual(store.load_queue(first), [{"id": "a", "status": "filled"}])
        with self.assertRaises(ValueError):
            store.load_queue("not-a-browser")

    def test_shared_import_can_save_past_the_old_250_job_limit(self):
        first, second = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
        store = PilotStore(self.path)
        waiting = [f"https://job-boards.greenhouse.io/example/jobs/{number}" for number in range(270)]
        store.shared_sync(first, "Person A", [{"canonical": url, "url": url} for url in waiting], waiting)
        imported = store.shared_sync(second, "Person A", [], [])["pull"]
        existing = [{"id": f"existing-{number}", "status": "submitted"} for number in range(240)]
        jobs = existing + [{**job, "id": f"import-{index}", "status": "waiting"}
                           for index, job in enumerate(imported)]
        store.save_queue(jobs, second)
        self.assertEqual(store.load_queue(second), jobs)

    def test_first_browser_after_upgrade_receives_the_shared_legacy_queue(self):
        import sqlite3
        from contextlib import closing
        PilotStore(self.path).load_queue()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("INSERT INTO queue VALUES ('legacy', 0, '{\"id\": \"legacy\", \"status\": \"waiting\"}')")
        first, second = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
        self.assertEqual(PilotStore(self.path).load_queue(first), [{"id": "legacy", "status": "waiting"}])
        self.assertEqual(PilotStore(self.path).load_queue(second), [])
        PilotStore(self.path).save_queue([{"id": "old-version", "status": "waiting"}])
        self.assertEqual([job["id"] for job in PilotStore(self.path).load_queue(second)], ["old-version"])
        self.assertEqual(PilotStore(self.path).load_queue(), [])

    def test_another_browser_working_on_the_posting_is_reported(self):
        first, second = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
        canonical = "https://job-boards.greenhouse.io/example/jobs/123"
        store = PilotStore(self.path)
        store.save_queue([{"id": "a", "applicant": "Person A", "canonical": canonical, "status": "filling"}], first)
        self.assertTrue(store.queue_active_elsewhere(second, "Person A", canonical))
        self.assertFalse(store.queue_active_elsewhere(first, "Person A", canonical))
        self.assertFalse(store.queue_active_elsewhere(second, "Person B", canonical))
        store.save_queue([{"id": "a", "applicant": "Person A", "canonical": canonical, "status": "waiting"}], first)
        self.assertFalse(store.queue_active_elsewhere(second, "Person A", canonical))

    def test_shared_queue_publishes_pulls_and_claims_once(self):
        import sqlite3
        from contextlib import closing
        first, second = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
        canonical = "https://job-boards.greenhouse.io/example/jobs/123"
        other = "https://job-boards.greenhouse.io/example/jobs/456"
        store = PilotStore(self.path)
        published = store.shared_sync(first, "Person A", [{"url": canonical, "canonical": canonical, "title": "Engineer"},
                                                         {"url": other, "canonical": other}], [canonical, other])
        self.assertEqual([job["canonical"] for job in published["pull"]], [canonical, other])
        self.assertEqual(published["taken"], [])
        pulled = store.shared_sync(second, "Person A", [], [])["pull"]
        self.assertEqual(pulled[0], {"canonical": canonical, "url": canonical, "title": "Engineer"})
        self.assertEqual(store.shared_sync(second, "Person B", [], [])["pull"], [])

        self.assertTrue(store.shared_claim(second, "Person A", canonical))
        self.assertFalse(store.shared_claim(first, "Person A", canonical))
        self.assertTrue(store.shared_claim(second, "Person A", canonical))
        synced = store.shared_sync(first, "Person A", [], [canonical, other])
        self.assertEqual(synced["taken"], [canonical])
        self.assertEqual([job["canonical"] for job in synced["pull"]], [other])

        # After the claim lease, the claim stays live only while the other browser works on the job.
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE shared_queue SET claimed_at = '2000-01-01T00:00:00+00:00'")
        store.save_queue([{"id": "x", "applicant": "Person A", "canonical": canonical, "status": "filling"}], second)
        self.assertFalse(store.shared_claim(first, "Person A", canonical))
        # An attention job on the other browser is still owned by that browser — this browser's
        # waiting copy should leave, but the claim lease has lapsed so re-claiming is allowed.
        store.save_queue([{"id": "x", "applicant": "Person A", "canonical": canonical, "status": "attention"}], second)
        self.assertEqual(store.shared_sync(first, "Person A", [], [canonical])["taken"], [canonical])
        self.assertTrue(store.shared_claim(first, "Person A", canonical))

        unlisted = "https://job-boards.greenhouse.io/example/jobs/789"
        self.assertTrue(store.shared_claim(first, "Person A", unlisted))
        self.assertFalse(store.shared_claim(second, "Person A", unlisted))
        self.assertNotIn(unlisted, [job["canonical"] for job in store.shared_sync(second, "Person A", [], [])["pull"]])

    def test_queue_patch_is_atomic_revisioned_and_replayable(self):
        store = PilotStore(self.path)
        operation = {"operationId": str(uuid4()), "revision": 0, "length": 2, "part": 0, "parts": 2,
                     "changes": [{"position": 0, "job": {"id": "first", "status": "waiting"}}]}
        self.assertFalse(store.patch_queue("default", operation)["committed"])
        self.assertEqual(store.load_queue("default"), [])
        last = {**operation, "part": 1, "changes": [{"position": 1, "job": {"id": "second", "status": "waiting"}}]}
        self.assertEqual(store.patch_queue("default", last), {"revision": 1, "committed": True})
        self.assertEqual(store.patch_queue("default", last), {"revision": 1, "committed": True})
        self.assertEqual([job["id"] for job in store.load_queue("default")], ["first", "second"])
        with self.assertRaises(QueueRevisionError):
            store.patch_queue("default", {**last, "operationId": str(uuid4())})

    def test_queue_commit_publishes_waiting_jobs_before_the_origin_window_syncs(self):
        store = PilotStore(self.path)
        owner, reader = str(uuid4()), str(uuid4())
        url = "https://job-boards.greenhouse.io/example/jobs/123"
        job = {"id": "new", "applicant": "Person A", "status": "waiting", "mode": "single",
               "canonical": url, "url": url, "title": "Engineer"}
        store.patch_queue(owner, {"operationId": str(uuid4()), "revision": 0, "length": 1,
                                 "parts": 1, "part": 0, "changes": [{"position": 0, "job": job}]})
        self.assertEqual(store.shared_sync(reader, "Person A", [], [], include_pull=False)["pull"], [])
        with store.transaction() as db:
            self.assertEqual(db.execute("SELECT title FROM shared_queue").fetchone()[0], "Engineer")
        self.assertEqual(store.shared_sync(reader, "Person A", [], [])["pull"],
                         [{"url": url, "canonical": url, "title": "Engineer"}])
        self.assertEqual(store.shared_sync(reader, "Person B", [], [])["pull"], [])

    def test_first_pull_recovers_waiting_jobs_saved_by_another_browser(self):
        store = PilotStore(self.path)
        owner, reader = str(uuid4()), str(uuid4())
        url = "https://job-boards.greenhouse.io/example/jobs/123"
        job = {"id": "legacy", "applicant": "Person A", "status": "waiting", "mode": "single", "canonical": url, "url": url}
        store.save_queue([job, {**job, "id": "active", "status": "reading", "canonical": url + "4"},
                          {**job, "id": "platform", "platform": {"scope": "paired"}, "canonical": url + "5"},
                          {**job, "id": "cleared", "canonical": url + "6", "url": url + "6"}], owner)
        store.shared_dismiss(owner, "Person A", [url + "6"])
        first = store.shared_sync(reader, "Person A", [], [], paged=True)
        self.assertEqual(first["pull"], [{"url": url, "canonical": url}])
        self.assertEqual(store.shared_sync(reader, "Person A", [], [], paged=True), first)

    def test_queue_pages_allow_a_full_backlog_below_the_reply_limit(self):
        import json
        store = PilotStore(self.path)
        jobs = [{"id": str(index), "url": "https://example.com/?" + "x" * 1220} for index in range(1000)]
        store.save_queue(jobs)
        loaded, offset, revision = [], 0, None
        while offset is not None:
            page = store.load_queue_page("default", offset, revision)
            self.assertLess(len(json.dumps(page).encode()), 512 * 1024)
            loaded.extend(page["jobs"])
            offset, revision = page["nextOffset"], page["revision"]
        self.assertEqual(loaded, jobs)
        store.save_queue([])
        with self.assertRaises(QueueRevisionError):
            store.load_queue_page("default", 0, revision)

    def test_clear_and_shared_dismissal_commit_together_and_fence_stale_publication(self):
        store = PilotStore(self.path)
        owner = str(uuid4())
        applicant = "Person A"
        link = "https://job-boards.greenhouse.io/example/jobs/777"
        posting = {"canonical": link, "url": link}
        job = {**posting, "id": "original", "applicant": applicant, "status": "waiting"}
        store.save_queue([job], owner)
        store.shared_sync(owner, applicant, [posting], [link])
        patch = {"operationId": str(uuid4()), "revision": 1, "length": 0, "parts": 1, "part": 0,
                 "changes": [], "dismissApplicant": applicant}
        store.patch_queue(owner, patch)
        self.assertEqual(store.load_queue(owner), [])
        stale = store.shared_sync(str(uuid4()), applicant, [posting], [link])
        self.assertEqual(stale, {"pull": [], "taken": [link]})
        store.patch_queue(owner, {"operationId": str(uuid4()), "revision": 2, "length": 1, "parts": 1, "part": 0,
                                 "restoreApplicant": applicant, "changes": [{"position": 0, "job": {**job, "id": "new"}}]})
        self.assertEqual(store.shared_sync(owner, applicant, [posting], [link])["pull"], [posting])

    def test_clear_applicant_across_profiles_includes_completed_and_preserves_other_applicants(self):
        store = PilotStore(self.path)
        first, second, empty = (str(uuid4()) for _ in range(3))
        link = "https://job-boards.greenhouse.io/example/jobs/889"
        def job(status, applicant="Person A"):
            return {"id": status, "applicant": applicant, "status": status, "canonical": link}
        store.save_queue([job("waiting"), job("submitted"), job("attention"), job("skipped")], first)
        store.save_queue([job("uncertain"), job("waiting", "Person B"), job("submitting"),
                          dict(job("queued"), deferred=True), job("deferred")], second)
        self.assertTrue(store.dispatch_pending(second, "Person A", "submitting"))
        self.assertEqual(store.clear_applicant_queue(empty, "Person A")["removed"], 8)
        self.assertFalse(store.dispatch_pending(second, "Person A", "submitting"))
        self.assertEqual(store.load_queue(first), [])
        self.assertEqual(store.load_queue(second), [job("waiting", "Person B")])
        sync = store.shared_sync(second, "Person A", [], [link], paged=True)
        self.assertEqual(sync["queueRevision"], 2)
        self.assertEqual(sync["taken"], [link])
        self.assertEqual(store.clear_applicant_queue(empty, "Person A")["removed"], 0)
        with self.assertRaises(ValueError):
            store.clear_applicant_queue(first, "")

    def test_clear_completed_restores_capacity_without_losing_duplicate_protection(self):
        store = PilotStore(self.path)
        owner = str(uuid4())
        attempt = self.action("Reserve")["attemptId"]
        self.action("Begin", attempt=attempt)
        self.action("Resolve", attempt=attempt, outcome="submitted")
        completed = [dict(id=str(i), applicant="Person A", status="submitted" if i%2 else "skipped",
                          canonical=self.posting["url"]) for i in range(367)]
        others = [dict(id=f"b{i}", applicant="Person B", status="submitted") for i in range(597)]
        incoming = [dict(id=f"new{i}", applicant="Person A", status="waiting") for i in range(62)]
        store.save_queue(completed + others, owner)
        with self.assertRaisesRegex(ValueError, "1000"):
            store.save_queue(completed + others + incoming, owner)
        self.assertEqual(store.clear_applicant_queue(owner, "Person A")["removed"], 367)
        self.assertEqual(store.load_queue(owner), others)
        store.save_queue(store.load_queue(owner) + incoming, owner)
        self.assertEqual(len(store.load_queue(owner)), 659)
        self.assertEqual(self.action("Lookup")["record"]["status"], "submitted")
        self.assertEqual(self.action("Reserve")["result"], "blocked")

    def test_clear_all_waiting_includes_links_only_in_another_profile(self):
        store = PilotStore(self.path)
        owner, other = str(uuid4()), str(uuid4())
        link = "https://job-boards.greenhouse.io/example/jobs/888"
        posting = {"canonical": link, "url": link}
        for name in ("Person A", "Person B"):
            store.shared_sync(other, name, [posting], [])
        store.patch_queue(owner, {"operationId": str(uuid4()), "revision": 0, "length": 0,
                                  "parts": 1, "part": 0, "changes": [], "clearAllWaiting": True,
                                  "dismissApplicant": "Person A"})
        self.assertEqual(store.shared_sync(other, "Person A", [], [link]), {"pull": [], "taken": [link]})
        self.assertEqual(store.shared_sync(other, "Person B", [], [])["pull"], [posting])

    def test_a_lagging_browser_sees_the_same_full_backlog_past_the_old_100_cap(self):
        first, second = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
        store = PilotStore(self.path)
        postings = [f"https://job-boards.greenhouse.io/example/jobs/{number}" for number in range(130)]
        store.shared_sync(first, "Person A", [{"canonical": url, "url": url} for url in postings], postings)
        pulled = store.shared_sync(second, "Person A", [], [])["pull"]
        self.assertEqual({job["canonical"] for job in pulled}, set(postings))

    def test_claimed_jobs_in_any_active_or_resolved_state_are_reported_as_taken(self):
        first, second = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
        store = PilotStore(self.path)
        for status in ("submitted", "skipped", "attention", "uncertain", "filling", "reading"):
            url = f"https://job-boards.greenhouse.io/example/jobs/{status}"
            store.shared_sync(first, "Person A", [{"canonical": url, "url": url}], [url])
            store.shared_claim(second, "Person A", url)
            store.save_queue([{"id": status, "applicant": "Person A", "canonical": url, "status": status}], second)
            synced = store.shared_sync(first, "Person A", [], [url])
            self.assertIn(url, synced["taken"], f"status={status} should be taken")

    def test_same_posting_reserves_once_per_applicant_even_across_workers(self):
        with ThreadPoolExecutor(max_workers=2) as workers:
            results = list(workers.map(self.action, ["Reserve", "Reserve"]))
        self.assertCountEqual([result["result"] for result in results], ["reserved", "blocked"])
        self.assertEqual(self.action("Reserve", applicant="Person B")["result"], "reserved")

    def test_uncertain_dispatch_remains_locked_after_restart(self):
        attempt = self.action("Reserve")["attemptId"]
        self.action("Begin", attempt=attempt)
        with self.assertRaises(ValueError):
            self.action("ReleaseUnused", attempt=attempt)
        self.action("Resolve", attempt=attempt, outcome="needs_verification")
        self.assertEqual(self.action("Reserve")["result"], "blocked")
        self.action("Reconcile", attempt=attempt, outcome="submitted")
        self.assertEqual(self.action("Lookup")["record"]["status"], "submitted")

    def test_auto_reservation_can_replay_before_dispatch_and_reopen_a_proven_non_click(self):
        identity = uuid4().hex
        first = self.action("Reserve", attempt=identity)
        replay = self.action("Reserve", attempt=identity)
        self.assertEqual(first, replay)
        self.assertEqual(first["attemptId"], identity)
        self.action("Begin", attempt=identity)
        self.assertEqual(self.action("Reserve", attempt=identity)["result"], "blocked")
        self.action("Resolve", attempt=identity, outcome="not_submitted")
        next_identity = uuid4().hex
        self.assertEqual(self.action("Reserve", attempt=next_identity)["attemptId"], next_identity)

    def test_legacy_receipt_is_bound_to_applicant_and_canonical_posting(self):
        url = "https://boards.greenhouse.io/example/jobs/123?source=fixture"
        self.legacy.write_text(f"{LEGACY_HEADER}\n| --- |\n"
                               f"| [[Profile/Person A]] | Example | Engineer | keys | {url} | "
                               "submitted | first | updated | submitted | old | evidence |\n", encoding="utf-8")
        self.assertEqual(self.action("Lookup")["record"]["status"], "submitted")
        self.assertEqual(self.action("Lookup", applicant="Person B")["result"], "clear")


class ScraperStoreTests(unittest.TestCase):
    canonical = "https://job-boards.greenhouse.io/example/jobs/123"
    original = "https://boards.greenhouse.io/example/jobs/123?utm_source=jobright"

    def setUp(self):
        self.path = Path(self.enterContext(TemporaryDirectory())) / "pilot.sqlite3"
        self.store = PilotStore(self.path)

    def job(self, identity="job123", url=original):
        return {"id": identity, "title": "Engineer", "company": "Example",
                "applyUrl": url, "sourceUrl": f"https://jobright.ai/jobs/info/{identity}"}

    def collect_one_page(self, identity):
        self.store.scrape_upsert(self.job(identity))
        self.store.scrape_classify(identity, self.original, "one-page", "verified-form", self.canonical)

    def test_jobright_tracking_link_preserves_its_explicit_employer_destination(self):
        link = "https://jobright.ai/jobs/redirect?target=https%3A%2F%2Fcareers.example.com%2Fjob%2F123"
        self.assertEqual(self.store.scrape_upsert(self.job(url=link))["applyUrl"], "https://careers.example.com/job/123")

    def test_scores_persist_and_cleanup_only_removes_scored_jobs_below_the_cutoff(self):
        for identity, score in (("low", 74.5), ("equal", 80), ("missing", None)):
            job = {**self.job(identity), "matchScore": score}
            self.store.scrape_upsert(job, "Person A")
            self.store.scrape_classify(identity, self.original, "one-page", "verified", self.canonical, applicant="Person A")
        self.store.scrape_upsert(self.job("low"), "Person A")
        self.store.scrape_upsert({**self.job("low"), "matchScore": 65}, "Person B")
        self.store.scrape_classify("low", self.original, "one-page", "verified", self.canonical, applicant="Person B")
        scores = {row["id"]: row["matchScore"] for row in self.store.scrape_list(applicant="Person A")["jobs"]}
        self.assertEqual(scores, {"low": 74.5, "equal": 80, "missing": None})
        self.assertEqual(self.store.scrape_clear("one-page", applicant="Person A", below_score=80), 1)
        self.assertEqual({row["id"] for row in self.store.scrape_list(applicant="Person A")["jobs"]}, {"equal", "missing"})
        self.assertEqual(self.store.scrape_list(applicant="Person B")["jobs"][0]["matchScore"], 65)

    def test_handoff_keeps_verified_form_and_listing_after_the_inbox_is_cleared(self):
        employer = "https://careers.example.com/job/123"
        self.store.scrape_upsert(self.job(url=employer), "Person A")
        self.store.scrape_classify("job123", employer, "one-page", "verified", self.canonical,
                                   applicant="Person A", variant="greenhouse_embed")
        self.store.scrape_handoff_add("Person A", ["job123"])
        self.store.scrape_clear("one-page", applicant="Person A")
        handoff, = self.store.scrape_handoff_list("Person A")
        self.assertEqual((handoff["title"], handoff["company"], handoff["applyUrl"], handoff["applicationVariant"]),
                         ("Engineer", "Example", employer, "greenhouse_embed"))

    def test_linkedin_urls_are_collected_but_excluded_from_visible_and_pending_results(self):
        for url in (
            "https://WWW.LinkedIn.com/jobs/view/123",
            "https://uk.linkedin.com./jobs/view/123",
            "https://lnkd.in/example",
            "https://jobright.ai/jobs/redirect?redirect_url=https%3A%2F%2Fwww.linkedin.com%2Fjobs%2Fview%2F123",
        ):
            with self.subTest(url=url):
                record = self.store.scrape_upsert(self.job(url=url))
                self.assertEqual((record["title"], record["company"], record["reason"], record["canonical"]),
                                 ("Engineer", "Example", "linkedin-excluded", ""))
                with self.store.transaction() as db:
                    stored = db.execute("SELECT apply_url, reason FROM scraped_jobs WHERE id = ?", (record["id"],)).fetchone()
                self.assertEqual(tuple(stored), (record["applyUrl"], "linkedin-excluded"))
        self.assertEqual(self.store.scrape_list()["jobs"], [])
        self.assertEqual(self.store.scrape_list(pending=True)["jobs"], [])
        self.assertEqual(self.store.scrape_handoff_add("Person A", ["job123"])["skipped"], 1)

        ats = self.original.replace("jobright", "linkedin")
        self.assertEqual(self.store.scrape_upsert(self.job("direct", ats))["applyUrl"], ats)
        self.store.scrape_upsert(self.job("redirect", "https://careers.example.com/apply"))
        self.store.scrape_classify("redirect", "https://careers.example.com/apply", "complex", "linkedin-excluded")
        self.collect_one_page("legacy")
        with self.store.transaction() as db:
            db.execute("UPDATE scraped_jobs SET apply_url=? WHERE id='legacy'",
                       ("https://www.linkedin.com/jobs/view/123",))
        self.assertEqual([job["id"] for job in self.store.scrape_list()["jobs"]], ["direct"])
        self.assertEqual([job["id"] for job in self.store.scrape_list(pending=True)["jobs"]], ["direct"])
        self.assertEqual(self.store.scrape_handoff_add("Person A", ["legacy"])["skipped"], 1)

    def test_unusable_employer_links_keep_the_listing_instead_of_failing(self):
        spaced = self.store.scrape_upsert({**self.job("job123"),
                                           "applyUrl": "https://jobs.example.com/apply?role=AI Engineer|Remote&team=Café"})
        self.assertEqual(spaced["category"], "checking")
        self.assertEqual(spaced["applyUrl"],
                         "https://jobs.example.com/apply?role=AI%20Engineer%7CRemote&team=Caf%C3%A9")
        unusable = self.store.scrape_upsert({**self.job("job456"), "applyUrl": "https://localhost/apply"})
        self.assertEqual((unusable["category"], unusable["reason"], unusable["applyUrl"]), ("complex", "unusable-link", ""))
        valid = self.store.scrape_upsert({**self.job("job789"), "applyUrl": self.original})
        self.assertEqual(valid["applyUrl"], self.original)

    def test_clearing_a_list_removes_only_that_category(self):
        self.collect_one_page("job123")
        self.store.scrape_upsert(self.job("job456"))
        self.store.scrape_classify("job456", self.original, "complex", "Needs an account.")
        self.store.scrape_upsert(self.job("job789"))
        self.assertEqual(self.store.scrape_clear("one-page"), 1)
        self.assertEqual(sorted((job["id"], job["category"]) for job in self.store.scrape_list()["jobs"]),
                         [("job456", "complex"), ("job789", "checking")])
        self.assertEqual(self.store.scrape_clear("complex"), 1)
        self.assertEqual([job["id"] for job in self.store.scrape_list()["jobs"]], ["job789"])
        with self.assertRaises(ValueError):
            self.store.scrape_clear("checking")

    def test_rescraping_same_link_preserves_classification_and_collection_time(self):
        initial = self.store.scrape_upsert(self.job())
        self.assertEqual((initial["category"], initial["applyUrl"]), ("checking", self.original))
        self.store.scrape_classify("job123", self.original, "one-page", "verified-form", self.canonical)
        restarted = PilotStore(self.path)
        repeated = restarted.scrape_upsert({**self.job(), "title": "Senior Engineer"})
        self.assertEqual(repeated["title"], "Senior Engineer")
        self.assertEqual(repeated["collectedAt"], initial["collectedAt"])
        self.assertEqual((repeated["category"], repeated["canonical"]), ("one-page", self.canonical))

    def test_missing_apply_link_keeps_the_jobright_url(self):
        job = self.store.scrape_upsert(self.job(url=None))
        self.assertEqual((job["category"], job["reason"], job["applyUrl"]), ("complex", "missing-link", ""))
        self.assertEqual(self.store.scrape_list()["jobs"][0]["sourceUrl"], "https://jobright.ai/jobs/info/job123")

    def test_out_of_order_probe_cannot_classify_updated_link(self):
        self.collect_one_page("job123")
        replacement = "https://example.com/careers/job456"
        updated = self.store.scrape_upsert(self.job(url=replacement))
        self.assertEqual((updated["category"], updated["canonical"]), ("checking", ""))
        stale = self.store.scrape_classify("job123", self.original, "one-page", "verified-form", self.canonical)
        self.assertTrue(stale["stale"])
        self.assertEqual(stale["job"], updated)
        current = self.store.scrape_classify("job123", replacement, "complex", "unsupported-provider")
        self.assertEqual(current["job"]["category"], "complex")

    def test_unsafe_urls_invalid_sources_and_oversized_requests_are_rejected(self):
        for changes in ({"sourceUrl": "https://jobright.ai.example.com/jobs/info/job123"},
                        {"sourceUrl": "https://jobright.ai/jobs/info/different"},
                        {"id": "../job123"},
                        {"title": "x" * 301}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.store.scrape_upsert({**self.job(), **changes})
        self.assertEqual(self.store.scrape_list()["jobs"], [])
        # An unsafe employer link is never stored; the JobRight listing is kept for review instead.
        for link in ("javascript:alert(1)", "https://user:pass@example.com/jobs/123", "https://localhost/jobs/123",
                     "https://example.com\\@example.org", "https://example.com/" + "x" * 2048):
            with self.subTest(link=link):
                saved = self.store.scrape_upsert({**self.job(), "applyUrl": link})
                self.assertEqual((saved["applyUrl"], saved["category"], saved["reason"]), ("", "complex", "unusable-link"))
        self.store.scrape_upsert(self.job())
        with self.assertRaises(ValueError):
            self.store.scrape_classify("job123", self.original, "one-page", "verified-form",
                                       "https://jobs.ashbyhq.com/example/invalid/application")
        with self.assertRaises(ValueError):
            self.store.scrape_handoff_add("Person A", ["job123"] * 1001)

    def test_listing_paginates_without_repeating_or_missing_older_jobs_after_insert(self):
        for number in range(101):
            self.store.scrape_upsert(self.job(str(number)))
        first = self.store.scrape_list()
        self.assertEqual([job["id"] for job in first["jobs"]], [str(number) for number in range(100, 0, -1)])
        self.store.scrape_upsert(self.job("101"))
        second = self.store.scrape_list(first["nextBefore"])
        self.assertEqual([job["id"] for job in second["jobs"]], ["0"])
        self.assertNotIn("nextBefore", second)

    def test_listing_can_read_committed_jobs_while_another_operation_holds_the_write_lock(self):
        self.collect_one_page("saved")
        self.store.scrape_upsert(self.job("waiting"))
        with self.store.transaction() as writer:
            writer.execute("UPDATE scraped_jobs SET title = 'Uncommitted' WHERE id = 'waiting'")
            self.assertEqual(self.store.scrape_list()["jobs"][0]["title"], "Engineer")
        self.assertEqual(self.store.scrape_list()["jobs"][0]["title"], "Uncommitted")

    def test_pending_listing_excludes_finished_rows_but_keeps_legacy_classification_candidates(self):
        self.collect_one_page("saved")
        self.store.scrape_upsert(self.job("missing", url=None))
        self.store.scrape_upsert(self.job("waiting"))
        self.store.scrape_upsert(self.job("legacy"))
        self.store.scrape_classify("legacy", self.original, "complex", "Unsupported application destination.")
        self.assertEqual([job["id"] for job in self.store.scrape_list(pending=True)["jobs"]], ["legacy", "waiting"])

    def test_handoff_selects_only_verified_jobs_and_leaves_queue_snapshot_alone(self):
        self.store.save_queue([{"id": "unrelated", "status": "waiting"}])
        self.collect_one_page("selected")
        self.collect_one_page("unselected")
        self.store.scrape_upsert(self.job("checking"))
        self.store.scrape_upsert(self.job("missing", url=None))
        result = self.store.scrape_handoff_add("Person A", ["checking", "missing", "selected", "nonexistent"])
        self.assertEqual(result, {"accepted": 1, "duplicates": 0, "skipped": 3, "processedJobIds": ["selected"]})
        pending, = self.store.scrape_handoff_list("Person A")
        self.assertEqual((pending["url"], pending["canonical"]), (self.canonical, self.canonical))
        self.assertEqual(self.store.scrape_handoff_list("Person B"), [])
        self.assertEqual(self.store.load_queue(), [{"id": "unrelated", "status": "waiting"}])

    def test_handoff_is_claimed_by_one_browser_until_its_lease_expires(self):
        import sqlite3
        from contextlib import closing
        first, second = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
        self.collect_one_page("job123")
        self.store.scrape_handoff_add("Person A", ["job123"])
        self.assertEqual(len(self.store.scrape_handoff_list("Person A", first)), 1)
        self.assertEqual(self.store.scrape_handoff_list("Person A", second), [])
        self.assertEqual(len(self.store.scrape_handoff_list("Person A", first)), 1)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE scrape_handoffs SET claimed_at = '2000-01-01T00:00:00+00:00'")
        self.assertEqual(len(self.store.scrape_handoff_list("Person A", second)), 1)
        self.assertEqual(self.store.scrape_handoff_list("Person A", first), [])

    def test_handoff_ack_is_applicant_scoped_durable_and_idempotent(self):
        self.collect_one_page("job123")
        self.store.scrape_handoff_add("Person A", ["job123"])
        pending, = self.store.scrape_handoff_list("Person A")
        restarted = PilotStore(self.path)
        self.assertEqual(restarted.scrape_handoff_list("Person A"), [pending])
        self.assertEqual(restarted.scrape_handoff_ack("Person B", [pending["id"]]), 0)
        self.assertEqual(restarted.scrape_handoff_ack("Person A", [pending["id"]]), 1)
        self.assertEqual(restarted.scrape_handoff_ack("Person A", [pending["id"]]), 0)
        self.assertEqual(PilotStore(self.path).scrape_handoff_list("Person A"), [])
        self.assertEqual(restarted.scrape_handoff_add("Person A", ["job123"])["duplicates"], 1)
        self.assertEqual(restarted.scrape_handoff_add("Person B", ["job123"])["accepted"], 1)
        self.assertEqual(restarted.scrape_list()["jobs"][0]["applyUrl"], self.original)

    def test_handoff_deduplicates_the_same_posting_across_scraped_records_and_workers(self):
        for identity in ("job123", "job456"):
            self.collect_one_page(identity)
        def send(identity):
            return PilotStore(self.path).scrape_handoff_add("Person A", [identity])
        with ThreadPoolExecutor(max_workers=2) as workers:
            results = list(workers.map(send, ["job123", "job456"]))
        self.assertCountEqual([r.pop("processedJobIds")[0] for r in results], ["job123", "job456"])
        self.assertCountEqual(results, [{"accepted": 1, "duplicates": 0, "skipped": 0},
                                       {"accepted": 0, "duplicates": 1, "skipped": 0}])
        self.assertEqual(len(self.store.scrape_handoff_list("Person A")), 1)
