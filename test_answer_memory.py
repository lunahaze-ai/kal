import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import Mock, patch

from answer_memory import adapt_value, prepare_record, resolve_field_key
from classification import normalize_label
from migrate_answer_memory import migrate
from pilot_store import PilotStore
from test_host import APPLICANT, field, host, request, snapshot


class AnswerMemoryTests(TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(TemporaryDirectory()))
        self.store = PilotStore(self.directory / "memory.sqlite3")
        self.model = Mock()
        self.addCleanup(self.model.assert_not_called)

    def remember(self, question, value, applicant=APPLICANT):
        payload = {**request(question), "applicant": applicant, "value": value}
        with patch.object(host.applicant_sources, "resolve"):
            return host.save_reviewed_answer(payload, self.directory, self.store)

    def test_normalize_and_resolve_once_for_equivalent_labels(self):
        label = "  Preferred\u00a0name (optional)*?  Enter your name here. "
        self.assertEqual(normalize_label(label, "Enter your name here."), "preferred name")
        self.assertEqual(normalize_label("What’s your title?"), normalize_label("What's your title!?"))
        saved = field("f1", "How many years of experience do you have with Kubernetes?")
        result = resolve_field_key(saved)
        self.assertEqual((result["field_key"], result["param"]), ("years_experience", "kubernetes"))
        parsed, _ = prepare_record(saved, {}, "5", "user_confirmed")
        self.assertEqual((parsed["field_key"], parsed["param"]), (result["field_key"], result["param"]))
        self.assertEqual(adapt_value(result["field_key"], "5", field("f1", "Years", "select", ["0–2 years", "3–5 years"])),
                         ("3–5 years", "option_matched"))

    def test_qualifiers_and_near_misses_cannot_select_general_keys(self):
        aliases = {"salary history": "salary_expectation", "have you worked here before": "years_experience"}
        self.assertIsNone(resolve_field_key(field("f1", "Salary history"), aliases=aliases)["field_key"])
        auth = field("f1", "Are you authorized to work in the United States without sponsorship?")
        self.assertIsNone(resolve_field_key(auth)["field_key"])
        general = resolve_field_key(field("f1", "Are you authorized to work in the United States?"))
        broad = resolve_field_key(field("f1", "Are you authorized to work for all employers in the United States on a full-time basis?"))
        self.assertNotEqual(general["param"], broad["param"])

    def test_golden_labels(self):
        path = Path(__file__).resolve().parent.parent / "review" / "answer-memory-golden.json"
        rows = json.loads(path.read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(rows), 150)
        for row in rows:
            with self.subTest(label=row["label"], country=row.get("job_country")):
                resolved = resolve_field_key({"question": row["label"]}, row)
                self.assertEqual((resolved["field_key"], resolved["param"]), (row["key"], row["param"]))

    def test_confidence_bands_only_verify_existing_keys_and_never_guess_eligibility(self):
        live = field("f1", "What do you want to earn?")
        candidate = {"key": "salary_expectation", "alias": "salary expectations", "score": 0.84}
        verifier = Mock(return_value=True)
        self.assertEqual(resolve_field_key(live, candidates=[candidate])["method"], "unclassified")
        self.assertEqual(resolve_field_key(live, candidates=[candidate], verify=verifier)["method"], "embedding_verified")
        verifier.assert_called_once_with(live["question"], candidate["alias"], candidate["key"])
        high = {**candidate, "score": 0.95}
        self.assertEqual(resolve_field_key(live, candidates=[high])["method"], "embedding_high")
        restricted = {"key": "work_authorization", "alias": "work authorization", "score": 0.98}
        self.assertIsNone(resolve_field_key(live, candidates=[restricted], verify=verifier)["field_key"])

    def test_scope_precedence(self):
        record, _ = prepare_record(field("f1", "Salary expectations"),
                                   {"platform": "greenhouse", "tenant": "example", "requisition": "123"}, "100", "user_confirmed")
        posting = {"platform": "greenhouse", "tenant": "example", "requisition": "123", "job_family": "Engineering"}
        with self.store.transaction() as db:
            for index, (scope, value) in enumerate((("global", ""), ("job_family", "engineering"),
                                                    ("company", "greenhouse/example"), ("posting", "greenhouse/example/123"))):
                self.store.write_confirmed_answer(db, APPLICANT, str(index), {**record, "scope_type": scope,
                    "scope_value": value, "semantic_value": str(index)}, "today", replace=False)
        for update, expected in (({}, "posting"), ({"requisition": "124"}, "company"),
                                 ({"tenant": "other"}, "job_family"), ({"tenant": "other", "job_family": "Design"}, "global")):
            answer = self.store.confirmed_answers_for(APPLICANT, {**posting, **update})["salary_expectation", ""]
            self.assertEqual(answer["scope_type"], expected)

    def test_same_posting_uses_only_the_selected_applicants_answer(self):
        saved = field("f1", "What is your gender identity?", "select", ["Male", "Female"])
        self.remember(saved, "Male")
        self.assertEqual(self.store.confirmed_answers_for("Second Applicant"), {})
        self.remember(saved, "Female", "Second Applicant")
        live = field("f1", "Gender Identity", "select", ["Woman", "Man", "Decline"])
        for name, expected in ((APPLICANT, "Man"), ("Second Applicant", "Woman")):
            answer, = host.preview({**request(live), "applicant": name}, snapshot, self.model, memory_store=self.store)["answers"]
            self.assertEqual(answer["value"], expected)

    def test_unsupported_control_keeps_the_found_answer_for_manual_selection(self):
        saved = field("f1", "Gender Identity", "select", ["Male", "Female"])
        self.remember(saved, "Male")
        live = {**field("f1", "Gender Identity", "unsupported"), "unsupported": True}
        payload = {**request(live), "use_codex": False}
        payload["binding"]["request_id"] = "b74f87bc-59ad-49cf-a6c5-9361e3bbb19b"
        payload["trace_attempt"] = payload["binding"]["request_id"] + ":1796507808333"
        trace = Mock()
        answer, = host.preview(payload, snapshot, self.model, memory_store=self.store, trace_preview=trace)["answers"]
        self.assertEqual((answer["status"], answer["value"], answer["saved_value"]), ("manual", None, "Male"))
        lookup = trace.call_args.args[4]["f1"]["confirmed_answer_lookup"]
        self.assertEqual((lookup["found"], lookup["applicable"], lookup["filled"]),
                         ("yes", "no:options_unavailable", "unsupported_control:unsupported"))

    def test_migration_preserves_scoped_tier_two_answers_and_backup(self):
        saved = field("f1", "Salary expectations")
        label = {key: saved[key] for key in ("question", "choices", "context")}
        entry = {"field": label, "answer": "A user-confirmed range", "status": "confirmed", "origin": "offerpath-memory",
                 "scope": "posting", "platform": "greenhouse", "tenant": "example", "requisition": "123"}
        self.store.remember_answer(APPLICANT, "semantic", json.dumps(list(label.values())), "original", entry, [])
        backup, counts = migrate(self.store)
        self.assertTrue(backup.is_file())
        self.assertEqual(counts["mapped"], 1)
        payload = request(saved)
        answer, = host.preview(payload, snapshot, self.model, memory_store=self.store)["answers"]
        self.assertEqual(answer["value"], entry["answer"])
        payload["posting"]["url"] = "https://job-boards.greenhouse.io/another/jobs/123"
        payload["use_codex"] = False
        self.assertEqual(self.store.confirmed_answers_for(APPLICANT, {
            "platform": "greenhouse", "tenant": "another", "requisition": "123"}), {})
        other, = host.preview(payload, snapshot, self.model, memory_store=self.store)["answers"]
        # No scoped match remains, so the ordinary compensation default applies.
        self.assertEqual(other["value"], "$160000")
        self.assertIn("approved default", other["reason"])
