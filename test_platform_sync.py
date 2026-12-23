from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from uuid import uuid4

from pilot_store import PilotStore


URL = "https://job-boards.greenhouse.io/example/jobs/123"
JOB = {"id": "jr123", "title": "Engineer", "company": "Example", "applyUrl": URL,
       "sourceUrl": "https://jobright.ai/jobs/info/jr123"}


class CompanionTests(unittest.TestCase):
    def setUp(self):
        from platform_client import Companion
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.store = PilotStore(Path(self.directory.name) / "ledger.sqlite3")
        self.replies = []
        self.requests = []
        def transport(binding, path, payload):
            # Taking another write transaction here proves no HTTP request holds the SQLite writer.
            with self.store.transaction():
                pass
            self.requests.append((path, payload))
            reply = self.replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            return reply(payload) if callable(reply) else reply
        self.client = Companion(self.store, transport)
        self.binding = self.client.bind("A", "https://example.org", "space", 7, "device")
        self.scope = self.binding["scope"]

    def request(self, op, **options):
        return self.client.handle({"operation": "platform-" + op, "applicant": "A", "scope": self.scope, **options})

    def page(self, status="queued", cursor="page1"):
        return {"changes": [{"queueItemId": "q1", "status": status, "applyUrl": URL, "role": "Engineer",
                              "company": "Example", "applicationVariant": "hosted", "applicationType": "one-page"}],
                "nextCursor": cursor, "hasMore": False}

    def test_capture_scope_survives_classification_and_recollection(self):
        self.store.scrape_upsert(JOB, "A", self.scope)
        self.store.scrape_upsert(JOB)
        self.store.scrape_classify("jr123", URL, "one-page", "confirmed", URL)
        self.assertEqual(self.request("status")["stats"]["pending"], 0)
        self.store.scrape_classify("jr123", URL, "one-page", "confirmed", URL, applicant="A", scope=self.scope)
        self.store.scrape_classify("jr123", URL, "one-page", "confirmed", URL, applicant="A", scope=self.scope)
        self.assertEqual(self.request("status")["stats"]["pending"], 0)
        self.assertEqual(self.request("retry", jobIds=["jr123"], category="one-page")["accepted"], 1)
        self.assertEqual(self.request("status")["stats"]["pending"], 1)
        self.replies.extend([lambda p: {"batchId": p["batchId"], "accepted": [],
                                       "skipped": [{"clientItemId": p["jobs"][0]["clientItemId"], "reason": "title_blocked"}]},
                             self.page()])
        self.request("sync")
        path, batch = self.requests[0]
        self.assertEqual(path, "ingest")
        self.assertEqual(batch["jobs"][0]["applyUrl"], URL)
        self.assertEqual(batch["jobs"][0]["sourceJobId"], "jr123")
        self.assertEqual(self.request("status")["stats"]["skipReasons"], {"title_blocked": 1})
        self.assertEqual(self.client.handle({"operation": "platform-status", "applicant": "a"})["state"], "unbound")
        with self.assertRaises(ValueError):
            self.request("sync", scope=str(uuid4()))

    def test_replay_uses_same_batch_and_persistent_authorization_failure(self):
        from platform_client import PlatformError
        self.request("stage", applyUrl=URL)
        self.replies.append(PlatformError(401, "unauthorized"))
        self.assertEqual(self.request("sync")["state"], "re_pair_required")
        first = self.requests[-1][1]
        self.assertEqual(self.request("sync")["state"], "re_pair_required")
        self.assertEqual(len(self.requests), 1)
        self.client.bind("A", "https://example.org", "space", 7, "device", repair=True)
        self.replies.extend([lambda p: {"batchId": p["batchId"], "accepted": [
            {"clientItemId": p["jobs"][0]["clientItemId"], "queueItemId": "q1", "status": "queued"}], "skipped": []},
            self.page()])
        self.request("sync")
        self.assertEqual(self.requests[1][1], first)

    def test_rejected_ingest_does_not_block_the_change_feed(self):
        from platform_client import PlatformError
        self.request("stage", applyUrl=URL)
        self.replies.extend([PlatformError(422, "invalid_job"), self.page()])
        result = self.request("sync")
        self.assertEqual([job["queueItemId"] for job in result["jobs"]], ["q1"])
        self.assertEqual(self.request("status")["stats"]["skipReasons"], {"invalid_job": 1})
        self.replies.append(self.page("submitted", "next"))
        self.request("sync")
        self.assertEqual([path.split("?")[0] for path, _ in self.requests], ["ingest", "changes", "changes"])

    def test_transient_ingest_failure_has_its_own_backoff(self):
        from platform_client import PlatformError
        self.request("stage", applyUrl=URL)
        self.replies.extend([PlatformError(503), self.page()])
        result = self.request("sync")
        self.assertEqual(result["state"], "ready")
        self.assertEqual(result["jobs"][0]["status"], "queued")
        self.assertEqual(self.request("status")["stats"]["pending"], 1)
        self.replies.append(self.page("submitted", "next"))
        self.request("sync")
        self.assertEqual([path.split("?")[0] for path, _ in self.requests], ["ingest", "changes", "changes"])

    def test_transport_identifies_companion_and_explains_gateway_rejections(self):
        from platform_client import PlatformError, binding_for, service_request

        with self.store.transaction() as db:
            binding = binding_for(db, "A", self.scope)

        for body, code, message in (
            (b'{"error":"Use the configured public domain."}', "public_domain_required", "public HTTPS address"),
            (b'error code: 1010', "client_signature_rejected", "Cloudflare"),
            (b'{"error":"unrecognized response text"}', "service_rejected_request", "service_rejected_request"),
        ):
            with self.subTest(code=code), patch("platform_client.WindowsCredentials") as credentials, \
                    patch("platform_client.build_opener") as opener:
                credentials.return_value.load.return_value = "fixture"
                open_request = opener.return_value.open
                open_request.side_effect = HTTPError("https://example.org", 403, "Forbidden", {}, BytesIO(body))
                with self.assertRaisesRegex(PlatformError, message) as raised:
                    service_request(binding, "changes?limit=1", None)
                self.assertEqual(raised.exception.code, code)
                self.assertEqual(open_request.call_args.args[0].get_header("User-agent"), "OfferPathBidCompanion")

    def test_cursor_ack_and_reset_do_not_forget_unadmitted_work(self):
        from platform_client import PlatformError
        self.replies.append(self.page())
        job, = self.request("sync", limit=1)["jobs"]
        self.replies.append(self.page("submitted", "page2"))
        self.request("sync")
        self.request("ack", items=[{"queueItemId": "q1", "revision": job["revision"]}])
        self.replies.append({"changes": [], "nextCursor": "page2", "hasMore": False})
        updated, = self.request("sync")["jobs"]
        self.assertEqual(updated["status"], "submitted")
        self.assertIn("after=page2", self.requests[-1][0])
        self.replies.append(PlatformError(409, "cursor_reset_required"))
        self.request("sync")
        self.replies.append({"changes": [], "nextCursor": "fresh", "hasMore": False})
        self.request("sync")
        self.assertNotIn("after=page2", self.requests[-1][0])

    def claim(self, action, attempt_id=None, **options):
        self.replies.append({"attemptId": "remote-1", "status": {"claim": "claimed", "expose": "exposed",
                              "begin": "submitting"}[action]})
        self.request("claim", queueItemId="q1", action=action, operationId=str(uuid4()),
                     attemptId=attempt_id, mode="auto", **options)

    def test_one_shot_dispatch_survives_replay_and_concurrent_workers(self):
        self.claim("claim")
        self.claim("expose", "remote-1")
        params = {"queueItemId": "q1", "attemptId": "remote-1"}
        self.assertFalse(self.request("dispatch", **params)["granted"])
        self.claim("begin", "remote-1")
        with ThreadPoolExecutor(2) as pool:
            grants = list(pool.map(lambda _: self.request("dispatch", **params)["granted"], range(2)))
        self.assertEqual(sorted(grants), [False, True])
        self.claim("begin", "remote-1")
        self.assertFalse(self.request("dispatch", **params)["granted"])
        with self.assertRaises(ValueError):
            self.request("outcome", **params, outcome="not_submitted", evidence="no_click_tab_closed")
        self.request("outcome", **params, outcome="needs_verification", evidence="ambiguous_dispatch")
        self.assertEqual(self.request("status")["stats"]["pending"], 1)

    def test_local_history_and_outcome_commit_or_roll_back_together(self):
        legacy = Path(self.directory.name) / "legacy.md"
        posting = {"url": URL}
        def history(action, **values):
            return self.store.history(action, "A", posting, values.get("attempt"), values.get("outcome"),
                                      "fixture", legacy, platform=values.get("platform"))
        self.claim("claim")
        self.claim("expose", "remote-1")
        attempt = history("Reserve")["attemptId"]
        history("Begin", attempt=attempt)
        metadata = {"scope": self.scope, "queueItemId": "q1", "attemptId": "remote-1", "evidence": "browser_confirmation"}
        with self.assertRaises(ValueError):
            history("Resolve", attempt=attempt, outcome="submitted", platform={**metadata, "scope": "other"})
        self.assertEqual(history("Lookup")["record"]["status"], "submitting")
        history("Resolve", attempt=attempt, outcome="submitted", platform=metadata)
        self.assertEqual(history("Lookup")["record"]["status"], "submitted")
        self.assertEqual(self.request("status")["stats"]["pending"], 1)

    def test_legacy_reconciliation_is_idempotent_and_scoped(self):
        legacy = Path(self.directory.name) / "missing.md"
        for applicant in ("A", "B"):
            self.store.history("RecordReceipt", applicant, {"url": URL}, None, None, "receipt", legacy)
        self.assertEqual(self.client.reconcile("A", self.scope, legacy), 1)
        self.assertEqual(self.client.reconcile("A", self.scope, legacy), 0)
        self.assertEqual(self.request("status")["stats"]["pending"], 1)
        self.replies.extend([{"status": "recorded"}, self.page()])
        self.request("sync")
        self.assertEqual(self.requests[0][1]["action"], "legacy_reconciliation")
        self.assertEqual(self.requests[0][1]["outcome"], "submitted")

    def test_complex_category_binding_is_independent_of_one_page(self):
        self.assertEqual(self.client.status("A")["category"], "one-page")
        self.assertEqual(self.client.status("A", "complex")["bound"], False)
        complex_binding = self.client.bind("A", "https://example.org", "space", 7, "device-two", category="complex")
        complex_scope = complex_binding["scope"]
        self.assertNotEqual(complex_scope, self.scope)
        self.assertEqual(self.client.status("A")["scope"], self.scope)
        self.assertEqual(self.client.status("A", "complex")["scope"], complex_scope)
        with self.assertRaises(ValueError):
            self.client.bind("A", "https://example.org", "space", 7, "device-two", category="not-a-category")

    def test_complex_classification_leaves_both_queues_empty_until_explicit_send(self):
        self.client.bind("A", "https://example.org", "space", 7, "device-two", category="complex")
        complex_scope = self.client.status("A", "complex")["scope"]
        self.store.scrape_upsert(JOB, "A", self.scope)
        self.store.scrape_classify("jr123", URL, "complex", "unusable-link", "", applicant="A")
        self.assertEqual(self.request("status")["stats"]["pending"], 0)
        complex_status = self.client.handle({"operation": "platform-status", "applicant": "A", "category": "complex"})
        self.assertEqual(complex_status["stats"]["pending"], 0)
        self.assertEqual(self.request("retry", jobIds=["jr123"], scope=complex_scope, category="complex")["accepted"], 1)
        with self.store.transaction() as db:
            row = db.execute("SELECT kind FROM platform_outbox WHERE scope=?", (complex_scope,)).fetchone()
        self.assertEqual(row["kind"], "ingest-complex")

    def test_platform_retry_routes_a_complex_job_to_the_complex_scope(self):
        self.client.bind("A", "https://example.org", "space", 7, "device-two", category="complex")
        complex_scope = self.client.status("A", "complex")["scope"]
        self.store.scrape_upsert(JOB, "A", self.scope)
        self.store.scrape_classify("jr123", URL, "complex", "unusable-link", "", applicant="A")
        before = self.client.handle({"operation": "platform-status", "applicant": "A", "category": "complex"})["stats"]["pending"]
        result = self.request("retry", jobIds=["jr123"], scope=complex_scope, category="complex")
        self.assertEqual(result, {"accepted": 1, "duplicates": 0, "skipped": 0, "processedJobIds": ["jr123"]})
        after = self.client.handle({"operation": "platform-status", "applicant": "A", "category": "complex"})["stats"]["pending"]
        self.assertEqual(after, before + 1)
        self.assertEqual(self.request("retry", jobIds=["nonexistent"]),
                         {"accepted": 0, "duplicates": 0, "skipped": 1, "processedJobIds": []})

    def test_classification_uses_only_the_active_applicants_capture_and_stores_http_for_review(self):
        self.client.bind("A", "https://example.org", "space", 7, "device-two", category="complex")
        other = self.client.bind("B", "https://example.org", "space", 8, "other-device")["scope"]
        http_url = "http://careers.example.com/role"
        posting = {**JOB, "applyUrl": http_url}
        self.store.scrape_upsert(posting, "A", self.scope)
        self.store.scrape_upsert(posting, "B", other)
        self.store.scrape_classify("jr123", http_url, "complex", "Unsupported application destination.", applicant="A")
        self.assertEqual(self.store.scrape_list(applicant="A", scope=self.scope)["jobs"][0]["category"], "complex")
        self.assertEqual(self.store.scrape_list(applicant="B", scope=other)["jobs"][0]["category"], "checking")
        self.assertEqual(self.client.status("A", "complex")["stats"]["pending"], 0)

    def test_complex_only_binding_sends_valid_local_captures_and_skips_stale_or_missing_links(self):
        scope = self.client.bind("B", "https://example.org", "space", 8, "device-two", category="complex")["scope"]
        for identity, url in (("usable", "https://careers.example.com/role"), ("missing-link", ""), ("one-page", URL)):
            self.store.scrape_upsert({**JOB, "id": identity, "applyUrl": url,
                                      "sourceUrl": f"https://jobright.ai/jobs/info/{identity}"}, "B")
            category = "one-page" if identity == "one-page" else "complex"
            self.store.scrape_classify(identity, url, category, "classified", URL if category == "one-page" else None, applicant="B")
        result = self.request("retry", applicant="B", scope=scope, category="complex", jobIds=["missing-link", "usable", "one-page"])
        self.assertEqual(result, {"accepted": 1, "duplicates": 0, "skipped": 2, "processedJobIds": ["usable"]})
        self.assertEqual(self.client.status("B", "complex")["stats"]["pending"], 1)

    def test_scored_cleanup_in_a_paired_inbox_keeps_unscored_jobs(self):
        self.store.scrape_upsert({**JOB, "matchScore": 63}, "A", self.scope)
        self.store.scrape_classify(JOB["id"], URL, "complex", "classified", applicant="A", scope=self.scope)
        self.store.scrape_upsert(JOB, "A", self.scope)
        unscored = {**JOB, "id": "unscored", "sourceUrl": "https://jobright.ai/jobs/info/unscored", "applyUrl": ""}
        self.store.scrape_upsert(unscored, "A", self.scope)
        scores = {row["id"]: row["matchScore"] for row in self.store.scrape_list(applicant="A", scope=self.scope)["jobs"]}
        self.assertEqual(scores, {JOB["id"]: 63, "unscored": None})
        self.assertEqual(self.store.scrape_clear("complex", applicant="A", scope=self.scope, below_score=80), 1)
        self.assertEqual([row["id"] for row in self.store.scrape_list(applicant="A", scope=self.scope)["jobs"]], ["unscored"])

    def test_a_partial_rescrape_preserves_the_verified_link_in_both_inboxes(self):
        self.store.scrape_upsert({**JOB, "matchScore": 87}, "A", self.scope)
        self.store.scrape_classify(JOB["id"], URL, "one-page", "confirmed", URL, applicant="A", scope=self.scope)
        self.store.scrape_upsert({**JOB, "applyUrl": ""}, "A", self.scope)
        for scope in (None, self.scope):
            job, = self.store.scrape_list(applicant="A", scope=scope)["jobs"]
            self.assertEqual((job["applyUrl"], job["canonical"], job["category"], job["matchScore"]),
                             (URL, URL, "one-page", 87))
        new_url = URL.replace("/123", "/124")
        self.assertNotEqual(new_url, URL)
        job = self.store.scrape_upsert({**JOB, "applyUrl": new_url}, "A", self.scope)
        self.assertEqual((job["applyUrl"], job["category"], job["canonical"]), (new_url, "checking", ""))

    def test_linkedin_captures_cannot_enter_the_paired_complex_queue(self):
        self.client.bind("A", "https://example.org", "space", 7, "device-two", category="complex")
        linkedin = self.store.scrape_upsert({**JOB, "applyUrl": "https://www.linkedin.com/jobs/view/123"}, "A", self.scope)
        self.assertEqual(linkedin["reason"], "linkedin-excluded")
        self.assertEqual(self.store.scrape_list(applicant="A", scope=self.scope)["jobs"], [])
        self.assertEqual(self.store.scrape_list(applicant="A", scope=self.scope, pending=True)["jobs"], [])
        with self.store.transaction() as db:
            recorded = db.execute("SELECT job FROM platform_capture WHERE scope=? AND source_id=?", (self.scope, JOB["id"])).fetchone()
        self.assertEqual(json.loads(recorded["job"])["applyUrl"], linkedin["applyUrl"])
        self.assertEqual(self.request("retry", jobIds=[JOB["id"]])["skipped"], 1)
        self.store.scrape_upsert(JOB, "A", self.scope)
        self.store.scrape_classify(JOB["id"], URL, "complex", "linkedin-excluded", applicant="A", scope=self.scope)
        self.assertEqual(self.store.scrape_list(applicant="A", scope=self.scope)["jobs"], [])
        self.assertEqual(self.request("retry", jobIds=[JOB["id"]]),
                         {"accepted": 0, "duplicates": 0, "skipped": 1, "processedJobIds": []})
        self.assertEqual(self.client.status("A", "complex")["stats"]["pending"], 0)

    def test_a_legacy_delivery_batch_drops_linkedin_and_keeps_the_other_job(self):
        from platform_client import stage_complex
        scope = self.client.bind("A", "https://example.org", "space", 7, "device-two", category="complex")["scope"]
        with self.store.transaction() as db:
            stage_complex(db, scope, "jobright", "allowed", "https://careers.example.com/job", "Role", "Example")
            stage_complex(db, scope, "jobright", "linkedin", "https://www.linkedin.com/jobs/view/123", "Role", "Example")
            rows = db.execute("SELECT id,body FROM platform_outbox WHERE scope=? ORDER BY rowid", (scope,)).fetchall()
            body = json.loads(rows[0]["body"])
            body["jobs"] += json.loads(rows[1]["body"])["jobs"]
            members = {job["clientItemId"]: row["id"] for job, row in zip(body["jobs"], rows)}
            db.execute("INSERT INTO platform_batch VALUES (?,?,?)", (scope, json.dumps(body), json.dumps(members)))
        retained = body["jobs"][0]
        self.replies.append(lambda p: {"batchId": p["batchId"], "accepted": [
            {"clientItemId": retained["clientItemId"], "queueItemId": "q1"}], "skipped": []})
        self.request("sync", scope=scope)
        self.assertEqual(self.requests[0][0], "ingest-complex")
        self.assertEqual(self.requests[0][1]["jobs"], [retained])
        self.assertNotEqual(self.requests[0][1]["batchId"], body["batchId"])
        self.assertEqual(self.client.status("A", "complex")["stats"]["skipReasons"], {"linkedin_excluded": 1})

    def test_sync_skips_pull_for_a_complex_binding(self):
        complex_binding = self.client.bind("A", "https://example.org", "space", 7, "device-two", category="complex")
        self.store.scrape_upsert(JOB, "A", self.scope)
        self.store.scrape_classify("jr123", URL, "complex", "unusable-link", "", applicant="A")
        self.request("retry", jobIds=["jr123"], scope=complex_binding["scope"], category="complex")
        self.replies.append(lambda p: {"batchId": p["batchId"], "accepted": [
            {"clientItemId": p["jobs"][0]["clientItemId"], "queueItemId": "q1", "status": "submitted"}], "skipped": []})
        result = self.client.handle({"operation": "platform-sync", "applicant": "A",
                                     "scope": complex_binding["scope"], "browser": "default", "limit": 50})
        self.assertEqual(result["jobs"], [])
        self.assertEqual(len(self.requests), 1)
        self.assertEqual(self.requests[0][0], "ingest-complex")

    def test_origin_is_exact_and_requires_explicit_loopback_development(self):
        from platform_client import approved_origin
        for invalid in ("http://example.org", "http://127.0.0.1:8700", "https://one@two.example",
                        "https://example.org/path", "https://example.org?token=bad", "https://example.org#ref"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                approved_origin(invalid)
        self.assertEqual(approved_origin("http://127.0.0.1:8700", True), "http://127.0.0.1:8700")
        with self.assertRaises(ValueError):
            approved_origin("http://private.example", True)
