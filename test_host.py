from concurrent.futures import ThreadPoolExecutor, TimeoutError
from base64 import b64decode
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Event, Semaphore, Timer
from time import monotonic
import time
import unittest
from unittest.mock import Mock, patch

import host


APPLICANT = "Synthetic Person"
SETUP = Path(APPLICANT + " - Application.md")
PROGRESS = Path("Application Queue Progress.md")
SPONSORSHIP = "Do you require visa sponsorship now or in the future?"
STANDING = "## Application Answers\n| Requires U.S. employment visa sponsorship now or in the future | No |\n"


def field(identity, question, kind="text", choices=None, context=""):
    return {"id": identity, "question": question, "type": kind, "choices": choices or [],
            "context": context, "required": True, "unsupported": False, "max_length": None}


def request(*fields):
    return {"applicant": APPLICANT, "binding": {"request_id": "q1", "document_id": "doc1", "revision": "r1",
                                               "tab_id": 1, "frame_id": 0},
            "posting": {"url": "https://job-boards.greenhouse.io/example/jobs/123", "employer": "Example",
                        "role": "Engineer", "description": "Maintain deployment tooling.", "job_country": "US"},
            "fields": list(fields), "use_codex": True}


def snapshot(applicant):
    return [(SETUP, STANDING)], [{"id": "Profile:2", "text": "Maintained and improved deployment tooling."}], {}, "Approved.pdf"


class PreviewTests(unittest.TestCase):
    def test_tier_two_drafts_recall_scoped_sqlite_compensation_when_vectors_are_unavailable(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        saved = field("f1", "Salary expectations")
        confirmed = {key: saved[key] for key in ("question", "choices", "context")}
        source = store.remember_answer(APPLICANT, "structured", host.decisions.question_key(confirmed), "applicant",
                                       {"field": confirmed, "scope": "applicant", "status": "confirmed",
                                        "answer": "USD 160,000–180,000 annually"}, host.memory_keywords(saved))
        store.remember_answer(APPLICANT, "structured", host.decisions.question_key(confirmed), "other-posting",
                              {"field": confirmed, "scope": "posting", "tenant": "other", "requisition": "124",
                               "status": "confirmed", "answer": "USD 999,000 annually"}, host.memory_keywords(saved))
        draft = field("f1", "Please explain what salary range you would consider for this position.", "textarea")
        unrelated = field("f2", "Why this role?", "textarea")
        payload = {**request(draft, unrelated), "trace_attempt": "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"}
        payload["binding"]["request_id"] = payload["trace_attempt"].split(":")[0]
        index, trace = Mock(), Mock()
        index.search.return_value = ({}, "unavailable")

        def model(_, fields, evidence):
            recalled = [row for row in evidence if row["source"].startswith("Answer memory ")]
            self.assertEqual([row["source"] for row in recalled], [f"Answer memory {source}"])
            self.assertIn("USD 160,000–180,000 annually", recalled[0]["text"])
            by_id = {field["id"]: field for field in fields}
            self.assertEqual(by_id["f1"]["permitted_memory"], [recalled[0]["id"]])
            self.assertNotIn(recalled[0]["id"], by_id["f2"].get("permitted_memory", []))
            return [{"id": "f1", "value": "I’m targeting USD 160,000–180,000 annually.", "evidence": [recalled[0]["id"]]},
                    {"id": "f2", "value": None, "evidence": []}]

        answer = host.preview(payload, snapshot, model, memory_store=store, index=index, trace_preview=trace)["answers"][0]
        self.assertEqual((answer["status"], answer["evidence"]), ("draft", [f"Answer memory {source}"]))
        self.assertEqual(trace.call_args.args[4]["f1"]["candidates"][0]["source"], f"Answer memory {source}")

    def test_sqlite_work_authorization_accepts_an_additional_dropdown_option(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        saved = field("f1", "Are you authorized to work lawfully in the US?", "select", ["Yes", "No"])
        with patch.object(host.applicant_sources, "resolve"):
            host.save_reviewed_answer({**request(saved), "value": "No"}, directory, store)
        live = field("f1", "Are you legally authorized to work in the US?", "select",
                     ["Yes", "No", "Complicated - would want to discuss."])
        payload = request(live)
        payload["trace_attempt"] = "b74f87bc-59ad-49cf-a6c5-9361e3bbb19b:1796507808333"
        payload["binding"]["request_id"] = payload["trace_attempt"].split(":")[0]
        trace = Mock()
        model = Mock()
        result = host.preview(payload, snapshot, model, memory_store=store, trace_preview=trace)
        self.assertEqual((result["answers"][0]["status"], result["answers"][0]["value"]), ("confirmed", "No"))
        lookup = trace.call_args.args[4]["f1"]["confirmed_answer_lookup"]
        self.assertEqual((lookup["found"], lookup["scope"], lookup["adapted"]), ("yes", "global", "option_matched"))
        payload["fields"] = [{**live, "choices": ["Yes", "Complicated - would want to discuss."]}]
        result = host.preview(payload, snapshot, model, memory_store=store, trace_preview=trace)
        self.assertEqual(result["answers"][0]["value"], "Yes")
        self.assertEqual(trace.call_args.args[4]["f1"]["sqlite_lookup"]["rejected"]["choices"], 1)
        for suffix, expected in (("in the US without sponsorship?", "No"), ("in Canada?", None)):
            payload["fields"] = [{**live, "question": "Are you legally authorized to work " + suffix}]
            result = host.preview(payload, snapshot, model, memory_store=store, trace_preview=trace)
            self.assertEqual(result["answers"][0]["value"], expected)
        payload["fields"] = [live]
        other_wording = {**saved, "question": "Are you currently authorized to work in the United States?"}
        stored_field = {key: other_wording[key] for key in ("question", "choices", "context")}
        other = {"field": stored_field, "scope": "posting", "tenant": "other", "requisition": "123", "answer": "Yes"}
        store.remember_answer(APPLICANT, "structured", host.decisions.question_key(stored_field), "other-posting",
                              other, host.memory_keywords(other_wording))
        result = host.preview(payload, snapshot, model, memory_store=store, trace_preview=trace)
        self.assertEqual(result["answers"][0]["value"], "No")
        self.assertEqual(trace.call_args.args[4]["f1"]["confirmed_answer_lookup"]["scope"], "global")
        store.remember_answer(APPLICANT, "structured", host.decisions.question_key(stored_field), "applicant",
                              {**other, "scope": "applicant"}, host.memory_keywords(other_wording))
        result = host.preview(payload, snapshot, model, memory_store=store, trace_preview=trace)
        self.assertEqual(result["answers"][0]["value"], "No")
        model.assert_not_called()

    def test_sqlite_us_authorization_keywords_cover_reworded_posting_questions(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        saved = field("f1", "Are you authorized to work lawfully in the US?", "select", ["Yes", "No"])
        with patch.object(host.applicant_sources, "resolve"):
            host.save_reviewed_answer({**request(saved), "value": "Yes"}, directory, store)
        model = Mock()
        for wording in ("Are you legally authorized to work in the country where you are applying for employment?",
                        "Do you currently have legal work authorization in the country where this position is based?",
                        "Are you legally authorized to work in the country where the job is located?",
                        "Are you legally authorized to work in the country for which you are applying?"):
            with self.subTest(wording=wording):
                payload = request(field("f1", wording, "select", ["No", "Yes"]))
                payload["posting"]["url"] = "https://job-boards.greenhouse.io/example/jobs/124"
                answer = host.preview(payload, snapshot, model, memory_store=store)["answers"][0]
                self.assertEqual(answer["value"], "Yes")
                self.assertIn("Field key match", answer["evidence"][0])
                payload["posting"].pop("job_country")
                self.assertIsNone(host.preview(payload, snapshot, model, memory_store=store)["answers"][0]["value"])
        model.assert_not_called()

    def test_reuses_confirmed_us_authorization_without_widening_its_conditions(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        standard = field("f1", "Are you legally authorized to work in the US?", "radio", ["Yes", "No"])
        reviewed = {key: standard[key] for key in ("question", "choices", "context")}
        record = {"field": reviewed, "answer": "Yes", "status": "confirmed", "origin": "offerpath-memory",
                  "scope": "posting", "tenant": "example", "requisition": "123", "platform": "greenhouse"}
        store.remember_answer(APPLICANT, "structured", host.decisions.question_key(reviewed), "historical", record,
                              host.memory_keywords(standard))
        relative = {**standard, "question": "Do you currently have legal work authorization in the country where this position is based?"}
        model = Mock()
        for question in (standard, relative, {**relative, "question": "Are you authorized to work in Canada?"},
                         {**relative, "question": "Are you authorized to work for all employers in the US on a full-time basis?"}):
            payload = request(question)
            payload["posting"]["url"] = "https://job-boards.greenhouse.io/other/jobs/124"
            result = host.preview(payload, snapshot, model, memory_store=store)["answers"][0]
            self.assertEqual(result["value"], "Yes" if question in (standard, relative) else None)
        with patch.object(host.applicant_sources, "resolve"):
            self.assertEqual(host.save_reviewed_answer({**request(relative), "value": "Yes"}, directory, store)["scope"], "applicant")
        stored = [row for row in store.remembered_answers(APPLICANT, "structured") if row["scope"] == "applicant"]
        self.assertEqual(stored[0]["job_country"], "US")
        payload = request(relative)
        payload["posting"]["url"] = "https://job-boards.greenhouse.io/other/jobs/124"
        payload["posting"].pop("job_country")
        self.assertIsNone(host.preview(payload, snapshot, model, memory_store=store)["answers"][0]["value"])
        model.assert_not_called()

    def test_sqlite_sponsorship_keywords_separate_country_and_timeframe(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        saved = field("f1", "Do you need visa sponsorship to work in the United States now or in the future?",
                      "select", ["Yes", "No"])
        with patch.object(host.applicant_sources, "resolve"):
            receipt = host.save_reviewed_answer({**request(saved), "value": "No"}, directory, store)
        self.assertEqual((receipt["memory_kind"], receipt["scope"]), ("structured", "applicant"))
        self.assertEqual(len(store.remembered_answers(APPLICANT, "structured", ["fact:us-employment-sponsorship"])), 1)
        next_field = field("f1", "Will you now or in the future require employment visa sponsorship to work in the country where this role is based?",
                           "radio", ["No", "Yes"])
        payload = request(next_field)
        source = lambda _: ([(SETUP, "")], [], {}, "Approved.pdf")
        answer = host.preview(payload, source, Mock(), memory_store=store)["answers"][0]
        self.assertEqual(answer["value"], "No")
        self.assertIn(" match", answer["evidence"][0])
        for wording, expected in (("Do you currently need visa sponsorship to work in the United States?", "No"),
                                  ("Do you need visa sponsorship to work in Canada now or in the future?", None)):
            payload["fields"] = [{**next_field, "question": wording}]
            self.assertEqual(host.preview(payload, source, Mock(), memory_store=store)["answers"][0]["value"], expected)

    def test_required_linkedin_in_profile_textarea_uses_the_confirmed_url(self):
        prompt = field("f1", "Where can we learn more about you? Please add your LinkedIn, GitHub, Personal Websites, etc.",
                       "textarea", context="LinkedIn URL is required.")
        url = "https://www.linkedin.com/in/synthetic-person"
        source = lambda _: ([(SETUP, STANDING + f"| LinkedIn | {url} |\n")], [], {}, "Approved.pdf")
        model = Mock()
        answer = host.preview(request(prompt), source, model)["answers"][0]
        self.assertEqual((answer["status"], answer["value"]), ("confirmed", url))
        model.assert_not_called()

    def test_long_textarea_reaches_the_default_drafting_instruction(self):
        question = ("We work in small teams and value clear communication. " * 34
                    + "How would you structure your week to keep the team aligned?")
        payload = request(field("f1", question, "textarea"))
        payload["trace_attempt"] = "b74f87bc-59ad-49cf-a6c5-9361e3bbb19b:1796507808333"
        payload["binding"]["request_id"] = payload["trace_attempt"].split(":")[0]
        index = Mock()
        index.search.return_value = ({}, "ready")
        model = Mock(return_value=[{"id": "f1", "value": None, "evidence": []}])
        trace = Mock()
        host.preview(payload, snapshot, model, index=index, trace_preview=trace, matching_rules=lambda *_: [],
                     default_rule_loader=lambda: {"version": 2, "instruction": "Use a concrete weekly routine."})
        drafted, = model.call_args.args[1]
        self.assertEqual(drafted["question"], question)
        self.assertEqual(drafted["instruction"], "Use a concrete weekly routine.")
        self.assertEqual(trace.call_args.args[4]["f1"]["draft_rule"]["source"], "default")

    def test_completed_stream_answer_is_emitted_before_later_answer(self):
        answer = {"id": "f1", "value": 'A bracket ] and "quote".', "evidence": [], "discretionary": True}
        first = json.dumps(answer)
        received = []
        decoder = host.AnswerStream(received.append)
        decoder.feed('{"answers":[' + first[:-1])
        self.assertEqual(received, [])
        decoder.feed(first[-1] + ',{"id":"f2"')
        self.assertEqual(received, [answer])
        decoder.feed(',"value":null}]}')
        self.assertEqual([item["id"] for item in received], ["f1", "f2"])

    def test_codex_delivers_each_draft_before_starting_the_next_question(self):
        payload = request(field("f1", "Why this role?", "textarea"),
                          field("f2", "What interests you about this company?", "textarea"))
        received = []
        calls = []

        def complete(prompt, _timeout):
            self.assertEqual(len(received), len(calls))
            identity = json.loads(prompt.split("Application data:\n")[-1])["fields"][0]["id"]
            calls.append(identity)
            return {"answers": [{"id": identity, "value": "I am interested in the opportunity to improve tooling.",
                                 "evidence": [], "discretionary": True}],
                    "usage": {"model": host.CODEX_MODEL, "uncached": 20, "cached": 5, "output": 10}}

        with patch.object(host, "execute_codex", side_effect=complete):
            result = host.preview(payload, snapshot, report_answer=lambda binding, answer: received.append(answer))
        self.assertEqual(calls, ["f1", "f2"])
        self.assertEqual(received, result["answers"])
        self.assertEqual(result["model_calls"], 2)
        self.assertEqual(result["model_usage"]["output"], 20)

    def test_codex_drafts_the_first_required_question_alone_then_the_rest_together(self):
        optional = {**field("f1", "Please provide a link to your personal website.", "textarea"), "required": False}
        payload = request(optional, field("f2", "Why this role?", "textarea"),
                          field("f3", "What interests you about this company?", "textarea"),
                          field("f4", "Briefly describe the most complex AI agent you have built.", "textarea"))
        calls = []

        def complete(prompt, _timeout):
            identities = [row["id"] for row in json.loads(prompt.split("Application data:\n")[-1])["fields"]]
            calls.append(identities)
            return {"answers": [{"id": identity, "value": "I build reliable deployment tooling for production teams.",
                                 "evidence": [], "discretionary": True} for identity in identities],
                    "usage": {"model": host.CODEX_MODEL, "uncached": 20, "cached": 5, "output": 10}}

        with patch.object(host, "execute_codex", side_effect=complete):
            result = host.preview(payload, snapshot, report_answer=lambda *_: None)
        self.assertEqual(calls[0], ["f2"])
        self.assertEqual(sorted(calls[1]), ["f1", "f3", "f4"])
        self.assertEqual(calls[1][-1], "f1")
        self.assertEqual(result["model_calls"], 2)

        def slow(prompt, _timeout):
            if calls:
                raise host.CodexRunError("timeout")
            calls.append("first")
            return complete(prompt, _timeout)

        calls.clear()
        with patch.object(host, "execute_codex", side_effect=slow):
            answers = {row["id"]: row for row in host.preview(payload, snapshot, report_answer=lambda *_: None)["answers"]}
        self.assertTrue(answers["f2"].get("value") or answers["f2"].get("draft_value"), answers["f2"])
        self.assertIsNone(answers["f4"]["value"])
        self.assertEqual(answers["f4"]["reason"], "Codex timed out.")

    def test_codex_usage_limit_is_reported_and_stops_further_drafting(self):
        limit = ("You\u2019ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit "
                 "https://chatgpt.com/settings/usage to purchase more credits or try again at 8:02 PM.")
        events = "\n".join(json.dumps(event) for event in (
            {"type": "thread.started", "thread_id": "fixture"}, {"type": "turn.started"},
            {"type": "error", "message": limit}, {"type": "turn.failed", "error": {"message": limit}}))
        self.assertEqual(host.codex_error(events), limit)
        error = host.CodexRunError("usage_limit", None, limit)
        reason = host.codex_failure_reason(error)
        self.assertIn("usage limit", reason)
        self.assertIn("try again at 8:02 PM", reason)
        self.assertNotIn("https://", reason)
        self.assertEqual(host.codex_failure_reason(host.CodexRunError("failed")), "")

        payload = request(field("f1", "Why this role?", "textarea"), field("f2", "What interests you here?", "textarea"),
                          field("f3", "Describe the most complex AI agent you have built.", "textarea"))
        calls = []

        def refused(prompt, _timeout):
            calls.append(prompt)
            raise error

        with patch.object(host, "execute_codex", side_effect=refused):
            answers = host.preview(payload, snapshot, report_answer=lambda *_: None)["answers"]
        self.assertEqual(len(calls), 1, "after a usage limit, no further Codex runs are attempted")
        for answer in answers:
            self.assertIsNone(answer["value"], answer)
            self.assertIn("reached its usage limit", answer["reason"])

    def test_claude_code_drafts_with_the_chosen_model_and_reported_cost(self):
        payload = request(field("f1", "Why this role?", "textarea"), field("f2", "What would you build first?", "textarea"))
        payload["draft_provider"] = "claude"
        payload["claude_model"] = "opus"
        result_json = {"type": "result", "subtype": "success", "is_error": False, "total_cost_usd": 0.0125,
                       "usage": {"input_tokens": 10, "cache_creation_input_tokens": 900, "cache_read_input_tokens": 300,
                                 "output_tokens": 80},
                       "modelUsage": {"claude-haiku-5-5": {"outputTokens": 5}, "claude-opus-5-5": {"outputTokens": 80}}}
        commands = []

        class FakeClaude:
            returncode = 0

            def __init__(self, command, **options):
                commands.append((command, options))

            def communicate(self, prompt=None, timeout=None):
                ids = [row["id"] for row in json.loads(prompt.split("Application data:\n", 1)[1])["fields"]]
                answers = [{"id": identity, "value": "I am interested in building reliable agents for this team.",
                            "evidence": [], "discretionary": True} for identity in ids]
                return json.dumps({**result_json, "structured_output": {"answers": answers}}), ""

            def kill(self):
                pass

        with patch.object(host.subprocess, "Popen", FakeClaude), patch.object(host, "claude_executable", return_value="claude"),                 patch.dict(host.os.environ, {"ANTHROPIC_API_KEY": "fixture-key"}), patch.object(host, "execute_codex") as codex:
            answers = host.preview(payload, snapshot, report_answer=lambda *_: None)["answers"]
        codex.assert_not_called()
        self.assertEqual([answer["status"] for answer in answers], ["draft", "draft"])
        self.assertEqual(len(commands), 2, "the first question is drafted alone, then the rest")
        command, options = commands[0]
        self.assertEqual(command[command.index("--model") + 1], "opus")
        self.assertEqual(command[command.index("--tools") + 1], "")
        self.assertEqual(json.loads(command[command.index("--json-schema") + 1]), host.SCHEMA)
        self.assertIn("--no-session-persistence", command)
        self.assertNotIn("ANTHROPIC_API_KEY", options["env"], "drafts use the Claude sign-in, not an API key")
        usage, _, _ = host.claude_result(json.dumps(result_json))
        self.assertEqual(usage, {"uncached": 910, "cached": 300, "output": 80, "model": "claude-opus-5-5", "cost_usd": "0.012500"})
        self.assertEqual(host.estimate_usage(usage), host.Decimal("0.0125"))
        self.assertIn("Claude Code reported USD 0.0125", host.history_cost(1, [usage]))

    def test_claude_code_usage_limit_names_claude_and_its_reset(self):
        limit = {"type": "result", "subtype": "success", "is_error": True,
                 "result": "You've hit your weekly limit · resets Dec 16, 2am (America/Chicago)"}

        class Refused:
            returncode = 1

            def __init__(self, *_args, **_options):
                pass

            def communicate(self, prompt=None, timeout=None):
                return json.dumps(limit), ""

        with patch.object(host.subprocess, "Popen", Refused), patch.object(host, "claude_executable", return_value="claude"):
            with self.assertRaises(host.CodexRunError) as raised:
                host.execute_claude("prompt", 5, "sonnet")
        self.assertEqual(raised.exception.status, "usage_limit")
        _, _, detail = host.claude_result(json.dumps({"type": "result", "subtype": "error_during_execution",
                                                     "is_error": True, "errors": ["The spending limit was reached."]}))
        self.assertTrue(host.USAGE_LIMIT.search(detail), detail)
        reason = host.codex_failure_reason(raised.exception)
        self.assertIn("Claude Code has reached its usage limit", reason)
        self.assertIn("resets Dec 16, 2am (America/Chicago)", reason)
        with self.assertRaisesRegex(ValueError, "Claude model"):
            host.execute_claude("prompt", 5, "gpt")
        payload = request(field("f1", "Why this role?", "textarea"))
        payload.update(draft_provider="claude", claude_model="unknown")
        with self.assertRaisesRegex(ValueError, "Claude model"):
            host.preview(payload, snapshot)

    @unittest.skipUnless(sys.platform == "win32", "Windows packaged Codex executable")
    def test_codex_recovers_after_a_packaged_update_even_with_an_old_path(self):
        stale = r"C:\Program Files\WindowsApps\OpenAI.Codex_26.1123.0_x64__2p2nqsd0c76g0\app\resources\codex.exe"
        current = stale.replace("26.1123.0", "26.1209.0")
        with patch.dict(host.os.environ, {"AUTO_BID_CODEX_EXE": stale}), \
                patch.object(host.shutil, "which", return_value=None), \
                patch.object(host, "installed_windows_codex", return_value=current) as resolve:
            self.assertEqual(host.codex_executable(), current)
        resolve.assert_called_once()

    def test_codex_preserves_an_explicit_custom_cli_path(self):
        custom = str(Path("tools") / "codex.exe")
        with patch.dict(host.os.environ, {"AUTO_BID_CODEX_EXE": custom}), \
                patch.object(host.shutil, "which", return_value=None), \
                patch.object(host, "installed_windows_codex") as resolve:
            self.assertEqual(host.codex_executable(), custom)
        resolve.assert_not_called()

    def test_weekly_limit_records_the_failed_batch_without_filling_placeholders(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "drafting.sqlite3")
        payload = request(field("f1", "What interests you about this role?", "textarea"),
                          field("f2", "How many years of presales experience do you have?", "number"),
                          field("f3", "Are you comfortable with 10% travel in this position?", "select", ["Yes", "No"]))
        payload.update(draft_provider="claude", claude_model="sonnet")
        refusal = host.CodexRunError("usage_limit", detail="You've hit your weekly limit · resets Dec 16, 2am",
                                     provider="Claude")
        with patch.object(host, "execute_claude", side_effect=refusal) as claude, patch.object(host, "execute_codex") as codex:
            result = host.preview(payload, snapshot, usage_store=store, report_answer=lambda *_: None)
        claude.assert_called_once()
        codex.assert_not_called()
        self.assertEqual(result["model_status"], "usage_limit")
        self.assertTrue(all(answer["value"] is None for answer in result["answers"]))
        self.assertIn("resets Dec 16, 2am", result["answers"][0]["reason"])
        batch, = store.codex_batches()
        self.assertEqual(batch["requested_model"], "claude:sonnet")
        self.assertEqual(batch["failure_stage"], "usage_limit")
        self.assertIn("resets Dec 16, 2am", batch["failure_reason"])

    def test_ollama_drafts_use_the_selected_model_and_shared_validation(self):
        payload = request(field("f1", "Why this role?", "textarea"))
        payload["draft_provider"] = "ollama"
        payload["ollama_model"] = "qwen3:4b"
        output = {"answers": [{"id": "f1", "value": "I am interested in the role because it focuses on deployment tooling.",
                               "evidence": [], "discretionary": True}],
                  "usage": {"model": "ollama:qwen3:4b", "uncached": 100, "cached": 0, "output": 25}}
        with patch.object(host, "execute_ollama", return_value=output, create=True) as local, \
                patch.object(host, "execute_codex") as codex:
            result = host.preview(payload, snapshot)
        self.assertEqual(result["answers"][0]["status"], "draft")
        self.assertEqual(result["model_usage"]["model"], "ollama:qwen3:4b")
        self.assertEqual(host.estimate_usage(result["model_usage"]), 0)
        self.assertEqual(local.call_args.args[0], "qwen3:4b")
        codex.assert_not_called()

    def test_ollama_sends_structured_prompt_only_to_an_installed_local_model(self):
        def response(value):
            return io.BytesIO(json.dumps(value).encode())

        tags = {"models": [{"name": "qwen3:4b"}, {"name": "remote:latest", "remote_host": "example.test"}]}
        opener = Mock()
        opener.open.side_effect = [response(tags),
                                   response({"done": True, "response": '{"answers":[]}', "prompt_eval_count": 4}),
                                   response(tags)]
        with patch.object(host, "build_opener", return_value=opener):
            result = host.execute_ollama("qwen3:4b", "Test prompt", 5)
            with self.assertRaisesRegex(ValueError, "not installed locally"):
                host.execute_ollama("remote", "Test prompt", 5)
        request = opener.open.call_args_list[1].args[0]
        self.assertEqual(request.full_url, "http://127.0.0.1:11434/api/generate")
        self.assertEqual(json.loads(request.data)["format"], host.SCHEMA)
        self.assertIs(json.loads(request.data)["think"], False, "thinking models break structured output")
        self.assertEqual(result["usage"]["uncached"], 4)
        self.assertEqual(opener.open.call_count, 3)

    def test_ollama_timeout_names_the_model_keeping_the_server_busy(self):
        def response(value):
            return io.BytesIO(json.dumps(value).encode())

        opener = Mock()
        opener.open.side_effect = [response({"models": [{"name": "gemma4:e4b"}]})]
        reason = host.ollama_timeout_reason(opener, "http://127.0.0.1:11434", "gemma4:26b")
        self.assertIn("busy running gemma4:e4b", reason)
        self.assertIn("gemma4:26b could not load", reason)
        opener.open.side_effect = [response({"models": [{"name": "gemma4:26b"}]})]
        self.assertEqual(host.ollama_timeout_reason(opener, "http://127.0.0.1:11434", "gemma4:26b"), "Ollama timed out.")
        opener.open.side_effect = OSError("down")
        self.assertEqual(host.ollama_timeout_reason(opener, "http://127.0.0.1:11434", "gemma4:26b"), "Ollama timed out.")

    def test_ollama_partial_failure_preserves_drafts_and_terminal_usage(self):
        first = {"id": "f1", "value": "I am interested in release engineering.", "evidence": [], "discretionary": True}
        held = {"id": "f2", "value": "A release engineering role is appealing.", "evidence": [], "discretionary": False}
        chunk = '{"answers":[' + json.dumps(first) + ',' + json.dumps(held) + ',{"id":"f3"'
        opener = Mock()
        opener.open.side_effect = [io.BytesIO(b'{"models":[{"name":"gemma4:26b"}]}'),
                                   io.BytesIO(b'\n'.join(json.dumps(row).encode() for row in (
                                       {"response": chunk}, {"done": True, "done_reason": "length",
                                                              "prompt_eval_count": 20, "eval_count": 30})))]
        payload = {**request(field("f1", "Why this role?", "textarea"), field("f2", "Why this team?", "textarea"),
                             field("f3", "Why this company?", "textarea")),
                   "draft_provider": "ollama", "ollama_model": "gemma4:26b"}
        delivered = []
        with patch.object(host, "build_opener", return_value=opener):
            result = host.preview(payload, snapshot, report_answer=lambda _, answer: delivered.append(answer["id"]))
        self.assertEqual(result["model_status"], "partial")
        self.assertEqual(delivered, ["f1"])
        self.assertEqual(result["answers"][1]["draft_value"], held["value"])
        self.assertEqual(result["answers"][2]["reason"], "Ollama reached its output limit before completing the answers.")
        self.assertEqual(result["model_usage"]["output"], 30)
        self.assertNotIn("cached", result["model_usage"])

    def test_ollama_explicit_null_is_an_abstention_on_a_completed_batch(self):
        question = {**field("f1", "Why this role?", "textarea"), "required": False}
        payload = {**request(question), "draft_provider": "ollama", "ollama_model": "gemma4:26b"}
        with patch.object(host, "execute_ollama", return_value={"answers": [{"id": "f1", "value": None}],
                                                              "usage": None, "done_reason": "stop"}):
            result = host.preview(payload, snapshot)
        self.assertEqual(result["model_status"], "no_drafts")
        self.assertEqual((result["answers"][0]["status"], result["answers"][0]["value"]), ("skipped", None))

    def test_ollama_stream_failures_have_distinct_safe_reasons(self):
        first = {"id": "f1", "value": "Example", "evidence": []}
        prefix = json.dumps({"response": '{"answers":[' + json.dumps(first)}).encode() + b"\n"
        for tail, stage in ((b"", "stream_eof"), (b'{"error":"private prompt"}', "server_error"),
                            (b"not-json", "stream_event"), (b'{"done":true}', "answer_json")):
            with self.subTest(stage=stage):
                opener = Mock()
                opener.open.side_effect = [io.BytesIO(b'{"models":[{"name":"gemma4:26b"}]}'), io.BytesIO(prefix + tail)]
                seen = []
                with patch.object(host, "build_opener", return_value=opener), self.assertRaises(host.OllamaDraftError) as error:
                    host.execute_ollama("gemma4:26b", "Fixture", 5, on_answer=seen.append)
                self.assertEqual(error.exception.stage, stage)
                self.assertEqual(error.exception.answers, [first])
                self.assertEqual(seen, [first])
                self.assertNotIn("private prompt", str(error.exception))
                self.assertIsNone(error.exception.usage)
        opener = Mock()
        opener.open.side_effect = [io.BytesIO(b'{"models":[{"name":"gemma4:26b"}]}'), TimeoutError()]
        with patch.object(host, "build_opener", return_value=opener), self.assertRaises(host.OllamaDraftError) as error:
            host.execute_ollama("gemma4:26b", "Fixture", 5)
        self.assertEqual(error.exception.stage, "timeout")

    def test_ollama_field_id_failure_does_not_deliver_a_duplicate(self):
        first = {"id": "f1", "value": "I am interested in release engineering.", "evidence": [], "discretionary": True}
        fields = [field("f1", "Why this role?", "textarea"), field("f2", "Why this team?", "textarea")]
        payload = {**request(*fields), "draft_provider": "ollama", "ollama_model": "gemma4:26b"}
        response = json.dumps({"answers": [first, first, {**first, "id": "unexpected"}]})
        opener = Mock()
        opener.open.side_effect = [io.BytesIO(b'{"models":[{"name":"gemma4:26b"}]}'),
                                   io.BytesIO(json.dumps({"response": response, "done": True}).encode())]
        seen = []
        with patch.object(host, "build_opener", return_value=opener):
            result = host.preview(payload, snapshot, report_answer=lambda _, answer: seen.append(answer["id"]))
        self.assertEqual(seen, ["f1"])
        self.assertEqual(result["model_status"], "partial")
        self.assertIn("duplicate", result["answers"][1]["reason"])
        self.assertEqual(result["answers"][0]["value"], first["value"])

    def test_auto_ollama_keeps_recovered_answer_for_review(self):
        identity = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(field("f1", "Why this role?", "textarea")), "draft_provider": "ollama",
                   "ollama_model": "gemma4:26b", "pilot": {"phase": "draft", "attempt": identity, "remaining_ms": 7500}}
        payload["binding"]["request_id"] = identity.split(":")[0]
        first = {"id": "f1", "value": "I am interested in release engineering.", "evidence": [], "discretionary": True}
        failed = host.OllamaDraftError("answer_json", "Ollama returned malformed answer JSON.", answers=[first])
        index = Mock()
        index.search.return_value = ({}, "ready")
        with patch.object(host, "execute_ollama", side_effect=failed):
            result = host.preview(payload, snapshot, index=index, claim_model=lambda _: True, trace_preview=Mock(), record_prompt=Mock())
        [answer] = result["answers"]
        self.assertEqual(result["model_status"], "partial")
        self.assertIsNone(answer["value"])
        self.assertIsNone(answer["value"])
        self.assertEqual(answer["draft_value"], first["value"])

    def test_ollama_lan_endpoint_and_inference_options(self):
        server = "http://192.168.2.230:11440"
        options = {"temperature": 0.2, "num_ctx": 8192, "num_predict": 256}
        opener = Mock()
        opener.open.side_effect = [io.BytesIO(b'{"models":[{"name":"gemma4:26b"}]}'),
                                   io.BytesIO(b'{"done":true,"response":"{\\"answers\\":[]}"}')]
        with patch.object(host, "build_opener", return_value=opener):
            host.execute_ollama("gemma4:26b", "Fixture prompt", 5, server=server, options=options)
        self.assertEqual(opener.open.call_args_list[0].args[0], server + "/api/tags")
        request = opener.open.call_args_list[1].args[0]
        self.assertEqual(request.full_url, server + "/api/generate")
        self.assertEqual(json.loads(request.data)["options"], options)
        for invalid in (server + "/api/chat", "http://8.8.8.8", "http://user@192.168.2.230"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                host.execute_ollama("gemma4:26b", "Fixture prompt", 5, server=invalid)

    def test_office_choice_rule_excludes_texas_and_keeps_the_pick_on_retry(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "rules.sqlite3")
        rule = store.save_rule(APPLICANT, "office_preference", "", "topic", "random_choice", "Relocation offices", "TX")
        question = "Which of our offices would you prefer to work from?"
        choices = ["Austin", "Houston, TX", "Chicago, IL", "Boston, MA", "Remote"]
        combo = {**field("f1", question), "choice_key": "question_123", "unsupported": True}
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(combo), "trace_attempt": attempt, "observed_choices": {"f1": choices}}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        model, trace, index = Mock(), Mock(), Mock()
        index.search.return_value = ({}, "ready")
        options = dict(source_loader=snapshot, matching_rules=store.matching_rules, model=model, trace_preview=trace, index=index)
        result = host.preview(payload, **options)["answers"][0]
        self.assertIn(result["value"], ["Chicago, IL", "Boston, MA"])
        self.assertEqual(result["rule_id"], rule["rule_id"])
        self.assertEqual(trace.call_args.args[4]["f1"]["topic_label"], "Relocation offices")
        payload["observed_choices"]["f1"] = choices[::-1]
        self.assertEqual(host.preview(payload, **options)["answers"][0]["value"], result["value"])
        payload["observed_choices"]["f1"] = ["Dallas, Texas", "Austin", "Remote"]
        rejected = host.preview(payload, **options)["answers"][0]
        self.assertEqual(rejected["value"], "Dallas, Texas")
        self.assertEqual(rejected["reason"], "Automatic fallback: no confirmed or drafted answer available.")
        model.assert_not_called()

    def test_topic_rule_reuses_explicit_yes_across_relocation_questions(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "rules.sqlite3")
        rule = store.save_rule(APPLICANT, "relocation", "", "topic", "fixed_answer", "", "Yes")
        fields = [field("f1", "Would you be willing to relocate for this position?", "select", ["No", "YES"]),
                  field("f2", "If you do not live locally, are you open to relocating?", "radio", ["Yes", "No"]),
                  field("f3", "This position is based onsite in Mountain View, CA. Are you able to work onsite as required?",
                        "select", ["Yes", "No"]),
                  field("f4", "Will you require relocation assistance?", "select", ["Yes", "No"]),
                  field("f5", "Are you willing to relocate and work onsite?", "select", ["Yes", "No"])]
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(*fields), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        index, model = Mock(), Mock()
        index.search.return_value = ({}, "ready")
        args = dict(source_loader=snapshot, matching_rules=store.matching_rules, model=model,
                    index=index, trace_preview=Mock())
        for request_data in (payload, {**payload, "pilot": {"attempt": attempt, "phase": "local", "remaining_ms": 7500}}):
            answers = host.preview(request_data, **args)["answers"]
            self.assertEqual([item["value"] for item in answers[:2]], ["YES", "Yes"])
            if "pilot" in request_data:
                self.assertEqual([(item["status"], item["value"]) for item in answers[2:]],
                                 [("unresolved", None)] * 3)
            else:
                self.assertEqual([item["value"] for item in answers[2:]], ["No"] * 3)
            self.assertEqual(answers[0]["rule_id"], rule["rule_id"])
        onsite = store.save_rule(APPLICANT, "onsite_work", "", "topic", "fixed_answer", "", "Yes")
        combo = {**fields[2], "type": "text", "unsupported": True, "choices": [], "choice_key": "question_123"}
        answers = host.preview({**payload, "fields": [combo], "observed_choices": {"f3": ["Yes", "No"]}}, **args)["answers"]
        self.assertEqual((answers[0]["value"], answers[0]["rule_id"]), ("Yes", onsite["rule_id"]))
        model.assert_not_called()

    def test_custom_topic_in_applicant_words_answers_matching_questions(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "rules.sqlite3")
        phrases = host.custom_topic_phrases("have you ever worked on this...\nhave you worked at ...")
        rule = store.save_rule(APPLICANT, "custom:prior", "", "topic", "fixed_answer", "", "No",
                               custom_topic=("Prior work on a specific thing", phrases))
        fields = [field("f1", "Have you ever worked on autonomous vehicle software?", "radio", ["Yes", "No, I have not"]),
                  field("f2", "Have you ever worked on payments infrastructure? Please explain.", "textarea"),
                  field("f3", "Have you worked at a startup before?", "select", ["Yes", "No"]),
                  field("f4", "Have you worked at Acme or any of its subsidiaries?", "select", ["Yes", "No"]),
                  field("f5", "Have you ever worked on a project that required a security clearance?", "radio", ["Yes", "No"]),
                  field("f6", "Have you ever worked on robotics?", "select", ["Yes", "Maybe"])]
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(*fields), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        index, model, trace = Mock(), Mock(return_value=[]), Mock()
        index.search.return_value = ({}, "ready")
        answers = {item["id"]: item for item in host.preview(
            payload, source_loader=snapshot, matching_rules=store.matching_rules, model=model, index=index,
            trace_preview=trace)["answers"]}
        self.assertEqual(answers["f1"]["value"], "No, I have not")
        self.assertEqual(answers["f1"]["rule_id"], rule["rule_id"])
        self.assertEqual(answers["f2"]["value"], "No")
        self.assertEqual(answers["f3"]["value"], "No", "a kind of workplace is the applicant's call")
        self.assertEqual(answers["f4"]["value"], "No", "a company outside the work history follows the rule")
        self.assertNotEqual(answers["f5"].get("rule_id"), rule["rule_id"], "legal facts are never answered by a rule")
        self.assertNotEqual(answers["f6"].get("rule_id"), rule["rule_id"], "the answer must fit the offered options")
        self.assertEqual(trace.call_args.args[4]["f1"]["topic_label"], "Prior work on a specific thing")
        store.save_rule(APPLICANT, "custom:prior", "", "topic", "disable", "", "", custom_topic=("Prior work", phrases))
        answers = host.preview(payload, source_loader=snapshot, matching_rules=store.matching_rules, model=model,
                               index=index, trace_preview=Mock())["answers"]
        self.assertFalse(any(item.get("rule_id") == rule["rule_id"] for item in answers))

    def test_applicant_salary_instruction_is_drafted_instead_of_the_built_in_answer(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "rules.sqlite3")
        store.set_draft_basis_check(False)
        instruction = "Use the midpoint of the advertised range."
        store.save_rule(APPLICANT, "custom:pay", "", "topic", "compose", instruction, "",
                        custom_topic=("Compensation", host.custom_topic_phrases("target total compensation")))
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(field("f1", "What is your target total compensation (OTE)?")), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        payload["posting"]["description"] = "Duties. " * 600 + "Salary Range: $146,000 - $258,000 per year."
        index = Mock()
        index.search.return_value = ({}, "ready")
        reply = {"answers": [{"id": "f1", "value": "$202,000", "evidence": [], "discretionary": True}],
                 "usage": {"model": "gpt-6-luna", "uncached": 1000, "cached": 0, "output": 40}}
        for use_codex, value, calls in ((True, "$202,000", 1), (False, "$160000", 0)):
            with patch.object(host, "execute_codex", return_value=reply) as drafted:
                answer = host.preview({**payload, "use_codex": use_codex}, source_loader=snapshot, index=index,
                                      matching_rules=store.matching_rules, trace_preview=Mock(),
                                      record_prompt=Mock(), usage_store=store)["answers"][0]
            self.assertEqual((answer["value"], drafted.call_count), (value, calls), answer)
            if calls:
                self.assertIn(instruction, str(drafted.call_args))
                self.assertIn("$146,000 - $258,000", str(drafted.call_args))

    def test_sponsorship_question_naming_h1b_is_a_us_question_without_a_country(self):
        key = host.decisions.us_eligibility_key
        asked = "Will you now, or in the future, require sponsorship for employment visa status (e.g., H-1B visa status)?"
        self.assertEqual(key(asked), "us-employment-sponsorship")
        for other in ("Will you now or in the future require sponsorship for employment visa status?",
                      "Do you currently require sponsorship for employment visa status (e.g., H-1B)?",
                      "Will you now or in the future require sponsorship to work in Malaysia (e.g., H-1B)?"):
            self.assertIsNone(key(other), other)
        setup = STANDING + "| Requires U.S. employment visa sponsorship now or in the future | No |\n"
        answer = host.preview({**request(field("f1", asked, "radio", ["Yes", "No"])), "use_codex": False},
                              lambda _: ([(SETUP, setup)], [], {}, "Approved.pdf"), Mock())["answers"][0]
        self.assertEqual((answer["status"], answer["value"]), ("confirmed", "No"), answer)

    def test_no_rule_never_denies_an_employer_or_tool_in_the_work_history(self):
        history = "Amazon July 2021 - June 2026\nFacebook August 2018 - June 2021\nOperated Kubernetes clusters."
        for question in ("Have you worked at Amazon?", "Have you worked for AWS before?", "Have you ever worked at Meta?",
                         "Have you ever worked with Kubernetes?"):
            self.assertTrue(host.named_in_history(question, "Tarro", history), question)
        for question in ("Have you worked at Tarro/Wonders?", "Have you ever worked for us?",
                         "Have you ever worked on payments infrastructure?"):
            self.assertFalse(host.named_in_history(question, "Tarro", history), question)
        self.assertTrue(host.named_in_history("Have you ever worked for us?", "Amazon", history))

    def test_referral_rule_in_applicant_words_answers_referral_questions(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "rules.sqlite3")
        phrases = host.custom_topic_phrases("were you referred\nreferred by a current employee\nrelatives employed")
        rule = store.save_rule(APPLICANT, "custom:referral", "", "topic", "fixed_answer", "", "No",
                               custom_topic=("Referrals", phrases))
        fields = [field("f1", "Were you referred by a current Tarro/Wonders employee?", "radio", ["Yes", "No"]),
                  field("f2", "Do you have relatives employed here?", "select", ["Yes", "No"]),
                  field("f3", "If you were referred by a current employee, what is their full name?"),
                  field("f4", "Were you referred, and do you require visa sponsorship?", "radio", ["Yes", "No"])]
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(*fields), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        index = Mock()
        index.search.return_value = ({}, "ready")
        answers = host.preview(payload, source_loader=snapshot, matching_rules=store.matching_rules,
                               model=Mock(return_value=[]), index=index, trace_preview=Mock())["answers"]
        by_rule = {item["id"]: item["value"] for item in answers if item.get("rule_id") == rule["rule_id"]}
        self.assertEqual(by_rule, {"f1": "No", "f2": "No"}, answers)

    def test_a_no_rule_selects_the_sentence_that_says_no(self):
        def pick(*choices):
            return host.custom_topic_answer(field("f1", "Have you worked here?", "radio", list(choices)), "No")
        self.assertEqual(pick("I am a previous employee", "I am a current contractor", "I have not worked at Wonders"),
                         "I have not worked at Wonders")
        self.assertEqual(pick("Former employee", "Never worked here"), "Never worked here")
        self.assertIsNone(pick("I am a previous employee", "I do not wish to answer", "I am not sure"))
        self.assertIsNone(pick("I have not worked here", "I have never contracted here"))

    def test_sponsorship_wordings_are_recognized_by_what_they_ask(self):
        region = host.decisions.sponsorship_region
        for question in ("Will you now or in the future require sponsorship for U.S. employment visa status (e.g., H-1B visa status)?",
                         "Do you now, or will you in the future, require sponsorship to work in the US?",
                         "Will you now or in the future require immigration sponsorship (e.g. H-1B sponsorship)?",
                         "Will you now or in the future require sponsorship to work within the United States?"):
            self.assertEqual(region(question), "us", question)
        for question in ("Will you require sponsorship now or in the future?",
                         "Will you now or in the future require immigration sponsorship to work for Crusoe?",
                         "Will you now or in the future require sponsorship for employment visa status in this country?"):
            self.assertEqual(region(question), "posting", question)
        for question in ("Are you authorized to work in the U.S. without current or future sponsorship?",
                         "Do you currently require sponsorship to work in the United States?",
                         "Will you now or in the future require sponsorship to work in Canada?",
                         "Will you now or in the future not require sponsorship to work in the US?",
                         "If yes, what type of sponsorship?"):
            self.assertIsNone(region(question), question)

    def test_any_sponsorship_question_is_answered_from_the_saved_us_facts(self):
        setup = (STANDING + "| Currently authorized to work lawfully in the United States | Yes |\n"
                 "| Requires U.S. employment visa sponsorship now or in the future | No |\n")
        def ask(question, country=None, content=setup, choices=("Yes", "No"), kind="radio"):
            payload = {**request(field("f1", question, kind, list(choices))), "use_codex": False}
            payload["posting"].pop("job_country", None)
            if country:
                payload["posting"]["job_country"] = country
            loader = lambda _: ([(SETUP, content)], [], {}, "Approved.pdf")
            return host.preview(payload, loader, Mock())["answers"][0]["value"]
        for question in ("Do you currently require sponsorship to work in the United States?",
                         "Will you in the future require sponsorship (e.g., H-1B) to work in the US?",
                         "Will you now, or in the future, require CRA to commence (sponsor) an immigration case in order to employ you (for example, H1-B)?",
                         "Are you going to need us to sponsor a U.S. work visa?".replace("Are you going to need", "Will you need")):
            self.assertEqual(ask(question), "No", question)
        for question in ("Are you legally authorized to work in the U.S. without current or future sponsorship?",
                         "I am authorized to work in the United States and do not require current or future visa sponsorship."):
            self.assertEqual(ask(question), "Yes", question)
        self.assertEqual(ask("Will you require visa sponsorship?", "US"), "No")
        for question, country in (("Will you require visa sponsorship?", None),
                                  ("Will you require visa sponsorship to work in Canada?", "US"),
                                  ("Have you secured executive sponsorship for a project at work?", "US"),
                                  ("Are you authorized to work in the US and will you require sponsorship?", "US")):
            self.assertIsNone(ask(question, country), question)
        full_time = "Are you authorized to work full-time in the United States without sponsorship?"
        self.assertEqual(ask(full_time), "No", "needs its own saved fact")
        own = setup + "| Currently authorized to work for all employers in the United States on a full-time basis | Yes |\n"
        self.assertEqual(ask(full_time, content=own), "Yes")
        needs = setup.replace("future | No |", "future | Yes |")
        self.assertEqual(ask("Do you currently require sponsorship to work in the United States?", content=needs), "No")

    def test_ashby_residence_city_picker_uses_the_profile_residence(self):
        residence = {"residence": ("Example City", "TX", "Texas", "Profile.md:12")}
        load = lambda _: ([(SETUP, STANDING)], [], residence, "Approved.pdf")
        asked = {**field("f1", "What city and state do you currently reside in?"), "unsupported": True,
                 "choice_key": "ashby-current-location"}
        payload = request(asked)
        payload["posting"].update(platform="ashby", url="https://jobs.ashbyhq.com/example/0663a54c-00f9-402f-a28d-a6d513f27d17/application",
                                  tenant="example", requisition="0663a54c-00f9-402f-a28d-a6d513f27d17")
        answer = host.preview(payload, load, Mock())["answers"][0]
        self.assertEqual(answer["value"], "Example City, Texas, United States", answer)
        self.assertTrue(answer["lookup"]["exact"])
        payload["fields"] = [{**asked, "question": "From which country will you work?",
                              "context": "Please select CITY and COUNTRY from the options"}]
        self.assertEqual(host.preview(payload, load, Mock())["answers"][0]["value"], "Example City, Texas, United States")
        for question in ("Where are you currently located?", "Location", "Where are you based these days?"):
            payload["fields"] = [{**asked, "question": question}]
            self.assertEqual(host.preview(payload, load, Mock())["answers"][0]["value"], "Example City, Texas, United States", question)
        payload["fields"] = [{**asked, "question": "Which city would you relocate to?"}]
        self.assertIsNone(host.preview(payload, load, Mock())["answers"][0]["value"])

    def test_confirmed_shared_postal_address(self):
        contacts = {"residence": ("Example City", "TX", "Texas", "Profile.md")}
        self.assertIsNone(host.postal_answer(field("f1", "Mailing Address"), contacts))
        contacts["postal_address"] = ("1 Main St", "Example City", "TX", "78701")
        self.assertIsNone(host.postal_answer(field("f1", "Mailing Address"), contacts))
        contacts["mailing_matches_home"] = True
        for label, options, expected in (("State / Province", ["OH", "TX"], "TX"),
                                         ("Country of residence", ["Canada", "USA"], "USA")):
            self.assertEqual(host.postal_answer(field("f1", label, "select", options), contacts)["value"], expected)
        for label, expected in (("Mailing Address", "1 Main St, Example City, TX 78701"),
                                ("Residential Address", "1 Main St, Example City, TX 78701"),
                                ("Street Address", "1 Main St"), ("Postal Code", "78701")):
            self.assertEqual(host.postal_answer(field("f1", label), contacts)["value"], expected)
        for label in ("Employer Address", "Address Line 2", "Email Address"):
            self.assertIsNone(host.postal_answer(field("f1", label), contacts))

    def test_one_week_availability(self):
        setup = (SETUP, STANDING + "| Notice period | 1 week |\n")
        for question, kind, expected in (("Preferred start date","date","2027-01-04"),
                                        ("When can you start?", "text", "01/04/2027"),
                                        ("Notice period in days", "number", "7"),
                                        ("Notice period", "text", "1 week"),
                                        ("Can you start immediately?", "text", "No")):
            self.assertEqual(host.start_availability(field("f1",question,kind),setup,host.date(2026,12,28))["value"],expected)
        self.assertIsNone(host.start_availability(field("f1","Employment 1 start date year"),setup))

    def test_real_postal_labels_and_empty_unit(self):
        contacts = {"residence": ("Austin", "TX", "Texas", "Profile.md"), "mailing_matches_home": True,
                    "postal_address": ("1 Main St", "Austin", "TX", "78701")}
        fields = [
            field("f1","Address"), field("f2","City"),
            field("f3",'Zip Code / Postal Code (non-U.S. based candidates, please enter "00000")'),
            field("f4","State (If you do not live in any of the states listed, please select Other.)",
                  "select", ["Alabama","Texas","Other"]),
            field("f5","What is your primary mailing address?",context="Should you receive an offer, this will be used for offer and onboarding purposes."),
            field("f6","Home Address - Line 1",context="Please enter your Street Address (i.e. 1234 Main St.)"),
            {**field("f7","Address Line 2"),"required":False},
            field("f8","Home Address - ZIP Code"),
            field("f9","What is your legal mailing address?")]
        source=lambda _: ([(SETUP,STANDING)],[],contacts,"Approved.pdf")
        result=host.preview({**request(*fields),"use_codex":False},source,Mock())
        self.assertEqual([a["value"] for a in result["answers"]],
                         ["1 Main St","Austin","78701","Texas","1 Main St, Austin, TX 78701","1 Main St",
                          None,"78701","1 Main St, Austin, TX 78701"])
        self.assertIsNone(host.postal_answer(field("f1","Address",context="Previous employer"),contacts))

    def test_spoken_language_uses_only_confirmed_language_rows(self):
        setup = (SETUP, STANDING + "| Spoken languages | English |\n| English proficiency | Fluent |\n")
        for label, expected in (("Languages spoken", "English"), ("Are you fluent in English?", "Yes"),
                                ("English proficiency", "Fluent")):
            self.assertEqual(host.spoken_language_answer(field("f1", label), setup)["value"], expected)
        for label in ("Programming languages", "Native language", "Are you fluent in Spanish?"):
            self.assertIsNone(host.spoken_language_answer(field("f1", label), setup))

    def test_residence_text_fields_use_the_part_of_the_address_asked_for(self):
        contacts = {"residence": ("Example City", "TX", "Texas", "Profile.md:12")}
        def ask(question):
            answer = host.residence_answer(field("f1", question), contacts)
            return answer and answer["value"]
        for question, expected in (
                ("What city and state do you currently reside in?", "Example City, TX"),
                ("In which city do you currently reside?", "Example City"),
                ("What state do you currently reside in:", "Texas"),
                ("Which country do you currently reside in?", "United States"),
                ("Where are you currently located, city and country?", "Example City, Texas, United States"),
                ("Current location (e.g. San Francisco, CA):", "Example City, TX"),
                ("Location (City)", "Example City"),
                ("From which country will you work?", "United States"),
                ("What location will you work from?", "Example City, TX"),
                ("Where are you currently located?", "Example City, TX"),
                ("Where are you based right now?", "Example City, TX"),
                ("Please let us know where you are physically located at the moment", "Example City, TX"),
                ("What city are you living in today?", "Example City")):
            self.assertEqual(ask(question), expected, question)
        for question in ("Which location are you applying for?", "What city would you relocate to?",
                         "Where do you work?", "Please state your full legal name:", "Are you located in New York?",
                         "Which office location are you interested in?", "Where would you like to be based?",
                         "Where is your current employer located?", "What time zone are you located in?",
                         "How long have you lived at your current location?"):
            self.assertIsNone(ask(question), question)

    def test_a_note_under_a_linkedin_field_does_not_block_the_saved_link(self):
        link = "https://www.linkedin.com/in/example/"
        load = lambda _: ([(SETUP, STANDING + f"| Linkedin | {link} |\n")], [], {}, "Approved.pdf")
        fields = [field("f1", "LinkedIn", "url", context="Please include the link to your Linkedin or other relevant website"),
                  field("f2", "LinkedIn Profile", context="Candidates without LinkedIn profiles will not be considered.")]
        answers = host.preview({**request(*fields), "use_codex": False}, load, Mock())["answers"]
        self.assertEqual([row["value"] for row in answers], [link, link], answers)
        self.assertFalse(host.linkedin_field(field("f3", "How often do you post on LinkedIn?")))

    def test_legal_name_asked_as_a_question_uses_the_profile(self):
        contacts = {"legal_name": {"name": "Sample Applicant", "first": "Sample", "last": "Applicant", "source": "Profile.md"}}
        load = lambda _: ([(SETUP, STANDING)], [], contacts, "Approved.pdf")
        fields = [field("f1", "What is your Legal Name?"), field("f2", "Please state your full legal name:"),
                  field("f3", "What is your legal first name?")]
        answers = host.preview({**request(*fields), "use_codex": False}, load, Mock())["answers"]
        self.assertEqual([row["value"] for row in answers], ["Sample Applicant", "Sample Applicant", "Sample"], answers)
        self.assertIsNone(host.legal_name_label("what is the legal name of your referrer?"))

    def test_greenhouse_public_record_confirms_a_us_job_for_sponsorship_questions(self):
        us = {"location": {"name": "Palo Alto, CA"}, "offices": [{"location": "Palo Alto, CA, United States"}]}
        for document, expected in ((us, True), ({"location": {"name": "Remote - US"}, "offices": []}, True),
                                   ({"location": {"name": "Toronto, CA"}, "offices": []}, False),
                                   ({"location": {"name": "Palo Alto, CA; London, UK"}, "offices": []}, False),
                                   ({"location": {"name": "Remote"}, "offices": []}, False),
                                   ({"location": {"name": "Remote"}, "offices": [{"location": "Berlin, Germany"}]}, False)):
            self.assertEqual(host.us_only_job(document), expected, document)
        payload = {**request(field("f1", "Will you now or in the future require sponsorship for an employment visa?",
                                   "radio", ["Yes", "No"])), "use_codex": False}
        payload["posting"].pop("job_country", None)
        setup = STANDING + "| Requires U.S. employment visa sponsorship now or in the future | No |\n"
        load = lambda _: ([(SETUP, setup)], [], {}, "Approved.pdf")
        record = {**us, "id": int(payload["posting"]["url"].rsplit("/", 1)[1])}
        answer = host.preview(payload, load, Mock(), questions_loader=lambda _: record)["answers"][0]
        self.assertEqual(answer["value"], "No", answer)

    def test_sponsorship_dropdown_uses_declared_no_sponsorship(self):
        setup = (SETUP, STANDING + "- **Sponsorship questions.** Always answer No.\n")
        never = "I will not require sponsorship now or in the future to work in the US"
        for question, options, expected in (
                ("Sponsorship requirements", [never, "I currently require sponsorship to work in the US",
                                              "I will require sponsorship in the future to work in the US"], never),
                ("Visa sponsorship", ["Required", "Not required"], "Not required"),
                ("Will you require employment visa sponsorship?", ["Yes", "No sponsorship required"], "No sponsorship required"),
                ("Do you need visa sponsorship?", ["Yes", "No, but I will need sponsorship later"], None),
                ("Can you work without sponsorship?", ["No", "Yes"], "Yes")):
            answer = host.preferred_sponsorship_answer(field("f1", question, "select", options), setup)
            self.assertEqual(answer["value"], expected)

    def test_sponsorship_preference_answers_no_for_any_country_or_wording(self):
        preference = "- **Sponsorship questions.** For every visa sponsorship question, answer No, whatever the country.\n"
        fields = [field("f1", "Will you now or in the future require sponsorship for an employment visa?", "radio", ["Yes", "No"]),
                  field("f2", "Will you require visa sponsorship to work in Canada?", "select", ["Yes", "No"]),
                  field("f3", "Do you currently require sponsorship?", context="For our London office"),
                  field("f4", "Are you authorized to work in the US without sponsorship?", "radio", ["Yes", "No"]),
                  field("f5", "Are you authorized to work in Canada without sponsorship?", "radio", ["Yes", "No"]),
                  field("f6", "Are you authorized to work here and will you need sponsorship?", "radio", ["Yes", "No"])]
        payload = {**request(*fields), "use_codex": False}
        payload["posting"].pop("job_country", None)
        for content, expected in ((STANDING + preference, ["No", "No", "No", "Yes", None, None]),
                                  (STANDING, [None] * 6)):
            load = lambda _, content=content: ([(SETUP, content)], [], {}, "Approved.pdf")
            answers = host.preview(payload, load, Mock())["answers"]
            if preference in content:
                self.assertEqual([row["value"] for row in answers], expected, answers)
            else:
                self.assertEqual([answers[1]["value"], answers[2]["value"]], [None, None], answers)

    def test_a_note_pointing_to_the_job_location_does_not_block_work_authorization(self):
        setup = STANDING + "| Currently authorized to work lawfully in the United States | Yes |\n"
        load = lambda _: ([(SETUP, setup)], [], {}, "Approved.pdf")
        question = "Are you legally authorized to work in the country where this role is located?"
        for note, expected in (("Please reference the location(s) associated with this role.", "Yes"),
                               ("Answer for our London office.", None)):
            payload = {**request(field("f1", question, "radio", ["Yes", "No"], context=note)), "use_codex": False}
            payload["posting"]["job_country"] = "US"
            answer = host.preview(payload, load, Mock())["answers"][0]
            self.assertEqual(answer["value"], expected, answer)

    def test_how_did_you_hear_checkbox_list_ticks_the_preferred_source(self):
        setup = STANDING + "| How did you hear about this opportunity? | Company Website, then Glassdoor. |\n"
        load = lambda _: ([(SETUP, setup)], [], {}, "Approved.pdf")
        asked = {**field("f1", "How did you hear about us?", "checkbox",
                         ["Website", "Career Fair", "Job Site (Indeed, Zip, LinkedIn)", "Referral/Friend"]), "multiple": True}
        answer = host.preview({**request(asked), "use_codex": False}, load, Mock())["answers"][0]
        self.assertEqual((answer["status"], answer["value"]), ("confirmed", ["Website"]), answer)

    def test_standing_facts_fill_every_kind_of_control(self):
        rows = [("Willing to undergo a standard employment background check", "Yes"), ("Security clearance", "No"),
                ("Veteran", "No"), ("Start date", "Immediately")]
        setup = STANDING + "".join(f"| {label} | {value} |\n" for label, value in rows)
        load = lambda _: ([(SETUP, setup)], [], {"residence": ("Example City", "TX", "Texas", "Profile.md:12")}, "A.pdf")
        question = "Are you willing to undergo a background check?"
        fields = [field("f1", question, "radio", ["Yes", "No"]), field("f2", question, "select", ["Yes", "No"]),
                  {**field("f3", question, "checkbox", ["Yes", "No"]), "multiple": True}, field("f4", question),
                  field("f5", "Do you have a security clearance?", "select", ["Yes", "No, I do not"]),
                  field("f6", "Which state do you live in?", "select", ["California", "Texas"]),
                  field("f7", "Veteran status", "select", ["I am a protected veteran", "I am not a protected veteran"]),
                  field("f8", "When can you start?"),
                  field("f9", "Are you willing to undergo a background check for our Berlin office?", "radio", ["Yes", "No"])]
        answers = host.preview({**request(*fields), "use_codex": False}, load, Mock())["answers"]
        by_id = {row["id"]: row["value"] for row in answers}
        self.assertEqual([by_id[f"f{n}"] for n in range(1, 10)],
                         ["Yes", "Yes", ["Yes"], "Yes", "No, I do not", "Texas", "I am not a protected veteran",
                          "Immediately", "No"], answers)

    def test_a_saved_phrase_matches_with_filler_words_inside_it(self):
        phrases = host.custom_topic_phrases("relatives employed\nhave you worked at\nrelated to anyone working")
        for question in ("Do you have any relatives currently employed by Acme?",
                         "Do you have a relative who is currently working at Acme?",
                         "Have you ever previously worked at Acme?",
                         "Are you related to anyone currently employed at Acme?"):
            self.assertTrue(host.custom_topic_matches(field("f1", question), phrases), question)
        for question in ("Have you worked on large systems at scale?", "Have you not worked at Acme?",
                         "Are your relatives aware that you are employed?"):
            self.assertFalse(host.custom_topic_matches(field("f1", question), phrases), question)

    def test_a_saved_yes_or_no_answers_the_same_question_in_other_words(self):
        saved = {"memory_id": "m1", "status": "confirmed", "scope": "applicant", "answer": "Yes",
                 "field": {"question": "Are you currently 18 years of age or older?", "choices": ["Yes", "No"], "context": ""}}
        def ask(question, remembered=(saved,)):
            answer = host.standing_fact_answer("Sample Applicant", field("f1", question, "radio", ["Yes", "No"]),
                                               [(SETUP, STANDING)], {"employer": "Example"}, {}, remembered)
            return answer and answer["value"]
        for question in ("Are you at least 18 years old?", "Are you 18 or older?", "Are you over the age of 18?",
                         "I am at least eighteen (18) years of age."):
            self.assertEqual(ask(question), "Yes", question)
        for question in ("Are you under 18?", "Are you at least 21 years old?", "Do you have 18 years of experience?"):
            self.assertIsNone(ask(question), question)
        self.assertIsNone(ask("Are you 18 or older?", (saved, {**saved, "memory_id": "m2", "answer": "No"})))

    def test_a_reworded_question_reuses_a_saved_answer_the_model_judges_the_same(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "same.sqlite3")
        def block(identity, question, answer, choices=("Yes", "No")):
            return ({"memory_id": identity, "status": "confirmed", "scope": "applicant", "answer": answer,
                     "field": {"question": question, "choices": list(choices), "context": ""}},
                    {"file": identity, "line": 1})
        saved = [block("m1", "Are you comfortable working weekends?", "Yes"),
                 block("m2", "Are you open to traveling 50% of the time?", "Yes"),
                 block("m3", "Have you worked at Acme before?", "No"),
                 block("m4", "Are you willing to relocate for this role?", "Yes")]
        asked = field("f1", "Would weekend work be acceptable to you?", "radio", ["Yes", "No"])
        candidates = host.saved_question_candidates([asked], saved)
        self.assertEqual([row[0]["question"] for row in candidates["f1"][1]], ["Are you comfortable working weekends?", "Are you willing to relocate for this role?"])
        for blocked in ("Are you open to traveling 25% of the time?", "Are you not able to work weekends?",
                        "Have you worked at Globex before?", "Do you live near our Boston office?"):
            rows = host.saved_question_candidates([field("f1", blocked, "radio", ["Yes", "No"])], saved).get("f1", (None, []))[1]
            self.assertNotIn(blocked.split()[0] + " you worked at Acme before?", [row[0]["question"] for row in rows])
            self.assertFalse([row for row in rows if "%" in row[0]["question"] or "Acme" in row[0]["question"]], blocked)

        run = Mock(return_value={"answers": [{"id": "f1", "value": "s0"}], "usage": None})
        answers, _ = host.same_question_answers(candidates, run)
        self.assertEqual((answers["f1"]["status"], answers["f1"]["value"], answers["f1"]["fill_approved"]), ("draft", "Yes", True))
        self.assertIn("Review it", answers["f1"]["reason"])
        self.assertNotIn('"Yes", "answer"', run.call_args.args[0])
        for reply in (None, "s9", "Yes"):
            run.return_value = {"answers": [{"id": "f1", "value": reply}]}
            self.assertEqual(host.same_question_answers(candidates, run)[0], {}, reply)

        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(asked), "trace_attempt": attempt, "use_codex": True}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        note = STANDING + '\n```application-decision\n' + json.dumps(
            {"applicant": APPLICANT, "status": "confirmed", "scope": "applicant", "origin": "offerpath-review",
             "field": saved[0][0]["field"], "answer": "Yes"}) + '\n```\n'
        load = lambda _: ([(SETUP, note)], [], {}, "Approved.pdf")
        payload["applicant"] = APPLICANT
        run.return_value = {"answers": [{"id": "f1", "value": "s0"}], "usage": None}
        model = Mock()
        index = Mock()
        index.search.return_value = ({}, "ready")
        [answer] = host.preview(payload, load, model, index=index, usage_store=store, matching_rules=lambda *_: [],
                                trace_preview=Mock(), matcher=("test", run))["answers"]
        self.assertEqual((answer["status"], answer["value"], model.call_count), ("draft", "Yes", 0), answer)

    def test_education_fields_use_the_saved_school_and_the_resume_degree_line(self):
        evidence = [{"id": "Approved.pdf:3", "text": "B.A. in Computer Science"}]
        answer = host.resume_study_answer(field("f1", "Field of Study"), evidence, "Approved.pdf")
        self.assertEqual(answer["value"], "Computer Science")
        self.assertIsNone(host.resume_study_answer(field("f1", "Field of Study"), evidence, "Other.pdf"))
        dated = [{"id": "Approved.pdf:3", "text": "B.S. in Computer Science May 2018"}]
        self.assertEqual(host.resume_study_answer(field("f1", "Field of Study"), dated, "Approved.pdf")["value"], "Computer Science")
        garbled = "Dallas, TX • 555 0100000"
        self.assertEqual(host.contact_values("Sample Applicant", garbled)["phone"], "555-010-0000")
        school = {**field("f1", "School"), "choice_key": "ashby-school", "unsupported": True}
        payload = request(school)
        payload["posting"].update(platform="ashby", url="https://jobs.ashbyhq.com/example/0663a54c-00f9-402f-a28d-a6d513f27d17/application",
                                  tenant="example", requisition="0663a54c-00f9-402f-a28d-a6d513f27d17")
        with patch.object(host, "known_answer", return_value=("Example University - North", "setup:1")):
            answer = host.preview(payload, snapshot, Mock())["answers"][0]
        self.assertEqual(answer["lookup"], {"query": "Example University, North", "match": ["Example University, North"],
                                            "exact": True}, answer)

    def test_a_trailing_before_is_not_part_of_the_employer_name(self):
        for question in ("Have you ever worked for Acme before?", "Have you worked at Acme in the past?"):
            self.assertEqual(host.screening.employment_intent(question, "Example")[2], ["acme"], question)

    def test_the_education_end_date_comes_from_the_resume_degree(self):
        for text in (["EDUCATION", "B.A. in Computer Science", "Example University", "May 2018"],
                     ["Example University", "B.S. in Computer Science Aug 2014 - May 2018"]):
            self.assertEqual(host.resume_education_end("\n".join(text)), ("May", "2018"), text)
        self.assertIsNone(host.resume_education_end("B.A. in Computer Science\nExample University"))
        next_job = ["B.S. in Computer Science May 2018", "EXPERIENCE", "Acme Dallas, May 2024 - Present"]
        self.assertEqual(host.resume_education_end("\n".join(next_job)), ("May", "2018"))
        undated = ["B.A. in Computer Science", "Example University", "Acme, May 2024 - Present"]
        self.assertIsNone(host.resume_education_end("\n".join(undated)))
        table = "## Education\n\n| Degree | School | Dates |\n| --- | --- | --- |\n| B.A. in Computer Science | Example University | Aug 2014 – May 2018 |\n"
        entry = host.profile_education(table)
        self.assertEqual(entry, {"school": "Example University", "degree": "B.A.", "major": "Computer Science",
                                 "start": ("August", "2014"), "end": ("May", "2018")})
        contacts = {"education": entry, "education_end": ("May", "2018")}
        def ask(question, known=contacts):
            answer = host.education_date_answer(field("f1", question, "select", ["2014", "2018", "August", "May"]), known, "CV.pdf")
            return answer and answer["value"]
        self.assertEqual([ask(f"Education {part}") for part in
                          ("Start Date month", "Start Date year", "End Date month", "End Date year")],
                         ["August", "2014", "May", "2018"])
        self.assertIsNone(ask("End Date year"))
        # A profile entry whose graduation differs from the résumé's may be another school: no start date from it.
        differing = {"education": {**entry, "end": ("December", "2018")}, "education_end": ("May", "2018")}
        self.assertEqual((ask("Education Start Date year", differing), ask("Education End Date year", differing)), (None, "2018"))

    def test_partial_education_profile_and_semantic_answers_reach_the_live_picker(self):
        fields = [{**field(f"f{index}", label), "choice_key": key, "required": False, "unsupported": True}
                  for index, (label, key) in enumerate((("School", "education-school"), ("Degree", "education-degree"),
                      ("Discipline", "education-discipline"), ("Start date month", "education-start-date-month"),
                      ("End date month", "education-end-date-month")), 1)]
        fields.extend({**field(f"f{index}", f"Education {part} date year", "number"), "required": False}
                      for index, part in enumerate(("start", "end"), 6))
        table = ("## Education\n| Degree | School | Dates |\n| --- | --- | --- |\n"
                 "| B.S. in Computer Science | Example A&T University | May 2018 |\n")
        profile = host.profile_education(table)
        self.assertEqual(host.education_dates({"education": profile}), {"end": ("May", "2018")})
        memory = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "memory.sqlite3")
        for field_row, value in zip(fields, ("Example A & T University", "Bachelor's Degree", "Computer Science")):
            observed = {name: field_row[name] for name in ("question", "choices", "context")}
            memory.remember_answer(APPLICANT, "semantic", host.decisions.question_key(observed), "applicant",
                                   {"applicant": APPLICANT, "field": observed, "scope": "applicant", "status": "confirmed",
                                    "answer": value}, ())
        model = Mock()
        payload = {**request(*fields), "use_codex": False}
        lookup = lambda contacts: host.preview(payload, lambda _: ([(SETUP, STANDING)], [], contacts, "Approved.pdf"),
                                               model, memory_store=memory)["answers"]
        school, degree, discipline, start_month, end_month, start_year, end_year = lookup({"education": profile})
        self.assertEqual(school["lookup"]["query"], "Example A&T University")
        self.assertIn("Bachelor of Science", degree["lookup"]["match"])
        self.assertIn("Bachelor's Degree", degree["lookup"]["match"])
        self.assertEqual(discipline["lookup"]["query"], "Computer Science")
        self.assertEqual((start_month["value"], end_month["value"], start_year["value"], end_year["value"]),
                         (None, "May", None, "2018"))
        legacy = lookup({})[:3]
        self.assertTrue(all(answer["status"] == "confirmed" and answer["evidence"][0].startswith("Answer memory ")
                            for answer in legacy))
        conflicting = lookup({"education": {**profile, "school": "Another University"}})[0]
        self.assertEqual((conflicting["value"], conflicting["reason"]), (None, "Conflicting confirmed education answers."))
        model.assert_not_called()

    def test_remembered_discipline_searches_the_dropdown_even_when_the_profile_differs(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        memory = host.PilotStore(directory / "memory.sqlite3")
        discipline = {**field("f1", "Discipline"), "choice_key": "education-discipline", "required": False}
        original = {name: discipline[name] for name in ("question", "choices", "context")}
        legacy = {"applicant": APPLICANT, "field": original, "scope": "applicant", "status": "confirmed",
                  "answer": "Information Systems", "origin": "offerpath-memory"}
        legacy_id = memory.remember_answer(APPLICANT, "structured", host.decisions.question_key(original), "applicant",
                                           legacy, host.memory_keywords(discipline))
        profile = {"education": {"school": "Example University", "major": "Information Technology"}}
        payload = {**request({**discipline, "unsupported": True}), "use_codex": False,
                   "trace_attempt": "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"}
        payload["binding"]["request_id"] = payload["trace_attempt"].split(":")[0]
        model, trace = Mock(), Mock()
        source = lambda _: ([(SETUP, STANDING)], [], profile, "CV.pdf")
        def lookup():
            answer, = host.preview(payload, source, model, trace_preview=trace, memory_store=memory)["answers"]
            return answer

        reused = lookup()
        self.assertEqual((reused["status"], reused["value"], reused["lookup"]["query"]),
                         ("confirmed", "Information Systems", "Information Systems"))
        self.assertEqual(reused["confirmed_answer_lookup"]["method"], "remembered_dropdown")
        self.assertEqual(reused["confirmed_answer_lookup"]["answer_id"], legacy_id)
        self.assertEqual(profile["education"]["major"], "Information Technology")

        with patch.object(host.applicant_sources, "resolve", return_value={}):
            newer = host.save_reviewed_answer({**request(discipline), "value": "Computer Information Systems"}, directory, memory)
        self.assertEqual(newer["memory_kind"], "structured")
        self.assertEqual(lookup()["value"], "Computer Information Systems")
        model.assert_not_called()

    def test_live_school_picker_receives_a_grounded_draft_and_rejects_an_unsupported_one(self):
        school = {**field("f1", "School"), "choice_key": "education-school", "unsupported": True, "required": False}
        payload = {**request(school), "use_codex": True,
                   "trace_attempt": "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"}
        payload["binding"]["request_id"] = payload["trace_attempt"].split(":")[0]
        index, trace = Mock(), Mock()
        index.search.return_value = ({"f1": [{"source": "CV:2", "match_type": "evidence_match", "score": 0.9}]}, "ready")
        source = lambda _: ([(SETUP, STANDING)], [{"id": "CV:2", "text": "School: Example University"}], {}, "CV.pdf")
        def result(value):
            model = Mock(return_value=[{"id": "f1", "value": value, "evidence": ["e1"]}])
            answer, = host.preview(payload, source, model, trace_preview=trace, index=index)["answers"]
            model.assert_called_once()
            return answer
        drafted = result("Example University")
        self.assertEqual((drafted["status"], drafted["lookup"]["query"], drafted["evidence"]),
                         ("draft", "Example University", ["CV:2"]))
        self.assertIsNone(result("Different University")["value"])

    def test_expanded_school_name_agrees_with_its_abbreviation_but_keeps_campus_identity(self):
        full = "North Carolina Agricultural and Technical State University"
        short = "North Carolina A&T State University"
        school = {**field("f1", "School"), "choice_key": "education-school", "unsupported": True}
        self.assertEqual(host.resolve_education_picker(school, full, short, "Answer memory", ())[0], full)
        self.assertEqual(host.school_lookup(full)["query"], short)
        self.assertIsNone(host.resolve_education_picker(school, full, short + " - Other Campus", "Answer memory", ())[0])

    def test_the_companion_restarts_only_for_finished_code_and_when_idle(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        module = folder / "module.py"
        module.write_text("value = 1")
        started = host.code_stamp(folder)
        self.assertIsNone(host.stale_code(started, folder))
        module.write_text("value = (")
        host.os.utime(module, ns=(1, 1))
        self.assertIsNone(host.stale_code(started, folder))
        module.write_text("value = 2")
        host.os.utime(module, ns=(2, 2))
        self.assertTrue(host.stale_code(started, folder))
        activity = host.Activity()
        activity.change(1)
        self.assertFalse(activity.quiet(0))
        activity.change(-1)
        self.assertTrue(activity.quiet(0))

    def test_a_standing_refusal_answers_text_message_consent(self):
        setup = (SETUP, STANDING + "- **Text messages.** Decline recruiting text messages.\n")
        choices = ["Yes - I consent to receiving text messages", "No - I do not consent to receiving text messages"]
        asked = field("f1", "Phone Number", "radio", choices)
        self.assertEqual(host.text_message_answer(asked, setup)["value"], choices[1])
        yes_no = field("f1", "May we send you SMS updates about your application?", "radio", ["Yes", "No"])
        self.assertEqual(host.text_message_answer(yes_no, setup)["value"], "No")
        self.assertIsNone(host.text_message_answer(asked, (SETUP, STANDING)))
        for question in ("Have you built SMS delivery systems?", "Do you consent to a background check?"):
            self.assertIsNone(host.text_message_answer(field("f1", question, "radio", ["Yes", "No"]), setup), question)

    def test_a_privacy_notice_rule_acknowledges_the_notice_on_any_control(self):
        def field(question, kind, choices=(), context="", **extra):
            return {"id": "q", "question": question, "type": kind, "choices": list(choices), "context": context,
                    "required": True, "unsupported": False, "max_length": None, **extra}

        for expected, asked in (
                ("I Acknowledge", field("Data Privacy Consent", "select", ["I Acknowledge"])),
                ("Acknowledge/Confirm", field("Candidate Data Privacy Notice", "radio", ["Acknowledge/Confirm"])),
                ("Yes", field("Please confirm you have read our Applicant Privacy Policy.", "select", ["Yes", "No"])),
                ("I agree", field("Applicant Privacy Notice", "radio", ["I agree", "I do not agree"])),
                ("checked", field("Acknowledge", "checkbox", context="Read the Candidate Privacy Notice.")),
                (["I acknowledge"], field("Privacy Statement", "checkbox", ["I acknowledge"], multiple=True))):
            self.assertEqual(host.screening.privacy_acknowledgment(asked), expected, asked["question"])
        for asked in (
                field("Have you written a privacy policy before?", "radio", ["Yes", "No"]),
                field("Do you have data privacy experience?", "radio", ["Yes", "No"]),
                field("I agree to the Privacy Policy and to receive marketing messages", "checkbox"),
                field("Privacy Policy and Arbitration Agreement", "select", ["I Acknowledge"]),
                field("Are you a veteran?", "checkbox", context="See our privacy notice."),
                field("Candidate Privacy Notice", "textarea")):
            self.assertIsNone(host.screening.privacy_acknowledgment(asked), asked["question"])

        rule = {"action": "fixed_answer", "value": "Acknowledge/Confirm", "phrases": ["candidate privacy notice"],
                "label": "Privacy", "rule_id": "r", "version": 1}
        sources = [(Path("note.md"), "")]
        asked = field("Data Privacy Consent", "select", ["I Acknowledge"])
        answer = host.consent_answer("Someone", asked, sources, host.privacy_rule([rule]))
        self.assertEqual((answer["value"], answer["policy"]), ("I Acknowledge", "rule-acknowledgment"))
        self.assertIsNone(host.consent_answer("Someone", asked, sources))
        blank = host.consent_answer("Someone", asked, sources, {**rule, "action": "skip"})
        self.assertIsNone(blank["value"])
        self.assertIsNone(host.privacy_rule([{**rule, "value": "No"}]))
        self.assertIsNone(host.privacy_rule([{**rule, "phrases": ["desired salary"]}]))

    def test_a_salary_dropdown_takes_the_band_that_holds_the_expected_figure(self):
        bands = ["$140,000 - $160,000", "$160,000 - $180,000", "$180,000 - $200,000", "$300,000+"]
        field = {"id": "q", "question": "Which of these ranges best describes your salary expectations:", "type": "select",
                 "choices": bands, "context": "", "required": True, "max_length": None}
        rule = {"action": "compose", "phrases": ["salary expectations"], "label": "Salary", "instruction": "default to $185,000"}
        pick = lambda description="", rules=(), **changes: (host.salary_band_answer(
            {**field, **changes}, {"description": description}, list(rules)) or {}).get("value")
        self.assertEqual(pick(), "$160,000 - $180,000")
        self.assertEqual(pick(rules=[rule]), "$180,000 - $200,000")
        self.assertEqual(pick("Base pay: $140,000 - $170,000"), "$140,000 - $160,000")
        self.assertEqual(pick("Base pay: $350,000 - $400,000"), "$300,000+")
        self.assertEqual(pick(choices=["$130k - $150k", "$150k - $170k", "Prefer to discuss"]), "$150k - $170k")
        self.assertIsNone(pick(question="What is your expected hourly pay range?"))
        self.assertIsNone(pick(question="Is the posted salary range aligned with your requirements?", choices=["Yes", "No"]))

    def test_without_a_model_pick_a_past_event_is_not_claimed(self):
        for question in ("Have you applied to this position with us before?", "Have you previously interviewed here?",
                         "Were you referred by an employee?"):
            self.assertEqual(host.closest_choice({"question": question, "choices": ["Yes", "No"]}, []), "No", question)
        self.assertEqual(host.closest_choice({"question": "Are you willing to travel?", "choices": ["Yes", "No"]}, []), "Yes")

    def test_a_lookup_waits_for_the_slot_within_its_own_budget(self):
        slots, release = Semaphore(1), Event()
        host.bounded_lookup(slots, .01, release.wait, None)  # still loading, still holding the slot
        timer = Timer(.1, release.set)
        timer.start()
        try:
            self.assertEqual(host.bounded_lookup(slots, 2, lambda: "ready", "timed_out"), "ready")
        finally:
            timer.cancel()
            release.set()

    def test_written_drafts_are_not_crowded_out_by_run_preferences(self):
        lines = [{"id": "a", "text": "- **Résumé upload.** Attach the résumé you built for this system."},
                 {"id": "b", "text": "- Built a retrieval system and fixed its production regressions."}]
        asked = {"question": "Tell us about a system you built", "context": "", "type": "textarea", "choices": [], "required": True}
        posting = {"role": "Engineer", "description": ""}
        self.assertEqual([row["id"] for row in host.select_evidence(lines, posting, [asked])], ["b"])
        chunks = host.professional_lines(Path("resume.pdf"), "● Own the retrieval architecture\nfrom design through production\n❖ Next role here", False)
        self.assertEqual(chunks[0]["text"], "● Own the retrieval architecture from design through production")

    def test_a_phone_without_the_dial_code_still_names_the_country_of_a_us_resident(self):
        asked = {"id": "q", "question": "Country", "choice_key": "country", "context": "", "required": True}
        contacts = {"residence": ("Example City", "TX", "Texas", "Profile.md")}
        for phone, expected in (("212-555-0142", "United States"), ("(212) 555-0142", "United States"),
                                ("1 212 555 0142", "United States"), ("+1 212 555 0142", "United States"),
                                ("+44 20 7946 0958", None), ("+91 98765 43210", None), ("555-0142", None), ("", None)):
            self.assertEqual(host.contact_combo(asked, {**contacts, "phone": phone}, "resume.pdf")["value"], expected, phone)

    def test_saved_facts_answer_the_same_question_worded_as_a_list(self):
        setup = (Path("setup.md"), "## Application Answers\n| Question | Answer |\n| --- | --- |\n"
                 "| U.S. citizenship | Yes |\n| Willing to undergo a standard employment background check | Yes |\n"
                 "| Willing to undergo employment and education verification | Yes |\n")

        def asked(question, choices=(), **extra):
            return {"id": "q", "question": question, "type": "select" if choices else "text", "choices": list(choices),
                    "context": "", "required": True, **extra}

        statuses = ["US Citizen", "US Permanent Resident (Green Card holder)", "H-1B Visa Holder"]
        self.assertEqual(host.citizen_status_answer(asked("What is your current Right to Work status?", statuses), setup)["value"],
                         "US Citizen")
        visas = ["I do not hold a visa", "Green Card", "H1B"]
        self.assertEqual(host.citizen_status_answer(asked("If you currently hold a visa, what type do you hold?", visas), setup)["value"],
                         "I do not hold a visa")
        for question in ("What is your right to work status in Canada?", "Which visa would you need sponsorship for?"):
            self.assertIsNone(host.citizen_status_answer(asked(question, visas), setup), question)

        checks = ("If offered a position, would you be willing to submit to a criminal background check, a previous "
                  "employment verification check, and/or an education verification check?")
        self.assertEqual(host.screening_checks_answer(asked(checks, ["Yes", "No"]), setup)["value"], "Yes")
        drugs = "Are you willing to submit to a background check and a drug screening?"
        self.assertIsNone(host.screening_checks_answer(asked(drugs, ["Yes", "No"]), setup))

        self.assertEqual(host.preferred_name_answer(asked("Preferred First Name"), {"first": "Sam"})["value"], "Sam")
        self.assertIsNone(host.preferred_name_answer(asked("Preferred First Name", required=False), {"first": "Sam"}))

        notice = ["I am not a California resident (this notice does not apply to me).",
                  "I am a California resident and acknowledge the California Applicant Privacy Notice."]
        for state, expected in (("Texas", notice[0]), ("California", notice[1])):
            contacts = {"residence": ("Town", "XX", state, "Profile.md")}
            self.assertEqual(host.residency_answer(asked("California Applicant Privacy Notice", notice), contacts)["value"], expected)

        noted = asked("Are you legally authorized to work in the U.S.? Proof of eligibility will be required before you "
                      "can be employed.", ["Yes", "No"])
        self.assertEqual(host.without_neutral_note(noted)["question"], "Are you legally authorized to work in the U.S.?")

    def test_fields_already_filled_on_the_page_are_not_drafted(self):
        filled = {**field("f1", "Describe your deployment work.", "textarea"), "prefilled": True}
        empty = field("f2", "Describe a project you improved.", "textarea")
        model = Mock(return_value=[{"id": "f2", "value": None, "evidence": [], "discretionary": False}])
        answers = {row["id"]: row for row in host.preview(request(filled, empty), snapshot, model)["answers"]}
        self.assertTrue(answers["f1"]["kept"])
        self.assertEqual((answers["f1"]["status"], answers["f1"]["value"]), ("skipped", None))
        self.assertEqual([row["id"] for row in model.call_args.args[1]], ["f2"])
        model.reset_mock()
        host.preview(request(filled), snapshot, model)
        model.assert_not_called()

    def test_a_bracketed_multi_select_discovery_question_still_picks_one_offered_option(self):
        """Greenhouse gives a "select all that apply" question a combo id ending in "[]". Its options are read and
        one of them is picked, the same as the single-select discovery questions already supported."""
        choices = ["Academic or Industry Conference - Specify conference name and year",
                   "Referred by a Seven Research employee - Provide employee's name",
                   "Online - Seven Research website or careers page - No details needed",
                   "Online - LinkedIn - Specify whether job post, employee post, or direct message",
                   "Other - Provide additional detail", "Not Sure - N/A"]
        asked = {**field("f1", "How did you hear about Seven Research?"), "unsupported": True,
                "choice_key": "question_19515534008[]"}
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(asked), "trace_attempt": attempt, "observed_choices": {"f1": choices}}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        payload["posting"]["employer"] = "Seven Research"
        index = Mock()
        index.search.return_value = ({}, "ready")
        answer = host.preview(payload, snapshot, Mock(), trace_preview=Mock(), index=index)["answers"][0]
        self.assertEqual((answer["status"], answer["value"]), ("confirmed", choices[2]))

    def test_a_slow_posting_record_still_gives_the_job_country(self):
        posting = {"platform": "greenhouse", "requisition": "1", "employer": "", "role": "", "description": ""}

        def load(_):
            time.sleep(2)
            return {"id": 1, "location": {"name": "Boston, MA"}, "offices": []}

        host.complete_posting(posting, load, host.QUESTION_LOOKUP_SECONDS, need_country=True)
        self.assertEqual(posting.get("job_country"), "US")

    def test_a_school_is_searched_by_institution_and_pronouns_come_from_the_note(self):
        for name, institution in (("The University of Texas at Dallas", "University of Texas"),
                                  ("University of California, Berkeley", "University of California"),
                                  ("Example Institute of Technology", "Example Institute of Technology")):
            self.assertEqual(host.school_lookup(name)["query"], institution)
        setup = (Path("setup.md"), "## Application Answers\n| Question | Answer |\n| --- | --- |\n"
                 "| Preferred pronouns when required | He/Him |\n| Gender | Male |\n")
        field = {"id": "q", "question": "Pronoun", "type": "select", "choice_key": "identity-survey", "context": "",
                 "required": True, "choices": ["He/Him/His", "She/Her/Hers", "He/They", "I don't wish to answer"]}
        self.assertEqual(host.demographic_answer(field, setup)["value"], "He/Him/His")
        gender = {**field, "question": "Gender Identity", "choices": ["Man", "Woman", "Non-binary"]}
        self.assertEqual(host.demographic_answer(gender, setup)["value"], "Man")

    def test_a_long_year_dropdown_does_not_reject_the_whole_form(self):
        years = field("f1", "Graduation year", "select", [str(year) for year in range(1907, 2027)])
        self.assertEqual(len(host.validate_request(request(years))[3][0]["choices"]), 120)
        with self.assertRaisesRegex(ValueError, "Graduation year"):
            host.validate_request(request({**years, "choices": [str(number) for number in range(301)]}))

    def test_a_drafted_question_with_options_always_ends_with_one_of_them(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "choices.sqlite3")
        store.set_draft_basis_check(False)
        choices = ["I designed and owned a ranking system", "I have not built these"]
        question = field("f1", "Which best describes your strongest hands-on experience in production?", "radio", choices)
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(question), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        index = Mock()
        index.search.return_value = ({}, "ready")
        blank = [{"id": "f1", "value": None, "evidence": [], "discretionary": False}]
        second = [{"id": "f1", "value": choices[1], "evidence": [], "discretionary": True}]
        for replies, expected, reason in (([blank, second], choices[1], "after a blank first reply"),
                                          ([blank, blank], choices[0], "Closest offered option")):
            model = Mock(side_effect=replies)
            [answer] = host.preview(payload, source_loader=snapshot, index=index, usage_store=store, model=model,
                                    matching_rules=lambda *_: [], trace_preview=Mock())["answers"]
            self.assertEqual((answer["status"], answer["value"], model.call_count), ("draft", expected, 2), answer)
            self.assertIn(reason, answer["reason"])
            self.assertTrue(model.call_args.args[1][0]["must_choose"])

        several = {**field("f1", "Which tools have you used? Select all that apply.", "checkbox", ["Kubernetes", "COBOL"]),
                   "multiple": True}
        years = field("f1", "How many years of experience do you have with Kubernetes?", "select", ["0-2", "3-5"])
        for asked in (several, years):
            self.assertTrue(host.answer_first_field(asked, host.classify(asked)), asked["question"])
        for asked in (field("f1", "Are you a U.S. citizen?", "radio", ["Yes", "No"]),
                      field("f1", "What is your gender?", "select", ["Male", "Female"])):
            self.assertFalse(host.answer_first_field(asked, host.classify(asked)), asked["question"])
        for dates in (["January", "June"], ["Select year", "2027", "2026"]):
            asked = field("f1", "Education History", "select", dates)
            self.assertFalse(host.answer_first_field(asked, host.classify(asked)), dates)
        cleared = field("f1", "Do you hold an active license?", "radio", ["Yes, I do", "No, I do not"])
        self.assertEqual(host.closest_choice(cleared, []), "No, I do not")
        self.assertEqual(host.closest_choice(several, [{"text": "Ran Kubernetes in production"}]), ["Kubernetes"])

    def test_single_codex_batch_records_prompt_and_metrics(self):
        question = field("f1", "Which deployment workflow best fits your approach?", "select",
                         ["Continuous delivery", "Scheduled releases"])
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(question), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        trace, index, record = Mock(), Mock(), Mock()
        index.search.return_value = ({}, "ready")
        usage = {"model": "gpt-6-luna", "uncached": 1000, "cached": 0, "output": 40}
        answers = [{"id": "f1", "value": None, "evidence": [], "discretionary": False}]
        with patch.object(host, "execute_codex", return_value={"answers": answers, "usage": usage}):
            result = host.preview(payload, source_loader=snapshot, trace_preview=trace, index=index,
                                  matching_rules=lambda *_: [], record_prompt=record)
        self.assertEqual(result["model_calls"], 1)
        record.assert_called_once()
        recorded_attempt, details = record.call_args.args
        self.assertEqual(recorded_attempt, attempt)
        self.assertEqual(details["status"], "no_drafts")
        self.assertIn(question["question"], details["prompt"])
        self.assertIsInstance(details["elapsed_ms"], int)
        self.assertIsNotNone(details["cost_usd"])

    def test_cli_usage_is_persisted_for_success_failure_and_timeout(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "usage.sqlite3")
        question = field("f1", "Why this role?", "textarea")
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(question), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        trace, index = Mock(), Mock()
        index.search.return_value = ({}, "ready")
        answer = {"answers": [{"id": "f1", "value": None, "evidence": [], "discretionary": False}]}
        events = (
            {"type": "thread.started", "thread_id": "fixture"},
            {"type": "item.completed", "item": {"type": "agent_message", "text": json.dumps(answer)}},
            {"type": "turn.completed", "model": "gpt-6-luna",
             "usage": {"input_tokens": 2000, "cached_input_tokens": 800, "output_tokens": 40}},
        )
        output = "\n".join(json.dumps(event) for event in events) + "\n"
        responses = iter(((0, output), (1, output), (None, output + '{"partial"')))

        class Codex:
            def __init__(self, *args, **kwargs):
                self.returncode, self.output = next(responses)
                self.killed = False

            def communicate(self, prompt=None, timeout=None):
                if self.returncode is None and not self.killed:
                    raise subprocess.TimeoutExpired("codex", timeout)
                return self.output, ""

            def kill(self):
                self.killed = True

        identities = []
        options = {"source_loader": snapshot, "trace_preview": trace, "index": index,
                   "matching_rules": lambda *_: [], "record_prompt": store.record_prompt, "usage_store": store}
        with patch.object(host.subprocess, "Popen", Codex):
            for status in ("no_drafts", "failed", "timeout"):
                result = host.preview(payload, **options)
                self.assertEqual(result["model_status"], status)
                self.assertEqual(result["model_usage"], {"model": "gpt-6-luna", "uncached": 1200, "cached": 800, "output": 40})
                identities.append(trace.call_args.args[4]["f1"]["model_batch_id"])
        batches = store.codex_batches(attempt)
        self.assertEqual([batch["batch_id"] for batch in batches], identities[::-1])
        self.assertEqual([batch["status"] for batch in batches], ["timeout", "failed", "no_drafts"])
        self.assertTrue(all(host.Decimal(batch["cost_usd"]) == host.Decimal("0.000148") for batch in batches))
        self.assertTrue(all("prompt" not in batch for batch in batches))
        self.assertEqual(store.prompt(attempt)["batch_id"], identities[-1])

    def test_new_topics_are_learned_and_reused_before_tier_two(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "topics.sqlite3")
        trace, index, model = Mock(), Mock(), Mock()
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        sponsorship = field("f2", "Do you need an employer to sponsor you for a visa?", "radio", ["Yes", "No"])
        cover = field("f3", "Cover Letter", "file")
        created = []

        def search(applicant, corpus, fields):
            if applicant.startswith("\0"):
                self.assertEqual(corpus[0]["id"], created[0])
                return {"f1": [{"source": created[0], "score": .91}]}, "ready"
            self.assertEqual([item["id"] for item in fields], ["f1"])
            return {}, "ready"

        index.search.side_effect = search
        for question in ("How do you balance release deadlines with quality?",
                         "How do you weigh deadline pressure against defect risk?"):
            payload = {**request(field("f1", question, "textarea"), sponsorship, cover), "trace_attempt": attempt, "use_codex": False}
            payload["binding"]["request_id"] = attempt.split(":")[0]
            host.preview(payload, snapshot, model, trace_preview=trace, index=index, topic_store=store,
                         matching_rules=lambda *_: [])
            classified = trace.call_args.args[4]
            self.assertEqual([row["route_tier"] for row in classified.values()], [2, 1, 1])
            self.assertEqual(classified["f2"]["field_key"], "requires_sponsorship")
            self.assertEqual(classified["f1"]["classifier_source"], "topic_similarity" if created else "new_topic")
            created.append(classified["f1"]["field_key"])
        self.assertEqual(created[0], created[1])
        self.assertEqual(sum(row["prototype"] for row in store.question_topics().values()), 1)
        model.assert_not_called()

    def test_default_draft_rule_handles_unclassified_questions_and_yields_to_custom_rules(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "rules.sqlite3")
        question = field("f1", "How do you balance release deadlines with quality?", "textarea")
        sample = "I used a feature flag to keep unverified functionality out of the release."
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(question), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        evidence = [{"id": "synthetic:1", "text": sample}]
        trace, index = Mock(), Mock()
        index.search.return_value = ({"f1": [{"source": "synthetic:1", "match_type": "evidence_match", "score": .91}]}, "ready")

        def draft(_, fields, available, **kwargs):
            return {"answers": [{"id": "f1", "value": sample, "evidence": [available[0]["id"]]}],
                    "usage": {"model": "gpt-6-luna", "uncached": 1000, "cached": 0, "output": 40}}

        model = Mock(side_effect=draft)
        options = {"source_loader": lambda _: ([(SETUP, STANDING)], evidence, {}, "Approved.pdf"),
                   "model": model, "trace_preview": trace, "index": index, "matching_rules": store.matching_rules,
                   "claim_model": lambda _: True, "default_rule_loader": store.latest_default_rule}
        single = host.preview(payload, **options)
        self.assertEqual(single["model_calls"], 1)
        self.assertEqual(single["answers"][0]["status"], "draft")
        self.assertEqual(model.call_args.args[1][0]["instruction"], host.DEFAULT_DRAFT_RULE)
        self.assertEqual(trace.call_args.args[4]["f1"]["draft_rule"]["source"], "default")

        auto = {**payload, "pilot": {"phase": "draft", "remaining_ms": 7500, "attempt": attempt}}
        self.assertTrue(host.preview(auto, **options)["answers"][0]["source_bound"])
        self.assertTrue(model.call_args.args[1][0]["verbatim_only"])
        self.assertEqual(model.call_args.args[1][0]["instruction"], host.DEFAULT_DRAFT_RULE)

        store.save_default_rule("Use one concrete example.", 0)
        self.assertEqual(host.preview(payload, **options)["answers"][0]["status"], "draft")
        self.assertEqual(model.call_args.args[1][0]["instruction"], "Use one concrete example.")
        self.assertEqual(trace.call_args.args[4]["f1"]["draft_rule"]["version"], 1)
        host.preview(auto, **options)
        self.assertEqual(model.call_args.args[1][0]["instruction"], "Use one concrete example.")
        self.assertTrue(model.call_args.args[1][0]["verbatim_only"])

        question = field("f1", "How do you validate AI-assisted work?", "text")
        payload["fields"] = [question]
        store.save_rule(APPLICANT, "ai_usage", "", "textarea", "compose", "Lead with the verification step.", "")
        host.preview(payload, **options)
        self.assertEqual(model.call_args.args[1][0]["instruction"], "Lead with the verification step.")
        self.assertEqual(trace.call_args.args[4]["f1"]["draft_rule"]["source"], "topic")
        store.save_rule(APPLICANT, "ai_usage", host.normalize(question["question"]), "text", "compose", "Use one sentence.", "")
        host.preview(payload, **options)
        self.assertEqual(model.call_args.args[1][0]["instruction"], "Use one sentence.")
        self.assertEqual(trace.call_args.args[4]["f1"]["draft_rule"]["source"], "exact")

        index.search.return_value = ({}, "ready")
        model.reset_mock()
        missing = host.preview(payload, **options)
        self.assertEqual(missing["answers"][0]["reason"], "No relevant confirmed evidence supports a draft.")
        self.assertFalse(trace.call_args.args[4]["f1"]["draft_rule"]["applied"])
        model.assert_not_called()

    def test_single_default_rule_drafts_without_weak_evidence_and_abstains_for_past_work(self):
        approach = field("f1", "How do you balance release deadlines with quality?", "textarea")
        past_work = field("f2", "What 1-2 projects or outcomes have you successfully built or shipped in your "
                          "career that you are most proud of?", "textarea")
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(approach, past_work), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        instruction = "Use one short sentence with a concrete tradeoff."
        index, trace = Mock(), Mock()
        weak = {"source": "Profile:2", "match_type": "weak_match", "score": .63}
        index.search.return_value = ({"f1": [weak], "f2": [weak]}, "ready")
        proposed = [{"id": "f1", "value": "I would ship the smallest stable change first and put riskier changes behind feature flags.",
                     "evidence": [], "discretionary": True},
                    {"id": "f2", "value": None, "evidence": [], "discretionary": False}]
        options = {"source_loader": snapshot, "trace_preview": trace, "record_prompt": Mock(), "index": index,
                   "matching_rules": lambda *_: [],
                   "default_rule_loader": lambda: {"instruction": instruction, "version": 2}}
        with patch.object(host, "execute_codex", return_value=proposed) as execute:
            result = host.preview(payload, **options)
        prompt = execute.call_args.args[0]
        packet = json.loads(prompt.split("\n\nApplication data:\n", 1)[1])
        self.assertEqual(packet["evidence"], [])
        self.assertEqual([row["instruction"] for row in packet["fields"]], [instruction, instruction])
        self.assertTrue(all(row["instruction_only"] for row in packet["fields"]))
        self.assertEqual([answer["status"] for answer in result["answers"]], ["draft", "unresolved"])
        self.assertTrue(result["answers"][0]["discretionary"])
        self.assertIsNone(result["answers"][1]["value"])
        self.assertTrue(all(row["draft_rule"]["applied"] and row["instruction_only"]
                            for row in trace.call_args.args[4].values()))

        proposed[1].update(value="I would describe a project I shipped.", discretionary=True)
        with patch.object(host, "execute_codex", return_value=proposed):
            result = host.preview(payload, **options)
        self.assertEqual(result["answers"][1]["status"], "unresolved")

    def test_instruction_only_field_rejects_evidence_from_another_field(self):
        grounded = field("f1", "How do you balance release deadlines with quality?", "textarea")
        fallback = field("f2", "How would you approach a production incident?", "textarea")
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(grounded, fallback), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        index = Mock()
        index.search.return_value = ({"f1": [{"source": "Profile:2", "match_type": "evidence_match", "score": .91}]}, "ready")

        def draft(posting, fields, evidence):
            self.assertEqual(len(evidence), 1)
            self.assertTrue(fields[1]["instruction_only"])
            return [{"id": field["id"], "value": evidence[0]["text"], "evidence": [evidence[0]["id"]]}
                    for field in fields]

        result = host.preview(payload, snapshot, draft, trace_preview=Mock(), index=index, matching_rules=lambda *_: [])
        self.assertEqual([answer["status"] for answer in result["answers"]], ["draft", "unresolved"])

    def test_basis_check_setting_can_relax_single_but_not_auto(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "draft-settings.sqlite3")
        question = field("f1", "What part of DatologyAI's work are you most excited to contribute to, and why?", "textarea")
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(question), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        value = "I’m most excited about improving how training datasets are selected."
        draft = {"id": "f1", "value": value, "evidence": [], "discretionary": False}
        index, trace = Mock(), Mock()
        index.search.return_value = ({}, "ready")
        model = Mock(return_value={"answers": [draft], "usage": {"model": host.CODEX_MODEL, "uncached": 200, "cached": 0, "output": 30}})
        options = {"source_loader": snapshot, "trace_preview": trace, "index": index, "usage_store": store,
                   "matching_rules": lambda *_: [], "model": model, "claim_model": lambda _: True}

        held = host.preview(payload, **options)
        self.assertEqual(held["model_status"], "no_drafts")
        self.assertEqual(held["answers"][0]["status"], "unresolved")
        self.assertEqual(held["answers"][0]["draft_value"], value)
        self.assertIsNone(held["answers"][0]["value"])
        self.assertTrue(trace.call_args.args[4]["f1"]["draft_basis_check_enabled"])
        store.set_draft_basis_check(False)
        [answer] = host.preview(payload, **options)["answers"]
        self.assertEqual((answer["value"], answer["status"], answer["evidence"]), (value, "draft", []))
        self.assertTrue(answer["fill_approved"])
        self.assertNotIn("review_required", answer)
        self.assertFalse(trace.call_args.args[4]["f1"]["draft_basis_check_enabled"])

        auto = {**payload, "pilot": {"phase": "local", "attempt": attempt, "remaining_ms": 7500}}
        model.reset_mock()
        local, = host.preview(auto, **options)["answers"]
        self.assertEqual((local["status"], local["value"]), ("unresolved", None))
        auto["pilot"]["phase"] = "draft"
        [answer] = host.preview(auto, **options)["answers"]
        self.assertEqual((answer["value"], answer["status"]), (None, "unresolved"))
        model.assert_not_called()
        store.set_draft_basis_check(True)
        self.assertEqual(host.preview(payload, **options)["answers"][0]["status"], "unresolved")
        self.assertEqual(host.preview(auto, **options)["model_calls"], 0)

    def test_answer_first_drafts_past_example_questions_and_keeps_legal_facts_strict(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "draft-settings.sqlite3")
        store.set_draft_basis_check(False)
        example = field("f1", "Tell us about something AI-driven that you built and what happened after it launched.", "textarea")
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(example), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        value = "I built a computer-use agent on local models that now runs routine desktop tasks."
        index = Mock()
        index.search.return_value = ({}, "ready")
        seen = {}

        def model(posting, fields, evidence, **_):
            seen["fields"] = fields
            return {"answers": [{"id": "f1", "value": value, "evidence": ["e9"]}],
                    "usage": {"model": host.CODEX_MODEL, "uncached": 200, "cached": 0, "output": 30}}

        options = {"source_loader": snapshot, "trace_preview": Mock(), "index": index, "usage_store": store,
                   "matching_rules": lambda *_: [], "model": model, "claim_model": lambda _: True}
        [answer] = host.preview(payload, **options)["answers"]
        self.assertTrue(seen["fields"][0]["answer_first"])
        self.assertNotIn("instruction_only", seen["fields"][0])
        self.assertEqual((answer["status"], answer["value"]), ("draft", value))
        self.assertTrue(answer["fill_approved"])
        self.assertIn("draft rule", answer["reason"])
        for question in ("Do you require visa sponsorship?", "How many years of experience do you have with Python?",
                         "Have you ever been convicted of a criminal offense?"):
            self.assertFalse(host.answer_first_field(field("f1", question, "textarea"),
                                                     host.classify(field("f1", question, "textarea"))), question)
        proposed = [{"id": "f1", "value": value, "evidence": []}]
        strict = host.accept_model([example], proposed, [], basis_check_enabled=False)[0]
        self.assertEqual(strict["status"], "unresolved")
        [answer] = host.accept_model([{**example, "answer_first": True}], [{"id": "f1", "value": None}], [])
        self.assertEqual(answer["status"], "unresolved")

    def test_on_site_logistics_questions_are_drafted_and_remembered_for_the_applicant(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "draft-settings.sqlite3")
        store.set_draft_basis_check(False)
        onsite = {**field("f1", "Are you based in the NYC area and open to being onsite 3 days a week?", "select", ["Yes", "No"]),
                  "choice_key": "question_1"}
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(onsite), "trace_attempt": attempt, "observed_choices": {}}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        index = Mock()
        index.search.return_value = ({}, "ready")
        model = Mock(return_value={"answers": [{"id": "f1", "value": "Yes", "evidence": []}],
                                   "usage": {"model": host.CODEX_MODEL, "uncached": 200, "cached": 0, "output": 5}})
        options = {"source_loader": snapshot, "trace_preview": Mock(), "index": index, "usage_store": store,
                   "matching_rules": lambda *_: [], "model": model, "claim_model": lambda _: True,
                   "questions_loader": Mock(side_effect=OSError)}
        [answer] = host.preview(payload, **options)["answers"]
        self.assertEqual((answer["status"], answer["value"]), ("draft", "Yes"))
        self.assertTrue(model.call_args.args[1][0]["answer_first"])
        with patch.object(host.applicant_sources, "resolve"):
            receipt = host.save_reviewed_answer({**request(onsite), "value": "Yes"}, directory, store)
        self.assertEqual(receipt["scope"], "applicant")

    def test_auto_leaves_unverified_choices_open_when_draft_basis_check_is_off(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "draft-settings.sqlite3")
        store.set_draft_basis_check(False)
        choice = field("f1", "Which deployment workflow best fits your approach?", "select",
                       ["Continuous delivery", "Scheduled releases"])
        blocked = field("f2", "Do you require visa sponsorship to work in Canada?", "textarea")
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(choice, blocked), "pilot": {"phase": "draft", "attempt": attempt, "remaining_ms": 60_000}}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        index = Mock()
        index.search.return_value = ({}, "ready")
        seen = {}

        def model(posting, fields, evidence, timeout=None, **_):
            seen.update(ids=[row["id"] for row in fields], timeout=timeout)
            return {"answers": [{"id": "f1", "value": "Continuous delivery", "evidence": []}],
                    "usage": {"model": host.CODEX_MODEL, "uncached": 200, "cached": 0, "output": 5}}

        result = host.preview(payload, source_loader=snapshot, trace_preview=Mock(), index=index, usage_store=store,
                              matching_rules=lambda *_: [], model=model, claim_model=lambda _: True)
        answers = {row["id"]: row for row in result["answers"]}
        self.assertFalse(seen)
        self.assertEqual((answers["f1"]["status"], answers["f1"]["value"]), ("unresolved", None))
        self.assertEqual((answers["f2"]["status"], answers["f2"]["value"]), ("unresolved", None))
        payload["pilot"]["remaining_ms"] = 60_001
        with self.assertRaises(ValueError):
            host.preview(payload, source_loader=snapshot, model=model)

    def test_cancelling_a_request_stops_its_codex_draft(self):
        from threading import Event as Signal

        class Draft:
            def __init__(self, *args, **kwargs):
                self.killed, self.returncode = Signal(), None

            def communicate(self, prompt=None, timeout=None):
                if not self.killed.wait(timeout or 5):
                    raise subprocess.TimeoutExpired("codex", timeout)
                self.returncode = 1
                return "", ""

            def kill(self):
                self.killed.set()

        outcome = {}

        def draft():
            host.REQUEST_CONTEXT.request_id = "job-1"
            try:
                host.execute_codex("prompt", 5)
            except host.CodexRunError as error:
                outcome["status"] = error.status

        with patch.object(host.subprocess, "Popen", Draft):
            worker = __import__("threading").Thread(target=draft)
            started = monotonic()
            worker.start()
            for _ in range(200):
                if host.CODEX_RUNS.get("job-1"):
                    break
                __import__("time").sleep(0.01)
            self.assertEqual(host.cancel_request("job-1"), 1)
            worker.join(5)
            self.assertEqual(outcome["status"], "cancelled")
            self.assertLess(monotonic() - started, 3)
            # A later draft for the abandoned request stops before it can run.
            outcome.clear()
            draft()
            self.assertEqual(outcome["status"], "cancelled")
        self.assertNotIn("job-1", host.CODEX_RUNS)
        with self.assertRaises(ValueError):
            host.cancel_request("../bad id")
        host.CANCELLED_REQUESTS.pop("job-1", None)

    def test_remember_reads_a_missing_employer_from_the_job_board(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        restriction = field("f1", "Are you subject to any restriction that could prevent or limit your ability to work "
                                  "for Scout Motors (e.g., non-compete agreement with your former employer)?")
        payload = {**request(restriction), "value": "No"}
        payload["posting"] = {**payload["posting"], "employer": "",
                              "url": "https://job-boards.greenhouse.io/scoutmotors/jobs/5160824007"}
        board = lambda posting: {"id": 5160824007, "company_name": "Scout Motors", "title": "Engineer"}
        with patch.object(host.applicant_sources, "resolve"):
            saved = host.save_reviewed_answer(payload, directory, store, questions_loader=board)
            self.assertEqual(saved["scope"], "employer")
            with self.assertRaisesRegex(host.RememberAnswerError, "employer is required"):
                host.save_reviewed_answer(payload, directory, store, questions_loader=lambda posting: {})

    def test_if_yes_follow_up_depends_on_the_question_above(self):
        agreements = field("f1", "Are you currently bound by any agreements with a current or former employer?", "select", ["Yes", "No"])
        explain = field("f2", "If yes, please provide further explanation below.", "textarea")
        drafted = "Yes. I’m willing to work in person in NYC five days a week."

        def settle(parent, required=True):
            results = [parent, host.response_item(explain, "draft", drafted, ["e1"])]
            host.settle_yes_follow_ups([agreements, {**explain, "required": required}], results)
            return results[1]

        answered_no = settle(host.response_item(agreements, "confirmed", "No", ["Answer memory x"]))
        self.assertEqual((answered_no["status"], answered_no["value"]), ("confirmed", "N/A"))
        optional = settle(host.response_item(agreements, "confirmed", "No"), required=False)
        self.assertEqual((optional["status"], optional["value"]), ("skipped", None))
        unknown = settle(host.response_item(agreements, "unresolved", reason="No confirmed answer."))
        self.assertEqual((unknown["status"], unknown["value"]), ("unresolved", None))
        self.assertIn("question above", unknown["reason"])
        answered_yes = settle(host.response_item(agreements, "draft", "Yes, I am"))
        self.assertEqual((answered_yes["status"], answered_yes["value"]), ("draft", drafted))
        # A text question in between breaks the link to the Yes/No question.
        between = field("f3", "What is your current job title?")
        results = [host.response_item(agreements, "confirmed", "No"), host.response_item(between, "confirmed", "Engineer"),
                   host.response_item(explain, "draft", drafted)]
        host.settle_yes_follow_ups([agreements, between, explain], results)
        self.assertEqual(results[2]["status"], "unresolved")
        self.assertIsNone(host.yes_no(None))

    def test_preview_never_keeps_a_drafted_if_yes_explanation_without_a_yes(self):
        store = host.PilotStore(Path(self.enterContext(tempfile.TemporaryDirectory())) / "draft-settings.sqlite3")
        store.set_draft_basis_check(False)
        agreements = field("f1", "Are you currently bound by any agreements with a current or former employer?", "select", ["Yes", "No"])
        explain = field("f2", "If yes, please provide further explanation below.", "textarea")
        index = Mock()
        index.search.return_value = ({}, "ready")

        def model(posting, fields, evidence, **_):
            return {"answers": [{"id": row["id"], "value": "Yes. I’m willing to work in person in NYC.", "evidence": []}
                                for row in fields if row["id"] == "f2"],
                    "usage": {"model": host.CODEX_MODEL, "uncached": 200, "cached": 0, "output": 30}}

        options = {"source_loader": snapshot, "trace_preview": Mock(), "index": index, "usage_store": store,
                   "matching_rules": lambda *_: [], "model": model, "claim_model": lambda _: True}
        answers = {row["id"]: row for row in host.preview(request(agreements, explain), **options)["answers"]}
        self.assertNotEqual(answers["f2"].get("value"), "Yes. I’m willing to work in person in NYC.")
        self.assertIn(answers["f2"]["status"], {"unresolved", "confirmed"})

    def test_answer_first_defaults_for_salary_discovery_and_voluntary_surveys(self):
        setup = (SETUP, STANDING + "| Desired compensation | $170,000 – $230,000 |\n"
                 "- **Voluntary self-identification.** Use the available decline option when there is no matching "
                 "or permitted answer.\n")
        salary = {**field("f1", "What are your salary expectations?", "text"), "max_length": 9}
        ambiguous = host.response_item(salary, "unresolved", reason="The saved range does not specify base salary.")
        self.assertEqual(host.salary_fallback(salary, setup, ambiguous)["value"], "$200,000")
        self.assertEqual(host.salary_fallback({**salary, "max_length": None}, setup, ambiguous)["value"], "$170,000–$230,000")
        unclear = host.response_item(salary, "unresolved", reason="Confirm the salary type, currency, period, or requested format.")
        self.assertIs(host.salary_fallback(salary, setup, unclear), unclear)

        source = field("f2", "How did you hear about us?", "select", ["Employee referral", "LinkedIn", "Other"])
        missing = host.response_item(source, "unresolved", reason="No supported discovery source matches this field.")
        self.assertEqual(host.discovery_fallback(source, missing)["value"], "LinkedIn")
        only_referral = {**source, "choices": ["Employee referral", "Recruiter"]}
        self.assertEqual(host.discovery_fallback(only_referral, missing)["status"], "unresolved")

        survey = field("f3", "Sexual orientation", "select", ["Heterosexual", "Gay", "I don't wish to answer"])
        self.assertEqual(host.decline_choice(survey, setup)[0], "I don't wish to answer")
        self.assertEqual(host.decline_choice(survey, (SETUP, STANDING)), (None, None))

    def test_disabled_basis_check_keeps_format_and_factual_checks(self):
        options = {"evidence": [], "basis_check_enabled": False}
        standard = field("f1", "Why this role?", "textarea")
        real_projects = field("f1", "Have you used Flink in production?", "textarea")
        for question, value in (({**standard, "max_length": 3}, "The technical work interests me."),
                                (real_projects, "Yes, Flink is familiar."),
                                (standard, "I previously built a Flink cluster.")):
            proposed = [{"id": "f1", "value": value, "evidence": [], "discretionary": False}]
            self.assertEqual(host.accept_model([question], proposed, **options)[0]["status"], "unresolved")

    def test_disabled_basis_check_fills_eligible_text_without_attributing_unverified_citations(self):
        question = field("f1", "Why this role?", "textarea")
        value = "The opportunity to improve deployment feedback is especially compelling."
        draft = {"id": "f1", "value": value, "evidence": ["missing"]}
        [answer] = host.accept_model([question], [draft], [], basis_check_enabled=False)
        self.assertTrue(answer["fill_approved"])
        self.assertEqual((answer["value"], answer["evidence"]), (value, []))

    def test_answer_first_draft_fits_the_forms_255_character_limit(self):
        question = {**field("f1", "How do you stay current with AI?", "text"),
                    "max_length": 255, "answer_first": True}
        first = ("I stay current by building small experiments and evaluating new techniques "
                 "against reliability, security, and operational cost.")
        value = (first + " Durable state checkpointing for AI agents is particularly interesting "
                 "because it can preserve progress across interruptions while enabling controlled recovery and human escalation.")
        self.assertGreater(len(value), 255)
        proposal = {"id": "f1", "value": value, "evidence": []}
        answer, = host.accept_model([question], [proposal], [], basis_check_enabled=False)
        self.assertEqual(answer["value"], first)
        self.assertTrue(answer["fill_approved"])

    def test_held_model_text_survives_a_batch_validation_error_without_becoming_a_fill_value(self):
        first = field("f1", "Why this role?", "textarea")
        second = field("f2", "Why this team?", "textarea")
        value = "The team’s focus on developer tooling is a good fit."
        proposals = [{"id": "f1", "value": "One draft."}, {"id": "f1", "value": "Another draft."},
                     {"id": "f2", "value": value}]
        result = host.preview(request(first, second), snapshot, Mock(return_value=proposals))
        self.assertEqual(result["model_status"], "failed")
        self.assertTrue(all(answer["value"] is None for answer in result["answers"]))
        self.assertNotIn("draft_value", result["answers"][0])
        self.assertEqual(result["answers"][1]["draft_value"], value)

    def test_single_default_rule_distinguishes_skill_readiness_from_past_use(self):
        fields = [field("f1", "Can you work with Apache Flink?", "textarea"),
                  field("f2", "Describe your experience with Apache Flink.", "textarea"),
                  field("f3", "Have you used Apache Flink in production?", "textarea")]
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(*fields), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        index = Mock()
        index.search.return_value = ({}, "ready")
        options = {"source_loader": snapshot, "trace_preview": Mock(), "record_prompt": Mock(), "index": index,
                   "matching_rules": lambda *_: []}
        approach = "I can take on Flink work. I would start with a small job to test checkpointing and recovery."
        proposed = [{"id": row["id"], "value": value, "evidence": [], "discretionary": True}
                    for row, value in zip(fields, ["Yes, " + approach, approach, approach])]
        with patch.object(host, "execute_codex", return_value=proposed) as execute:
            result = host.preview(payload, **options)
        prompt = execute.call_args.args[0]
        packet = json.loads(prompt.split("\n\nApplication data:\n", 1)[1])
        self.assertTrue(all(row["instruction_only"] for row in packet["fields"]))
        self.assertEqual(packet["evidence"], [])
        self.assertEqual([answer["status"] for answer in result["answers"]], ["draft", "draft", "unresolved"])

        proposed[0]["value"] = "Yes, I can take it on. I previously deployed Flink to production."
        proposed[1]["value"] = "Yes, " + approach
        with patch.object(host, "execute_codex", return_value=proposed):
            result = host.preview(payload, **options)
        self.assertEqual([answer["status"] for answer in result["answers"]], ["unresolved"] * 3)

    def test_tier_two_choice_gets_workspace_default_when_no_custom_rule_matches(self):
        question = field("f1", "Which deployment workflow best fits your approach?", "select",
                         ["Continuous delivery", "Scheduled releases"])
        sponsorship = field("f2", SPONSORSHIP, "radio", ["Yes", "No"])
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(question, sponsorship), "trace_attempt": attempt}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        trace, index, model = Mock(), Mock(), Mock(return_value=[])
        index.search.return_value = ({}, "ready")
        instruction = "Use the applicant's own terminology."
        options = {"source_loader": snapshot, "model": model, "trace_preview": trace, "index": index,
                   "matching_rules": lambda *_: [],
                   "default_rule_loader": lambda: {"instruction": instruction, "version": 3}}

        host.preview(payload, **options)
        drafted_fields = model.call_args.args[1]
        self.assertEqual([(row["id"], row["instruction"]) for row in drafted_fields], [("f1", instruction)])
        classification = trace.call_args.args[4]
        self.assertEqual(classification["f1"]["route_tier"], 2)
        self.assertEqual(classification["f1"]["draft_rule"],
                         {"source": "default", "instruction": instruction, "version": 3, "applied": True})
        self.assertEqual(classification["f2"]["route_tier"], 1)
        self.assertNotIn("draft_rule", classification["f2"])

        model.reset_mock()
        host.preview({**payload, "use_codex": False}, **options)
        model.assert_not_called()
        self.assertFalse(trace.call_args.args[4]["f1"]["draft_rule"]["applied"])
        refreshed = host.preview({**payload, "use_codex": False, "page_edit_scan": True}, **options)
        self.assertEqual(refreshed["answers"][0]["reason"], "Automatic fallback: no confirmed or drafted answer available.")
        model.assert_not_called()

    def test_remembered_narrative_is_retrieved_for_a_paraphrase_and_used_as_draft_evidence(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        memory = host.PilotStore(directory / "memory.sqlite3")
        original = field("f1", "How do you use AI in your daily work?", "textarea")
        words = "I use AI to draft test cases and review the output before merging."
        with patch.object(host.applicant_sources, "resolve", return_value={}):
            saved = host.save_reviewed_answer({**request(original), "value": words}, directory, memory)
            private = field("f1", "Why this role?", "textarea")
            scoped = host.save_reviewed_answer({**request(private), "value": "I am interested in the deployment work."},
                                               directory, memory)
        self.assertEqual(saved["memory_kind"], "semantic")
        self.assertEqual(scoped["scope"], "applicant")
        self.assertEqual(memory.remembered_answers(APPLICANT, "structured"), [])
        self.assertEqual(memory.remembered_answers("Another Applicant", "semantic"), [])
        rewrite = field("f1", "Which artificial intelligence tools are part of your day-to-day workflow?", "textarea")
        payload = {**request(rewrite), "trace_attempt": "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"}
        payload["binding"]["request_id"] = payload["trace_attempt"].split(":")[0]
        payload["posting"]["url"] = payload["posting"]["url"].replace("123", "124")
        index, trace = Mock(), Mock()

        def retrieve(applicant, evidence, fields):
            recalled = [row for row in evidence if row["id"].startswith("Answer memory ")]
            # Every saved narrative is context for later applications, including the "Why this role?" answer.
            self.assertEqual(sorted(row["text"] for row in recalled), sorted([words, "I am interested in the deployment work."]))
            self.assertIn(original["question"], next(row for row in recalled if row["text"] == words)["search_text"])
            self.assertEqual(fields[0]["question"], rewrite["question"])
            return {"f1": [{"source": saved["evidence"], "match_type": "evidence_match", "score": .91}]}, "ready"

        index.search.side_effect = retrieve

        def model(_, fields, evidence):
            recalled = next(row for row in evidence if row["source"] == saved["evidence"])
            self.assertEqual(fields[0]["permitted_memory"], [recalled["id"]])
            self.assertEqual(recalled["text"], words)
            return [{"id": "f1", "value": "I use AI to draft test cases and check them before merging.",
                     "evidence": [recalled["id"]], "discretionary": False}]

        args = {"source_loader": snapshot, "model": model, "trace_preview": trace, "index": index, "memory_store": memory}
        answers = host.preview(payload, **args)["answers"]
        self.assertEqual(answers[0]["status"], "draft")
        self.assertEqual(answers[0]["evidence"], [saved["evidence"]])
        payload["use_codex"] = False
        self.assertIsNone(host.preview(payload, **args)["answers"][0]["value"])
        self.assertEqual(trace.call_args.args[4]["f1"]["candidates"][0]["source"], saved["evidence"])

    def test_stalled_optional_lookups_leave_confirmed_answers_available(self):
        schema_started, search_started, release = Event(), Event(), Event()
        schema_slots, search_slots = Semaphore(1), Semaphore(1)

        def stalled(event):
            event.set()
            release.wait(2)
            return {}

        known = field("f1", SPONSORSHIP, "radio", ["Yes", "No"])
        menu = {**field("f2", "Which build system do you use?"), "choice_key": "question_123", "unsupported": True}
        payload = {**request(known, menu), "use_codex": False,
                   "trace_attempt": "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"}
        payload["binding"]["request_id"] = payload["trace_attempt"].split(":")[0]
        index, model, trace = Mock(), Mock(), Mock()
        index.search.side_effect = lambda *args: stalled(search_started)
        try:
            with patch.multiple(host, QUESTION_LOOKUP_SECONDS=.05, RETRIEVAL_SECONDS=.05,
                               QUESTION_LOOKUP_SLOTS=schema_slots, RETRIEVAL_SLOT=search_slots):
                started = monotonic()
                results = host.preview(payload, snapshot, model, questions_loader=lambda _: stalled(schema_started),
                                       trace_preview=trace, index=index)["answers"]
                self.assertLess(monotonic() - started, 1)
                self.assertTrue(schema_started.is_set())
                self.assertTrue(search_started.is_set())
                self.assertEqual(results[0]["value"], "No")
                self.assertEqual(results[1]["status"], "manual")
                self.assertEqual(trace.call_args.args[4]["f2"]["retrieval"], "timed_out")
                self.assertEqual(host.bounded_lookup(search_slots, .1, lambda: self.fail("Queued a second lookup"), "busy"), "busy")
        finally:
            release.set()
        model.assert_not_called()

    def test_single_preview_searches_tier_two_for_eligible_misses_with_codex_off(self):
        month = {**field("f1", "Start date month"), "choice_key": "education-start-date-month", "unsupported": True}
        unknown = field("f2", "Describe your Kubernetes migration", "textarea")
        email = field("f3", "Email", "email")
        cover = field("f4", "Cover Letter", "file")
        resolved = field("f5", SPONSORSHIP, "radio", ["Yes", "No"])
        payload = {**request(month, unknown, email, cover, resolved), "use_codex": False,
                   "trace_attempt": "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"}
        payload["binding"]["request_id"] = payload["trace_attempt"].split(":")[0]
        index, model, trace = Mock(), Mock(), Mock()
        index.search.return_value = ({"f1": [{"source": "Profile:8", "match_type": "evidence_match", "score": .84}]}, "ready")
        evidence = [{"id": "Profile:8", "text": "Education start date month: August"},
                    {"id": "Profile:9", "text": "University attendance 2016–2020."}]
        load = lambda _: ([(SETUP, STANDING)], evidence, {}, "Approved.pdf")
        answers = host.preview(payload, load, model, trace_preview=trace, index=index)["answers"]
        self.assertEqual([row["id"] for row in index.search.call_args.args[2]], ["f1", "f2"])
        self.assertEqual(answers[0]["lookup"], {"query": "August", "match": ["August"], "exact": True})
        self.assertIn("drafting was off", answers[1]["reason"])
        self.assertEqual(answers[4]["value"], "No")
        classifications = trace.call_args.args[4]
        self.assertEqual(classifications["f1"]["category"], "EDUCATION")
        self.assertEqual(classifications["f1"]["resolved_tier"], 2)
        self.assertEqual(classifications["f2"]["retrieval"], "ready")
        self.assertFalse(classifications["f2"]["draft_rule"]["applied"])
        self.assertEqual(classifications["f3"]["retrieval"], "ineligible")
        self.assertEqual(classifications["f4"]["retrieval"], "ineligible")
        self.assertNotIn("retrieval", classifications["f5"])
        evidence.append({"id": "Profile:11", "text": "Education start date month: September"})
        conflicted = host.preview(payload, load, model, trace_preview=trace, index=index)["answers"]
        self.assertIsNone(conflicted[0]["value"])
        model.assert_not_called()

    def test_pilot_matches_authorization_variants_from_applicant_facts(self):
        setup = (SETUP, STANDING + "| Currently authorized to work lawfully in the United States | Yes |\n"
                 "| Requires U.S. employment visa sponsorship now or in the future | No |\n")
        labels = ["Are you authorized working in the United States?",
                  "Are you legally eligible to work in the U.S.?",
                  "Are you legally authorized to work in the country the job you are applying for is primarily located?",
                  "Are you eligible to work in the country where you are applying?",
                  "Are you legally authorized to work in the country where this position is located "
                  "without the need for employer sponsored work authorization?"]
        payload = request(*(field(f"f{i}", label, "select", ["No", "Yes"]) for i, label in enumerate(labels)))
        rid = "abcdef12-aaaa-bbbb-cccc-0123456789ab"
        payload["binding"]["request_id"] = rid
        payload["pilot"] = {"phase": "local", "remaining_ms": 7500, "attempt": rid + ":1780000000000"}
        index = Mock()
        index.search.return_value = ({}, "empty")
        result = host.preview(payload, lambda _: ([setup], [], {}, "Approved.pdf"), index=index,
                              trace_preview=Mock(), matching_rules=Mock(return_value=[]))
        self.assertEqual([(a["status"], a["value"]) for a in result["answers"]], [("confirmed", "Yes")] * len(labels))
        for question in ("Are you authorized to work in Canada?", "Will you require sponsorship?",
                         "Are you authorized to work for any US employer?", "Are you not eligible to work in the US?"):
            self.assertIsNone(host.confirmed_work_authorization(field("f1", question), setup, payload["posting"], {}))
        self.assertIsNone(host.confirmed_work_authorization(payload["fields"][3], setup, {}, {}))

    def test_pilot_only_models_required_safe_prose_in_fallback(self):
        why = field("f1", "Why this role?", "textarea")
        legal = field("f2", "Are you legally authorized to work in Canada?", "radio", ["Yes", "No"])
        legal["required"] = False
        initial = {**request(why, legal), "pilot": {"phase": "local", "remaining_ms": 7500,
                   "attempt": "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"}}
        initial["binding"]["request_id"] = "abcdef12-aaaa-bbbb-cccc-0123456789ab"
        index = Mock()
        index.search.return_value = ({}, "empty")
        model = Mock(return_value={"answers": [{"id": "f1", "value": "I am interested in this role because it focuses on deployment tooling.",
                                               "evidence": [], "discretionary": True}],
                                  "usage": {"model": "gpt-6-luna", "uncached": 1000, "cached": 0, "output": 40}})
        claim = Mock(side_effect=[True, False])
        options = {"source_loader": snapshot, "model": model, "claim_model": claim,
                   "trace_preview": Mock(), "index": index, "matching_rules": Mock(return_value=[])}
        local = host.preview(initial, **options)
        self.assertEqual(local["answers"][0]["reason"], "draft_pending")
        self.assertIsNone(local["answers"][0]["value"])
        model.assert_not_called()
        initial["pilot"]["phase"] = "draft"
        fallback = host.preview(initial, **options)
        self.assertEqual([item["status"] for item in fallback["answers"]], ["draft", "unresolved"])
        self.assertEqual([row["id"] for row in model.call_args.args[1]], ["f1"])
        host.preview(initial, **options)
        model.assert_called_once()

    def test_auto_keeps_missing_applicant_facts_open_even_if_prefilled(self):
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = request(
            {**field("f1", "Are you legally authorized to work in the United States?", "radio", ["Yes", "No"]),
             "prefilled": True},
            field("f2", SPONSORSHIP, "radio", ["Yes", "No"]),
            field("f3", "How many years of experience do you have with quantum networking?", "number"),
        )
        payload["binding"]["request_id"] = attempt.split(":")[0]
        payload["pilot"] = {"phase": "local", "attempt": attempt, "remaining_ms": 7500}
        index = Mock()
        index.search.return_value = ({}, "empty")
        options = {"source_loader": lambda _: ([(SETUP, "")], [], {}, "Approved.pdf"),
                   "index": index, "trace_preview": Mock(), "matching_rules": lambda *_: []}
        result = host.preview(payload, **options)
        self.assertTrue(all(row["status"] == "unresolved" and row["value"] is None and not row.get("kept")
                            for row in result["answers"]))

    def test_auto_skips_employer_policy_found_on_the_parent_posting(self):
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = request(field("f1", "Why this role?", "textarea"))
        payload["binding"]["request_id"] = attempt.split(":")[0]
        payload["pilot"] = {"phase": "local", "attempt": attempt, "remaining_ms": 7500}
        payload["posting"]["description"] = ""
        questions = Mock(return_value={"id": 123, "content": "Automated job applications are prohibited."})
        sources = Mock(side_effect=AssertionError("Policy must be checked before reading the applicant's sources"))
        with self.assertRaises(host.AutoApplicationRestricted):
            host.preview(payload, sources, questions_loader=questions)

    def assert_review_only_calls(self, model):
        self.assertTrue(model.called)
        for call in model.call_args_list:
            self.assertTrue(call.args[1])
            self.assertTrue(all(row.get("review_only") for row in call.args[1]))

    def test_legal_name_textareas_use_the_linked_profile(self):
        profile = Path("Synthetic Person.md")
        fields = [field("f1", "Legal First Name", "textarea"), field("f2", "Legal Last Name", "textarea")]
        sources, evidence, _, resume = snapshot(APPLICANT)
        model = Mock()
        for name, expected in [("Sample Applicant", ["Sample", "Applicant"]), ("Sample Middle Applicant", [None, None])]:
            contacts = {**host.contact_values(APPLICANT, ""),
                        "legal_name": host.profile_name(profile, f"| Full name | {name} |\n")}
            answers = host.preview(request(*fields), lambda _: (sources, evidence, contacts, resume), model)["answers"]
            self.assertEqual([row["value"] for row in answers], expected)
            if expected[0]:
                self.assertEqual(answers[0]["evidence"], [profile.name])
        self.assert_review_only_calls(model)

    def test_sponsorship_explanation_requires_matching_us_scope_and_no(self):
        question = "Will you now or in the future require sponsorship for employment visa status (e.g. H-1B visa status)? If yes, please explain."
        model = Mock()
        for country, context, standing, expected in [("US", "", "No", "No"),
                                                      ("US", "", "Yes", "No, I do not require sponsorship."),
                                                      (None, "", "No", "No"), ("US", "For work in Canada", "No", None)]:
            payload = request(field("f1", question, "textarea", context=context))
            payload["posting"]["job_country"] = country
            load = lambda _: ([(SETUP, STANDING.replace("| No |", f"| {standing} |"))], [], {}, "Approved.pdf")
            answers = host.preview(payload, load, model)["answers"]
            self.assertEqual(answers[0]["value"], expected)
        self.assert_review_only_calls(model)

    def test_contact_combos_use_confirmed_city_and_phone_region(self):
        fields = [
            {**field("f1", "Country"), "unsupported": True, "choice_key": "country"},
            {**field("f2", "Location (City)"), "unsupported": True, "choice_key": "candidate-location"},
        ]
        sources, evidence, _, resume = snapshot(APPLICANT)
        contacts = {"phone": "+1-202-555-0100", "residence": ("Example City", "TX", "Texas", "Profile.md:12")}
        result = host.preview(request(*fields), lambda _: (sources, evidence, contacts, resume), Mock())
        self.assertEqual([item["value"] for item in result["answers"]], ["United States", "Example City, TX"])
        self.assertEqual(result["answers"][1]["lookup"]["match"], ["Example City, TX", "Example City, Texas"])

    def test_whitewater_style_dropdowns_use_confirmed_rules_and_skip_optional_guessing(self):
        sources = [(SETUP, STANDING + "| Currently authorized to work lawfully in the United States | Yes |\n")]
        custom = {**field("f1", "Are you legally authorized to work in the United States?"),
                  "unsupported": True, "choice_key": "question_123"}
        questions = {"id": 123, "questions": [{"label": custom["question"], "required": True, "fields": [
            {"name": "question_123", "type": "multi_value_single_select",
             "values": [{"label": "Yes"}, {"label": "No"}]}]}]}
        model = Mock(return_value=[])
        result = host.preview(request(custom, field("f2", "Preferred First Name"), field("f3", "Website")),
                              lambda _: (sources, snapshot(APPLICANT)[1], {}, "Approved.pdf"), model,
                              questions_loader=Mock(return_value=questions))
        self.assertEqual(result["answers"][0]["value"], "Yes")
        self.assertEqual(result["answers"][0]["choices"], ["Yes", "No"])
        self.assertEqual(result["model_status"], "no_drafts")
        self.assert_review_only_calls(model)

    def test_us_work_authorization_alias_uses_confirmed_fact_without_drafting(self):
        auth = field("f1", "Are you authorized to work lawfully in the US?", "radio", ["Yes", "No"])
        attempt = "b74f87bc-59ad-49cf-a6c5-9361e3bbb19b:1796507808333"
        source = lambda _: ([(SETUP, STANDING
                              + "| Currently authorized to work lawfully in the United States | No |\n")],
                            [], {}, "Approved.pdf")
        model = Mock(return_value=[{"id": "f1", "value": "Yes", "evidence": []}])
        for traced in (False, True):
            payload = request(auth)
            payload["posting"]["url"] = "https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application"
            if traced:
                payload["trace_attempt"] = attempt
                payload["binding"]["request_id"] = attempt.split(":")[0]
            trace = Mock()
            result = host.preview(payload, source, model, trace_preview=trace)
            self.assertEqual((result["answers"][0]["status"], result["answers"][0]["value"]), ("confirmed", "No"))
            self.assertEqual(result["model_calls"], 0)
            if traced:
                classification = trace.call_args.args[4]["f1"]
                self.assertEqual(classification["route_tier"], 1)
                self.assertFalse(classification.get("model_participated", False))
            missing = host.preview(payload, snapshot, model, trace_preview=trace)
            self.assertEqual((missing["answers"][0]["status"], missing["answers"][0]["value"]), ("confirmed", "Yes"))

            payload["fields"] = [{**auth, "question": "Are you authorized to work lawfully in the US without sponsorship?"}]
            compound = host.preview(payload, source, model, trace_preview=trace)
            self.assertEqual((compound["answers"][0]["status"], compound["answers"][0]["value"]), ("confirmed", "No"))
        model.assert_not_called()

    def test_unrestricted_us_authorization_variants_use_the_all_employers_fact(self):
        row = "| Currently authorized to work for all employers in the United States on a full-time basis | Yes |\n"
        source = lambda _: ([(SETUP, STANDING + row)], [], {}, "Approved.pdf")
        for question, expected in (("Are you legally authorized to work in the US for any employer?", "Yes"),
                                   ("Are you legally authorized to work in the United States for ANY employer without ANY restrictions?", "Yes"),
                                   ("Are you authorized to work in the U.S. without restrictions?", "Yes"),
                                   ("Are you authorized to work for all employers in the US?", "Yes"),
                                   ("Are you authorized to work for any employer in the US without sponsorship?", "Yes")):
            result = host.preview(request(field("f1", question, "radio", ["Yes", "No"])), source, Mock())["answers"][0]
            self.assertEqual(result["value"], expected, question)
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        saved = {"question": "Are you legally authorized to work in the United States for ANY employer without ANY restrictions?",
                 "choices": ["Yes", "No"], "context": ""}
        store.remember_answer(APPLICANT, "structured", host.decisions.question_key(saved), "rain",
                              {"field": saved, "answer": "Yes", "status": "confirmed", "origin": "offerpath-memory",
                               "scope": "posting", "tenant": "rain", "requisition": "9", "platform": "greenhouse"},
                              host.memory_keywords(field("f1", saved["question"], "radio", ["Yes", "No"])))
        live = field("f1", "Are you legally authorized to work in the US for any employer?", "radio", ["Yes", "No"])
        result = host.preview(request(live), snapshot, Mock(), memory_store=store)["answers"][0]
        self.assertEqual(result["value"], "Yes")

    def test_us_authorization_for_all_employers_full_time_requires_its_own_confirmation(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        general = field("f1", "Are you currently authorized to work in the United States?", "radio", ["Yes", "No"])
        broad = {**general, "question": "Are you currently authorized to work for all employers in the United States on a full-time basis?"}
        model = Mock()
        source = lambda _: ([(SETUP, STANDING + "| Currently authorized to work lawfully in the United States | Yes |\n")],
                            [], {}, "Approved.pdf")
        with patch.object(host.applicant_sources, "resolve"):
            host.save_reviewed_answer({**request(general), "value": "Yes"}, directory, store)
            saved_field = {key: general[key] for key in ("question", "choices", "context")}
            store.remember_answer(APPLICANT, "structured", host.decisions.question_key(saved_field), "other-posting",
                                  {"field": saved_field, "answer": "Yes", "scope": "posting", "tenant": "another",
                                   "requisition": "124"}, host.memory_keywords(general))
            payload = request(broad)
            payload["binding"]["request_id"] = "b74f87bc-59ad-49cf-a6c5-9361e3bbb19b"
            payload["trace_attempt"] = payload["binding"]["request_id"] + ":1796507808333"
            trace = Mock()
            unanswered = host.preview(payload, source, model, memory_store=store, trace_preview=trace)["answers"][0]
            self.assertEqual((unanswered["status"], unanswered["value"]), ("unresolved", None))
            self.assertIn("all employers and full-time work", unanswered["reason"])
            self.assertEqual(trace.call_args.args[4]["f1"]["sqlite_lookup"]["rejected"],
                             {"scope": 1, "authorization_wording": 1})
            receipt = host.save_reviewed_answer({**request(broad), "value": "No"}, directory, store)
            self.assertEqual((receipt["memory_kind"], receipt["scope"]), ("structured", "applicant"))
        alias = {**broad, "question": broad["question"].replace("United States", "U.S.").replace("full-time", "full time"),
                 "choices": ["No", "Yes"]}
        stricter = {**broad, "question": broad["question"].removesuffix("?") + " without sponsorship?"}
        payload = request(alias, {**general, "id": "f2"}, {**stricter, "id": "f3"})
        payload["posting"]["url"] = "https://job-boards.greenhouse.io/another/jobs/124"
        answers = host.preview(payload, source, model, memory_store=store)["answers"]
        self.assertEqual([answer["value"] for answer in answers], ["No", "Yes", "No"])
        self.assertIn("Field key match", answers[0]["evidence"][0])
        model.assert_not_called()

    def test_model_abstention_has_a_distinct_status(self):
        result = host.preview(request(field("f1", "Why this role?")), snapshot,
                              Mock(return_value=[{"id": "f1", "value": None, "evidence": []}]))
        self.assertEqual(result["model_status"], "no_drafts")
        self.assertIsNone(result["answers"][0]["value"])
        self.assertIn("could not support an answer", result["answers"][0]["reason"])

    def test_tier_two_placeholder_is_rejected_and_a_substantive_draft_can_fill(self):
        question = field("f1", "Why this role?", "textarea")
        payload = request(question)
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload["trace_attempt"] = attempt
        payload["binding"]["request_id"] = attempt.split(":")[0]
        index = Mock()
        index.search.return_value = ({}, "ready")
        instruction = "Explain the approach in plain English and give a concrete example."
        options = dict(source_loader=snapshot, index=index, trace_preview=Mock(),
                       default_rule_loader=lambda: {"instruction": instruction, "version": 1})
        model = Mock(return_value=[{"id": "f1", "value": "N/A", "evidence": [], "discretionary": True}])
        held = host.preview(payload, model=model, **options)["answers"][0]
        self.assertIsNone(held["value"])
        self.assertNotIn("draft_value", held)
        self.assertEqual(model.call_args.args[1][0]["instruction"], instruction)
        prose = ("I am interested in making releases easier to diagnose. I would start by tracing one common "
                 "failure from deployment to alert and use what I learn to improve the rollback steps. "
                 "That gives the team a concrete way to measure whether the change helps.")
        model.return_value[0]["value"] = prose
        answer = host.preview(payload, model=model, **options)["answers"][0]
        self.assertEqual((answer["status"], answer["value"], answer["fill_approved"]), ("draft", prose, True))

    def test_final_resolution_uses_judgment_without_evidence_for_required_and_optional_questions(self):
        motivation = field("f1", "Share a note about the opportunity you see here.", "textarea")
        scenario = {**field("f2", "How would you approach an unclear production incident?", "select",
                           ["Gather context first", "Skip investigation"]), "required": False}
        factual = field("f3", "Describe the last platform you built.", "textarea")
        # A required single option is resolved locally and never enters the review packet.
        consent = field("f4", "Do you consent to fingerprint collection?", "radio", ["Yes", "No"])
        standing = field("f5", SPONSORSHIP, "radio", ["Yes", "No"])
        model = Mock(return_value=[{"id": "f1", "value": "I am interested in improving deployment tooling.",
                                    "evidence": [], "discretionary": True},
                                   {"id": "f2", "value": "Gather context first", "evidence": []},
                                   {"id": "f3", "value": None, "evidence": [], "discretionary": False},
                                   {"id": "f4", "value": "Yes", "evidence": [], "discretionary": True}])
        sources = lambda _: ([(SETUP, STANDING)], [], {}, "Approved.pdf")
        result = host.preview(request(motivation, scenario, factual, consent, standing), sources, model)
        self.assertEqual([item["status"] for item in result["answers"]],
                         ["draft", "draft", "unresolved", "confirmed", "confirmed"])
        self.assertIsNone(result["answers"][2]["value"])
        self.assertEqual(result["answers"][3]["value"], "No")
        routed = model.call_args.args[1]
        self.assertEqual([row["id"] for row in routed], ["f1", "f3", "f4", "f2"])
        self.assertFalse(routed[0]["discretionary"])
        self.assertTrue(routed[2]["review_only"])
        self.assertEqual(model.call_args.args[2], [])
        self.assertEqual(result["answers"][-1]["value"], "No")
        model.return_value = [{"id": "f1", "value": "I am drawn to the role because I built this system before.",
                               "evidence": [], "discretionary": True}]
        result = host.preview(request(motivation), sources, model)
        answer = result["answers"][0]
        self.assertEqual((answer["status"], answer["value"]), ("unresolved", None))
        self.assertIn("needs review", answer["reason"])
        self.assertFalse(answer.get("fill_approved"))

    def test_codex_gets_verified_choices_for_a_custom_professional_question(self):
        custom = {**field("f1", "Which area best matches your experience?"),
                  "unsupported": True, "choice_key": "question_123"}
        schema = {"id": 123, "questions": [{"label": custom["question"], "required": True, "fields": [
            {"name": "question_123", "type": "multi_value_single_select",
             "values": [{"label": "Deployment tooling"}, {"label": "Other"}]}]}]}
        model = Mock(return_value=[{"id": "f1", "value": "Deployment tooling", "evidence": ["e1"]}])
        result = host.preview(request(custom), snapshot, model, questions_loader=Mock(return_value=schema))
        self.assertEqual(model.call_args.args[1][0]["choices"], ["Deployment tooling", "Other"])
        self.assertEqual(result["model_status"], "drafted")
        self.assertEqual(result["answers"][0]["value"], "Deployment tooling")
        schema["questions"][0]["label"] = "A different question"
        model.reset_mock()
        result = host.preview(request(custom), snapshot, model, questions_loader=Mock(return_value=schema))
        self.assertEqual(result["answers"][0]["status"], "manual")
        self.assert_review_only_calls(model)

    def test_embedded_greenhouse_form_gets_job_details_from_the_public_posting(self):
        custom = {**field("f1", "Which area best matches your experience?"),
                  "unsupported": True, "choice_key": "question_123"}
        schema = {"id": 123, "title": "Senior AI Engineer", "company_name": "Example Co",
                  "content": "&lt;p&gt;Build &amp;amp; ship tools.&lt;/p&gt;&lt;script&gt;x()&lt;/script&gt;&lt;li&gt;Python&lt;/li&gt;",
                  "questions": [{"label": custom["question"], "required": True, "fields": [
                      {"name": "question_123", "type": "multi_value_single_select",
                       "values": [{"label": "Deployment tooling"}, {"label": "Other"}]}]}]}
        payload = request(custom)
        payload["posting"].update(employer="", role="", description="")
        loader = Mock(return_value=schema)
        model = Mock(return_value=[{"id": "f1", "value": "Deployment tooling", "evidence": ["e1"]}])
        result = host.preview(payload, snapshot, model, questions_loader=loader)
        posting = model.call_args.args[0]
        self.assertEqual((posting["employer"], posting["role"]), ("Example Co", "Senior AI Engineer"))
        self.assertEqual(posting["description"], "Build & ship tools.\nPython")
        self.assertTrue(posting["description_complete"])
        self.assertEqual(result["job"], {"employer": "Example Co", "role": "Senior AI Engineer"})
        self.assertEqual(model.call_args.args[1][0]["choices"], ["Deployment tooling", "Other"])
        loader.assert_called_once()

    def test_page_job_details_are_kept_and_a_mismatched_posting_is_ignored(self):
        loader = Mock(return_value={"id": 123, "title": "Other", "company_name": "Other Co", "content": "Other"})
        result = host.preview(request(field("f1", SPONSORSHIP, "radio", ["Yes", "No"])), snapshot, Mock(),
                              questions_loader=loader)
        loader.assert_not_called()
        self.assertEqual(result["job"], {"employer": "Example", "role": "Engineer"})
        payload = request(field("f1", SPONSORSHIP, "radio", ["Yes", "No"]))
        payload["posting"]["role"] = ""
        loader.return_value = {"id": 999, "title": "Wrong posting"}
        self.assertEqual(host.preview(payload, snapshot, Mock(), questions_loader=loader)["job"]["role"], "")

    def test_all_known_answers_use_zero_model_calls(self):
        model = Mock()
        result = host.preview(request(field("f1", SPONSORSHIP, "radio", ["Yes", "No"])), snapshot, model)
        self.assertEqual(result["answers"][0]["value"], "No")
        self.assertEqual(result["answers"][0]["status"], "confirmed")
        self.assertEqual(result["model_calls"], 0)
        model.assert_not_called()

    def test_changed_sponsorship_scope_stays_unresolved(self):
        model = Mock()
        result = host.preview(request(field("f1", SPONSORSHIP, "radio", ["Yes", "No"], "For work in Canada")), snapshot, model)
        self.assertEqual(result["answers"][0]["status"], "unresolved")
        self.assert_review_only_calls(model)

    def test_country_relative_rules_follow_the_verified_country_across_employers(self):
        fields = [
            field("f1", "Are you legally authorized to work in the country where the job is located?", "select", ["Yes", "No"]),
            field("f2", "Do you require sponsorship to work in the country listed for employment now or in the future?",
                  "select", ["No", "Yes"]),
        ]
        legacy = {"applicant": APPLICANT, "status": "confirmed", "scope": "applicant", "origin": "offerpath-review",
                  "field": {key: fields[1][key] for key in ("question", "choices", "context")}, "answer": "No"}
        content = STANDING + "| Currently authorized to work lawfully in the United States | Yes |\n"
        content += "\n```application-decision\n" + json.dumps(legacy) + "\n```\n"
        load = lambda _: ([(SETUP, content)], [], {}, "Approved.pdf")
        model = Mock()
        for employer in ("First employer", "Another employer"):
            payload = request(*fields)
            payload["posting"]["employer"] = employer
            answers = host.preview(payload, load, model)["answers"]
            self.assertEqual([row["value"] for row in answers], ["Yes", "No"])
            self.assertTrue(all("Posting lists United States" in row["evidence"][0] for row in answers))
        for country in ("CA", None):
            payload["posting"]["job_country"] = country
            answers = host.preview(payload, load, model)["answers"]
            self.assertEqual([row["status"] for row in answers], ["unresolved", "unresolved"])
        self.assert_review_only_calls(model)

    def test_custom_confirmed_decision_variants_reuse_the_same_fact_across_employers(self):
        field_definition = field("f1", "May we check your professional references?", "select", ["Yes", "No"])
        pattern = {"id": "reference-check", "applicant": APPLICANT, "status": "confirmed",
                   "fact": "Willing to provide professional references during hiring",
                   "field": {key: field_definition[key] for key in ("question", "choices", "context")},
                   "equivalent_questions": ["Can you provide professional references if requested?"]}
        content = STANDING + "| Willing to provide professional references during hiring | Yes |\n"
        content += "\n```application-decision-pattern\n" + json.dumps(pattern) + "\n```\n"
        load = lambda _: ([(SETUP, content)], [], {}, "Approved.pdf")
        model = Mock()
        for employer, question in (("First employer", field_definition["question"]),
                                   ("Another employer", pattern["equivalent_questions"][0])):
            payload = request({**field_definition, "question": question})
            payload["posting"]["employer"] = employer
            answer, = host.preview(payload, load, model)["answers"]
            self.assertEqual((answer["status"], answer["value"]), ("confirmed", "Yes"))
        model.assert_not_called()

    def test_residence_work_authorization_needs_both_confirmed_sources(self):
        sources = [(SETUP, STANDING + "| Currently authorized to work lawfully in the United States | Yes |\n")]
        residence = {"residence": ("Example City", "TX", "Texas", "Profile.md:12")}
        question = "Are you legally authorized to work in your country of residence?"
        model = Mock()
        fields = [field("f1", question, "select", ["Yes", "No"]),
                  field("f2", question, "select", ["Yes", "No"], "Without employer sponsorship"),
                  field("f3", question, "select", ["Yes", "No", "Unsure"])]
        results = host.preview(request(*fields), lambda _: (sources, [], residence, "Approved.pdf"), model)["answers"]
        self.assertEqual([row["value"] for row in results], ["Yes", "No", "Yes"])
        self.assertIn("Profile.md:12", results[0]["evidence"][0])
        missing = host.preview(request(fields[0]), lambda _: (sources, [], {}, "Approved.pdf"), model)
        self.assertEqual((missing["answers"][0]["status"], missing["answers"][0]["value"]), ("confirmed", "Yes"))
        model.assert_not_called()

    def test_salary_expectation_uses_the_range_without_a_model(self):
        sources = [(SETUP, STANDING + "| Desired compensation | $170,000 – $230,000 |\n")]
        residence = {"residence": ("Example City", "TX", "Texas", "Profile.md:12")}
        model = Mock()
        fields = [field("f1", "Salary expectation"), field("f2", "Salary expectation", "number"),
                  field("f3", "Salary expectation", context="CAD per hour"),
                  field("f4", "Salary expectation", context="Enter a single number."),
                  field("f5", "What is your salary expectation (whole number)?")]
        load = lambda _: (sources, [], residence, "Approved.pdf")
        results = host.preview(request(*fields), load, model)["answers"]
        self.assertEqual([row["value"] for row in results], ["$170,000–$230,000", "200000", None, "200000", "200000"])
        self.assertEqual(results[0]["status"], "confirmed")
        advertised = request(fields[1])
        for low, high, expected in (("160,000", "210,000", "185000"), ("140,000", "180,000", "170000"),
                                    ("130,000", "160,000", "160000")):
            with self.subTest(low=low, high=high):
                advertised["posting"]["description"] = "Details. " * 350 + f"US annual base salary range: ${low}–${high}"
                self.assertEqual(host.preview(advertised, load, model)["answers"][0]["value"], expected)
        advertised["posting"]["description"] += "; Seattle: $180,000–$220,000"
        conflicting = host.preview(advertised, load, model)["answers"][0]
        self.assertEqual((conflicting["status"], conflicting["value"]), ("confirmed", "200000"))
        self.assert_review_only_calls(model)

    def test_greenhouse_employment_fields_use_one_profile_row_and_its_own_dates(self):
        profile = """## Work Experience
| Employer | Title | Location | Dates |
| --- | --- | --- | --- |
| Earlier Co | Engineer | Example | Sep 2019 – Jun 2022 |
| Current Co | Staff Engineer | Example | Jul 2022 – Present |

## Education
| Employer | Title | Location | Dates |
| --- | --- | --- | --- |
| Wrong Co | Student | Example | Jan 2025 – Present |
"""
        history = host.profile_employment(Path("Profile.md"), profile)
        month = {**field("f3", "Employment 1 start date month"), "choice_key": "employment-start-date-month", "unsupported": True}
        fields = [field("f1", "Employment 1 company name"), field("f2", "Employment 1 title"),
                  month, field("f4", "Employment 1 start date year"),
                  {**field("f5", "Employment 1 current role", "checkbox"), "required": False},
                  field("f6", "Employment 1 end date year"),
                  field("f7", "Employment 2 end date month", "select", ["June", "July"]),
                  field("f8", "Employment unbound title")]
        load = lambda _: ([(SETUP, STANDING)], [], {"employment": history}, "Approved.pdf")
        answers = host.preview(request(*fields), load, Mock())["answers"]
        self.assertEqual([row["value"] for row in answers],
                         ["Current Co", "Staff Engineer", "July", "2022", "checked", None, "June", None])
        self.assertEqual(answers[2]["employment"], {"company": "Current Co", "title": "Staff Engineer"})
        self.assertIn("Jul", answers[2]["lookup"]["match"])
        self.assertIsNone(host.fallback_answer(field("f9", "Start date year"), {}))

    def test_zero_compensation_cannot_be_filled_from_the_numeric_fallback_or_a_draft(self):
        residence = {"residence": ("Example City", "TX", "Texas", "Profile.md")}
        load = lambda _: ([(SETUP, "| Desired compensation | $0–$0 |")], [], residence, "Approved.pdf")
        fields = [field("f1", "Desired compensation", "number"), field("f2", "Expected hourly rate", "number")]
        answers = host.preview(request(*fields), load, Mock())["answers"]
        self.assertEqual([(row["status"], row["value"]) for row in answers], [("confirmed", "160000"), ("unresolved", None)])
        for amount in ("0", "0.00", "0e+3"):
            with self.subTest(amount=amount):
                answer, = host.accept_model([{**fields[0], "answer_first": True}],
                                            [{"id": "f1", "value": amount, "evidence": []}], [])
                self.assertEqual((answer["status"], answer["value"]), ("unresolved", None))
        text_field = field("f3", "Target total compensation (OTE)")
        self.assertTrue(host.zero_compensation(text_field, "$0.00 USD"))
        self.assertFalse(host.zero_compensation(text_field, "$170,000–$230,000"))
        years = field("f4", "How many years of experience do you have administering compensation?", "number")
        self.assertFalse(host.zero_compensation(years, "0"))

    def test_compensation_default_formats_the_approved_amount_without_a_saved_range(self):
        load = lambda _: ([(SETUP, STANDING)], [], {}, "Approved.pdf")
        fields = [field("f1", "Salary expectation", "number"),
                  field("f2", "Expected total compensation"),
                  field("f3", "Salary expectation", context="Enter a whole number."),
                  field("f4", "Desired salary", "select", ["$140k–$160k", "$160k–$180k"]),
                  field("f5", "Current salary", "number"),
                  field("f6", "Target compensation", "number", context="CAD per hour")]
        payload = {**request(*fields), "use_codex": False}
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload["binding"]["request_id"] = attempt.split(":")[0]
        for entry in (payload, {**payload, "pilot": {"attempt": attempt, "phase": "local", "remaining_ms": 7500}}):
            answers = host.preview(entry, load, Mock(), trace_preview=Mock())["answers"]
            self.assertEqual([row["value"] for row in answers], ["160000", "$160000", "160000", "$160k–$180k", None, None])
            self.assertTrue(all(row["status"] == "confirmed" for row in answers[:4]))

    def test_discovery_prefers_company_site_then_authorized_generic_option(self):
        question = "How did you hear about this opportunity?"
        sources = [(SETUP, STANDING + f"| {question} | Company website. Use a generic source option if available. |\n")]
        model = Mock()
        fields = [field("f1", question, "select", ["Other", "Careers Page", "Employee referral"]),
                  field("f2", question, "select", ["Other", "Employee referral"]),
                  field("f3", question, "select", ["Employee referral"]),
                  {**field("f4", question, "select", ["Employee referral"]), "required": False}]
        results = host.preview(request(*fields), lambda _: (sources, [], {}, "Approved.pdf"), model)["answers"]
        self.assertEqual([row["value"] for row in results], ["Careers Page", "Other", "Employee referral", "Employee referral"])
        self.assertEqual([row["status"] for row in results], ["confirmed", "confirmed", "confirmed", "confirmed"])
        no_source = host.preview(request(fields[0]), snapshot, model)["answers"][0]
        self.assertEqual(no_source["value"], "Careers Page")
        self.assert_review_only_calls(model)

    def test_employer_named_discovery_uses_rendered_choices_and_preference_order(self):
        question = "How did you hear about Atria?"
        custom = {**field("f1", question), "unsupported": True, "choice_key": "source_id"}
        model, schema = Mock(), Mock()
        cases = [(["Employee referral", "Glassdoor Jobs", "Atria Careers Page", "Other"], "Atria Careers Page"),
                 (["Other", "Glassdoor Jobs", "Employee referral"], "Glassdoor Jobs"),
                 (["Other", "Online Job Board", "Employee referral"], "Online Job Board"),
                 (["Employee referral", "Former Employee"], "Employee referral")]
        for choices, expected in cases:
            with self.subTest(expected=expected):
                payload = {**request(custom), "observed_choices": {"f1": choices}}
                payload["posting"]["employer"] = "Atria"
                result = host.preview(payload, snapshot, model, questions_loader=schema)
                self.assertEqual(result["answers"][0]["value"], expected)
                self.assertEqual(result["answers"][0]["choices"], choices)
        schema.assert_not_called()
        self.assert_review_only_calls(model)

    def test_employment_declaration_resolves_aliases_polarity_and_only_covered_scope(self):
        employer = "Atria Health and Research Institute"
        declaration = {"applicant": APPLICANT, "status": "confirmed", "organization": employer,
                       "aliases": ["Atria", "AHRI"], "period": "ever", "answer": "No"}
        content = STANDING + "\n```application-employment-declaration\n" + json.dumps(declaration) + "\n```\n"
        fields = [field(f"f{i}", question, "select", choices) for i, (question, choices) in enumerate([
            ("Are you currently or have you ever been an Atria employee?", ["Yes", "No"]),
            ("Have you previously been employed by AHRI?", ["Yes, I have", "No, I have not"]),
            ("Have you never worked for the company?", ["Yes", "No"]),
            ("Have you worked for Atria or Atria Digital (its subsidiary)?", ["Yes", "No"]),
            ("Have you worked for Atria or any of its subsidiaries?", ["Yes", "No"]),
            ("Have you worked for Another Company?", ["Yes", "No"]),
        ], 1)]
        payload = request(*fields)
        payload["posting"]["employer"] = employer
        model = Mock()
        result = host.preview(payload, lambda _: ([(SETUP, content)], [], {}, "Approved.pdf"), model)
        self.assertEqual([row["value"] for row in result["answers"]], ["No", "No, I have not", "Yes", "No", "No", "No"])
        no_declaration = host.preview(payload, snapshot, model)["answers"][0]
        self.assertEqual((no_declaration["status"], no_declaration["value"]), ("confirmed", "No"))
        verified = content.replace(STANDING, STANDING + "| Current employer | Atria |\n")
        result = host.preview(payload, lambda _: ([(SETUP, verified)], [], {}, "Approved.pdf"), model)
        self.assertEqual(result["answers"][0]["value"], "Yes")
        self.assert_review_only_calls(model)

    def test_named_affiliate_choices_require_coverage_from_standing_declarations(self):
        names = ["Fixture Holdings", "Fixture Services", "Fixture Studio"]
        question = "Have you previously worked for Fixture Holdings, Fixture Services, or Fixture Studio?"
        fields = [field("f1", question, "select", [*names, "No"]),
                  field("f2", "Are you an existing employee at Fixture Holdings, Fixture Services, or Fixture Studio?",
                        "radio", ["Yes", "No"]),
                  field("f3", "Are you eligible for rehire at Fixture Holdings?", "radio", ["Yes", "No"])]
        dropdown = {**field("f4", fields[1]["question"]), "unsupported": True,
                    "choice_key": "current-employer-123"}
        declarations = [{"applicant": APPLICANT, "status": "confirmed", "organization": name, "period": "ever", "answer": "No"}
                        for name in names]
        def preview(entries):
            content = STANDING + "".join("\n```application-employment-declaration\n" + json.dumps(entry) + "\n```\n"
                                         for entry in entries)
            model = Mock()
            payload = {**request(*fields, dropdown), "observed_choices": {"f4": ["Yes", "No"]}}
            answer_rows = host.preview(payload, lambda _: ([(SETUP, content)], [], {}, "Approved.pdf"), model)["answers"]
            self.assert_review_only_calls(model)
            return [row["value"] for row in answer_rows]
        self.assertEqual(preview(declarations), ["No", "No", "No", "No"])
        self.assertEqual(preview(declarations[:-1]), ["No", "No", "No", "No"])
        declarations[-1] = {**declarations[-1], "period": "former", "answer": "Yes"}
        self.assertEqual(preview(declarations), ["Fixture Studio", "No", "No", "No"])

    def test_privacy_requires_reviewed_url_and_sensitive_consent_uses_only_decline(self):
        policy_url = "https://employer.example/applicant-privacy"
        notice = {**field("f1", "I acknowledge the applicant privacy notice", "radio", ["Acknowledge", "I decline"]),
                  "policy_url": policy_url}
        sensitive = field("f2", "Do you consent to processing your voiceprint for fraud detection?", "radio", ["Yes", "No"])
        only_yes = {**sensitive, "id": "f3", "choices": ["Yes"]}
        combined = {**sensitive, "id": "f4", "question": sensitive["question"] + " I also accept the terms of service."}
        data = {"applicant": APPLICANT, "status": "confirmed", "url": policy_url, "reviewed": True, "answer": "acknowledge"}
        content = STANDING + "\n```application-privacy-authorization\n" + json.dumps(data) + "\n```\n"
        model = Mock()
        result = host.preview(request(notice, sensitive, only_yes, combined),
                              lambda _: ([(SETUP, content)], [], {}, "Approved.pdf"), model)["answers"]
        self.assertEqual([row["value"] for row in result], ["Acknowledge", "No", "Yes", "No"])
        self.assertEqual([row.get("policy") for row in result],
                         ["privacy-acknowledgment", "sensitive-decline", "required-single-option", None])
        self.assertEqual(host.consent_answer(APPLICANT, notice, [(SETUP, STANDING)])["status"], "unresolved")
        changed = {**notice, "policy_url": policy_url + "/updated"}
        self.assertEqual(host.consent_answer(APPLICANT, changed, [(SETUP, content)])["status"], "unresolved")
        self.assert_review_only_calls(model)

    def test_required_only_checkbox_and_radio_options_fill_without_evidence_in_both_modes(self):
        notice = field("f1", "Acknowledge/Confirm", "checkbox", context="Read the Personal Information Protection Notice.")
        radio = field("f2", "Required confirmation", "radio", ["Confirm"])
        group = {**field("f3", "Application agreement", "checkbox", ["I acknowledge"]), "multiple": True}
        optional = {**notice, "id": "f4", "required": False}
        unsupported = {**notice, "id": "f5", "unsupported": True}
        alternatives = field("f6", "Do you consent to biometric data processing?", "radio", ["Yes", "No"])
        source = lambda _: ([(SETUP, STANDING)], [], {}, "Approved.pdf")
        for automatic in (False, True):
            with self.subTest(automatic=automatic):
                payload = {**request(notice, radio, group, optional, unsupported, alternatives), "use_codex": False}
                if automatic:
                    payload["pilot"] = {"attempt": "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000",
                                        "phase": "local", "remaining_ms": 7500}
                    payload["binding"]["request_id"] = payload["pilot"]["attempt"].split(":")[0]
                model, trace = Mock(), Mock()
                results = host.preview(payload, source, model, trace_preview=trace, index=Mock())['answers']
                self.assertEqual([row["value"] for row in results[:3]], ["checked", "Confirm", ["I acknowledge"]])
                self.assertTrue(all(row["policy"] == "required-single-option" and not row["evidence"] for row in results[:3]))
                self.assertTrue(all(row.get("policy") != "required-single-option" for row in results[3:]))
                self.assertTrue(all(row["value"] is None for row in results[3:5]))
                model.assert_not_called()

    def test_remembered_employment_answer_generalizes_only_for_that_employer(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        memory = host.PilotStore(Path(directory) / "memory.sqlite3")
        path = Path(directory) / SETUP
        path.write_text(STANDING, encoding="utf-8")
        first = request(field("f1", "Have you ever worked for our company?", "select", ["Yes", "No"]))
        first["posting"]["employer"] = "Atria Health and Research Institute"
        with patch.object(host.applicant_sources, "resolve", return_value={"setup": str(path)}):
            host.save_reviewed_answer({**first, "value": "No"}, Path(directory), memory)
        content = path.read_text(encoding="utf-8")
        model = Mock()
        loader = lambda _: ([(SETUP, content)], [], {}, "Approved.pdf")
        later = request(field("f1", "Are you currently an Atria employee?", "radio", ["Yes", "No"]))
        later["posting"]["employer"] = "Atria Health and Research Institute"
        self.assertEqual(host.preview(later, loader, model, memory_store=memory)["answers"][0]["value"], "No")
        first["posting"]["employer"] = "Another Employer"
        self.assertEqual(host.preview(first, loader, model, memory_store=memory)["answers"][0]["value"], "No")
        self.assert_review_only_calls(model)

    def test_sqlite_keyword_reuse_preserves_qualifiers_and_posting_scope(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        memory = host.PilotStore(directory / "memory.sqlite3")
        saved = field("f1", "What is your current job title?")
        payload = request(saved)
        with patch.object(host.applicant_sources, "resolve"):
            receipt = host.save_reviewed_answer({**payload, "value": "Staff Engineer"}, directory, memory)
        self.assertEqual(receipt["memory_kind"], "structured")
        model = Mock()
        new_form = request(field("f1", "Please enter your current role."),
                           field("f2", "Please enter your former role."),
                           field("f3", "Please enter your current role.", context="At the hiring employer"))
        new_form["posting"]["url"] = new_form["posting"]["url"].replace("/123", "/124")
        new_form["use_codex"] = False
        answers = host.preview(new_form, snapshot, model, memory_store=memory)["answers"]
        self.assertEqual([row["value"] for row in answers], ["Staff Engineer", None, None])
        self.assertIn("Keyword match", answers[0]["evidence"][0])
        stored, = memory.remembered_answers(APPLICANT, "structured")
        memory = host.PilotStore(directory / "scoped.sqlite3")
        memory.remember_answer(APPLICANT, "structured", host.decisions.question_key(stored["field"]), "posting",
                               {**stored, "scope": "posting", "platform": "greenhouse",
                                "tenant": "example", "requisition": "123"}, host.memory_keywords(saved))
        self.assertIsNone(host.preview(new_form, snapshot, model, memory_store=memory)["answers"][0]["value"])
        model.assert_not_called()

    def test_employment_tier_two_draft_requires_retrieved_evidence_for_this_employer(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        memory = host.PilotStore(directory / "memory.sqlite3")
        remembered = request(field("f1", "Have you previously worked for Acme?", "radio", ["Yes", "No"]))
        remembered["posting"]["employer"] = "Acme"
        with patch.object(host.applicant_sources, "resolve"):
            host.save_reviewed_answer({**remembered, "value": "No"}, directory, memory)
        field_data = field("f1", "Have you previously worked for Beacon?", "radio", ["Yes", "No"])
        payload = request(field_data)
        payload["posting"]["employer"] = "Beacon"
        attempt = "b74f87bc-59ad-49cf-a6c5-9361e3bbb19b:1796507808333"
        payload["trace_attempt"] = attempt
        payload["binding"]["request_id"] = attempt.split(":")[0]
        evidence = [{"id": "Resume.pdf:4", "text": "Staff Software Engineer — Beacon | 2020–2023"},
                    {"id": "Resume.pdf:8", "text": "I previously worked for Acme."}]
        source = lambda _: ([(SETUP, STANDING)], evidence, {}, "Approved.pdf")
        index = Mock()
        index.search.return_value = ({"f1": [
            {"source": row["id"], "match_type": "evidence_match", "score": .9} for row in evidence]}, "ready")
        trace = Mock()
        model = Mock(return_value=[{"id": "f1", "value": "Yes", "evidence": ["e1"]}])
        options = dict(memory_store=memory, index=index, trace_preview=trace, matching_rules=Mock(return_value=[]))
        result = host.preview(payload, source, model, **options)
        self.assertEqual((result["answers"][0]["status"], result["answers"][0]["value"]), ("draft", "Yes"), result["answers"][0])
        self.assertEqual(result["answers"][0]["evidence"], ["Resume.pdf:4"])
        self.assertEqual(trace.call_args.args[4]["f1"]["route_tier"], 2)
        self.assertTrue(trace.call_args.args[4]["f1"]["model_participated"])
        auto = {**payload, "pilot": {"phase": "draft", "attempt": attempt, "remaining_ms": 7500}}
        auto_model = Mock(return_value={"answers": model.return_value,
                                       "usage": {"model": "gpt-6-luna", "uncached": 1000, "cached": 0, "output": 40}})
        auto_answer = host.preview(auto, source, auto_model, claim_model=Mock(return_value=True), **options)["answers"][0]
        self.assertEqual((auto_answer["status"], auto_answer["value"], auto_answer.get("source_bound")),
                         ("draft", "Yes", True), auto_answer)
        model.return_value = [{"id": "f1", "value": "No", "evidence": ["e1"]}]
        result = host.preview(payload, source, model, **options)
        self.assertEqual(result["answers"][0]["value"], "No")
        evidence.pop(0)
        model.reset_mock()
        result = host.preview(payload, source, model, **options)
        self.assertEqual(result["answers"][0]["status"], "confirmed")
        self.assertEqual(trace.call_args.args[4]["f1"]["route_tier"], 2)
        model.assert_not_called()

    def test_employee_referral_answer_is_reused_on_later_postings_without_a_company_name(self):
        question = "Were you referred by a current employee of the company?"
        choices = ["Yes", "No"]
        field_data = {**field("f1", question, "select", choices), "choice_key": "employee-referral"}
        payload = request(field_data)
        payload["posting"]["employer"] = ""
        directory = self.enterContext(tempfile.TemporaryDirectory())
        memory = host.PilotStore(Path(directory) / "memory.sqlite3")
        workspace = Path(directory)
        setup = workspace / SETUP
        setup.write_text(STANDING, encoding="utf-8")
        progress = workspace / PROGRESS
        progress.write_text("# Queue progress\n", encoding="utf-8")
        with patch.object(host.applicant_sources, "resolve", return_value={"setup": str(setup)}):
            result = host.save_reviewed_answer({**payload, "value": "No"}, Path(directory), memory)
        self.assertEqual(result["scope"], "applicant", "a saved answer is context for every application")
        self.assertEqual(result["memory_kind"], "structured")
        self.assertEqual(setup.read_text(encoding="utf-8"), STANDING)
        progress_text = progress.read_text(encoding="utf-8")
        model = Mock()
        loader = lambda _: ([(SETUP, STANDING), (PROGRESS, progress_text)], [], {}, "Approved.pdf")
        payload["fields"] = [{**field_data, "type": "text", "choices": [], "unsupported": True}]
        payload["observed_choices"] = {"f1": choices}
        self.assertEqual(host.preview(payload, loader, model, memory_store=memory)["answers"][0]["value"], "No")
        payload["posting"]["url"] = payload["posting"]["url"].replace("123", "124")
        self.assertEqual(host.preview(payload, loader, model, memory_store=memory)["answers"][0]["value"], "No")
        model.assert_not_called()

    def test_model_skips_optional_question_when_evidence_does_not_support_an_answer(self):
        optional = {**field("f1", "What else would you like us to know?"), "required": False}
        model = Mock(return_value=[{"id": "f1", "value": None, "evidence": []}])
        result = host.preview(request(optional), snapshot, model)
        self.assertEqual((result["answers"][0]["status"], result["answers"][0]["value"]), ("skipped", None))

    def test_optional_compensation_invitation_uses_saved_range(self):
        sources = [(SETUP, STANDING + "| Desired compensation | $170,000 – $230,000 |\n")]
        contacts = {"residence": ("Example City", "TX", "Texas", "Profile.md:12")}
        question = "If you have a target compensation range in mind, please share it here. A range is welcome."
        fields = [{**field("f1", question, "textarea"), "required": False},
                  {**field("f2", question, "textarea", context="CAD hourly"), "required": False}]
        model = Mock()
        result = host.preview(request(*fields), lambda _: (sources, [], contacts, "Approved.pdf"), model)
        self.assertEqual([answer["value"] for answer in result["answers"]], ["$170,000–$230,000", None])
        self.assert_review_only_calls(model)

    def test_hosted_postings_use_scope_and_native_choice_values(self):
        experience = field("f1", "How many years of Python experience do you have?", "number")
        tools = {**field("f2", "Which have you used?", "checkbox", ["Python", "SQL"]), "multiple": True}
        agreement = {**field("f3", "Privacy terms", "checkbox", ["Agree", "Allow marketing"]), "multiple": True}
        req = request(experience, tools, agreement)
        posting_id = "b74f87bc-59ad-49cf-a6c5-9361e3bbb19b"
        for domain, suffix, platform in [("jobs.ashbyhq.com", "application", "ashby"), ("jobs.eu.lever.co", "apply", "lever")]:
            req["posting"]["url"] = f"https://{domain}/example.org/{posting_id}/{suffix}"
            model = Mock(return_value=[{"id": "f1", "value": "4", "evidence": ["e1"]},
                                       {"id": "f2", "value": ["Python", "SQL"], "evidence": ["e1"]}])
            result = host.preview(req, snapshot, model)
            self.assertEqual(model.call_args.args[0]["platform"], platform)
            self.assertEqual([answer["value"] for answer in result["answers"]], ["4", ["Python", "SQL"], ["Agree"]])
        req["posting"]["url"] = f"https://jobs.ashbyhq.com.example.org/example/{posting_id}/application"
        with self.assertRaises(ValueError):
            host.validate_request(req)

    def test_shipped_genai_draft_receives_ownership_and_release_together(self):
        resume = Path("Approved.pdf")
        evidence = host.professional_lines(resume, "- Owned the orchestration layer for an LLM agent\n"
                                            "from internal builds through production launch.\n"
                                            "- Maintained infrastructure for another project.\n"
                                            "Email hidden@example.test\n", False)
        evidence += [{"id": f"Profile:{index}", "text": "Maintain deployment tooling for Engineer roles."}
                     for index in range(20)]

        def draft(posting, fields, supplied):
            owned = next(row for row in supplied if row["source"] == "Approved.pdf:1")
            self.assertIn("through production launch", owned["text"])
            self.assertTrue(all("hidden@example.test" not in row["text"] for row in supplied))
            return [{"id": fields[0]["id"], "value": "I owned the LLM agent orchestration layer through launch.",
                     "evidence": [owned["id"]]}]

        question = field("f1", "Describe one GenAI system you personally built and shipped", "textarea")
        result = host.preview(request(question), lambda _: ([(SETUP, STANDING)], evidence, {}, resume.name), draft)
        self.assertEqual(result["answers"][0]["status"], "draft")
        self.assertEqual(result["answers"][0]["evidence"], ["Approved.pdf:1"])

    def test_missing_email_goes_to_codex_for_review_only(self):
        model = Mock()
        result = host.preview(request(field("f1", "Email address")), snapshot, model)
        self.assertEqual(result["answers"][0]["status"], "unresolved")
        self.assertIsNone(result["answers"][0]["value"])
        self.assert_review_only_calls(model)

    def test_confirmed_requisition_decision_overrides_standing_default(self):
        question = field("f1", SPONSORSHIP, "select", ["Yes", "No"])
        key_fields = {key: question[key] for key in ("question", "choices", "context")}
        decision = {"applicant": APPLICANT, "status": "confirmed", "scope": "posting", "field": key_fields,
                    "tenant": "example", "requisition": "123", "answer": "Yes"}
        sources = [(SETUP, STANDING), (PROGRESS, "```application-decision\n" + json.dumps(decision) + "\n```\n")]
        posting = {"tenant": "example", "requisition": "123", "employer": "Example"}
        answer, _ = host.known_answer(APPLICANT, sources, posting, question)
        self.assertEqual(answer, "Yes")

    def test_packs_remaining_fields_in_one_call_and_checks_citations(self):
        model = Mock(return_value=[{"id": "f2", "value": "I maintained deployment tooling.", "evidence": ["e1"]},
                                   {"id": "f3", "value": "Unsupported answer", "evidence": ["foreign-id"]}])
        result = host.preview(request(field("f1", SPONSORSHIP, "radio", ["Yes", "No"]),
                                      field("f2", "Why this role?"), field("f3", "What would you contribute?")), snapshot, model)
        self.assertEqual(result["model_calls"], 1)
        self.assertEqual([row["status"] for row in result["answers"]], ["confirmed", "draft", "unresolved"])
        self.assertEqual(result["answers"][1]["evidence"], ["Profile:2"])
        self.assertEqual([row["id"] for row in model.call_args.args[1]], ["f2", "f3"])

    def test_batches_supported_optional_drafts_after_required_fields(self):
        optional = {**field("f1", "What would you contribute?"), "required": False}
        required = field("f2", "Why this role?")
        model = Mock(return_value=[{"id": identity, "value": "I maintained deployment tooling.", "evidence": ["e1"]}
                                   for identity in ("f1", "f2")])
        result = host.preview(request(optional, required), snapshot, model)
        self.assertEqual([row["id"] for row in model.call_args.args[1]], ["f2", "f1"])
        self.assertEqual([row["status"] for row in result["answers"]], ["draft", "draft"])
        self.assertEqual(result["model_calls"], 1)

    def test_saved_numeric_answer_and_required_only_portfolio_fallback(self):
        number = field("f1", "Years of Python", "number")
        decision = {"applicant": APPLICANT, "status": "confirmed", "scope": "applicant", "answer": "4",
                    "field": {key: number[key] for key in ("question", "choices", "context")}}
        note = "```application-decision\n" + json.dumps(decision) + "\n```\n"
        model = Mock()
        result = host.preview(request(number, field("f2", "Portfolio URL"),
                                      {**field("f3", "Website"), "required": False},
                                      field("f4", "GitHub Profile", "url")),
                              lambda _: ([(SETUP, note)], [], {}, "Approved.pdf"), model)
        self.assertEqual([row["value"] for row in result["answers"]], ["4", "N/A", None, None])
        self.assert_review_only_calls(model)

    def test_optional_decline_requires_saved_applicant_preference(self):
        optional = {**field("f1", "Veteran Status"), "required": False, "unsupported": True, "choice_key": "veteran_status"}
        preference = "- **Voluntary self-identification.** Use the available decline option when there is no matching or permitted answer."
        model = Mock()
        result = host.preview(request(optional), lambda _: ([(SETUP, preference)], [], {}, "Approved.pdf"), model)
        self.assertEqual(result["answers"][0]["status"], "confirmed")
        self.assertIn("I don't wish to answer", result["answers"][0]["lookup"]["match"])
        self.assertEqual(host.preview(request(optional), snapshot, model)["answers"][0]["status"], "skipped")
        required = {**optional, "required": True}
        self.assertEqual(host.preview(request(required), snapshot, model)["answers"][0]["status"], "manual")
        self.assert_review_only_calls(model)

    def test_saved_reviewed_correction_replaces_prior_answer_and_reuses_only_matching_fields(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / SETUP
            memory = host.PilotStore(Path(directory) / "memory.sqlite3")
            original = "---\ntype: application\nupdated: 2000-01-01\n---\n\n" + STANDING + "| Gender | Male |\n"
            path.write_bytes(original.replace("\n", "\r\n").encode("utf-8"))
            gender = {**field("f1", "Gender", "select", ["Male", "Female", "Decline to self identify"]),
                      "choice_key": "gender", "required": False}
            with patch.object(host.applicant_sources, "resolve", return_value={"setup": str(path)}):
                for value in ("Decline to self identify", "Female"):
                    host.save_reviewed_answer({**request(gender), "value": value}, Path(directory), memory)
            content = path.read_text(encoding="utf-8")
            self.assertEqual(content, original)
            entries = memory.remembered_answers(APPLICANT, "structured", ["gender"])
            self.assertEqual([row["answer"] for row in entries], ["Female"])
            self.assertIn(b"\r\n", path.read_bytes())
            model = Mock()
            loader = lambda _: ([(path, content)], [], {}, "Approved.pdf")
            live = {**gender, "type": "text", "choices": [], "unsupported": True}
            result = host.preview(request(live), loader, model, memory_store=memory)["answers"][0]
            self.assertEqual(result["value"], "Female")
            self.assertEqual(result["choices"], gender["choices"])
            changed = host.preview(request({**live, "context": "A different question definition"}), loader, model, memory_store=memory)
            self.assertIsNone(changed["answers"][0]["value"])
            self.assert_review_only_calls(model)

    def test_voluntary_answers_use_specific_saved_facts_when_they_cover_the_question(self):
        sources = [(SETUP, STANDING + "| Gender | Male |\n| Veteran | No |\n| Race / ethnicity | Asian |\n")]
        model = Mock()
        fields = [{**field(f"f{index}", question), "choice_key": key, "required": False, "unsupported": True}
                  for index, key, question in [(1, "gender", "Gender"), (2, "veteran_status", "Veteran Status"),
                                               (3, "hispanic_ethnicity", "Are you Hispanic/Latino?")]]
        result = host.preview(request(*fields), lambda _: (sources, [], {}, "Approved.pdf"), model)
        self.assertEqual([row["value"] for row in result["answers"]], ["Male", "No", None])
        self.assertIn("I am not a protected veteran", result["answers"][1]["lookup"]["match"])
        self.assert_review_only_calls(model)

    def test_education_and_optional_survey_corrections_reuse_available_choices(self):
        school = {**field("f1", "School"), "required": False, "choice_key": "education-school"}
        survey = {**field("f2", "How would you describe your gender identity?", "select", ["Example option", "Decline"]),
                  "required": False, "choice_key": "optional-survey"}
        discipline = {**field("f3", "Discipline"), "required": False, "choice_key": "education-discipline"}
        directory = self.enterContext(tempfile.TemporaryDirectory())
        memory = host.PilotStore(Path(directory) / "memory.sqlite3")
        path = Path(directory) / SETUP
        path.write_text(STANDING, encoding="utf-8")
        with patch.object(host.applicant_sources, "resolve", return_value={"setup": str(path)}):
            host.save_reviewed_answer({**request(school), "value": "Example University"}, Path(directory), memory)
            host.save_reviewed_answer({**request(survey), "value": "Decline"}, Path(directory), memory)
            host.save_reviewed_answer({**request(discipline), "value": "Computer Science"}, Path(directory), memory)
        contents = path.read_text(encoding="utf-8")
        model = Mock()
        loader = lambda _: ([(SETUP, contents)], [], {}, "Approved.pdf")
        school = {**school, "unsupported": True}
        survey = {**survey, "type": "text", "unsupported": True, "choices": []}
        payload = {**request(school, survey, {**discipline, "unsupported": True}),
                   "observed_choices": {"f2": ["Decline", "Example option"]}}
        education, demographic, subject = host.preview(payload, loader, model, memory_store=memory)["answers"]
        self.assertEqual(education["lookup"], {"query": "Example University", "match": ["Example University"], "exact": True, "school": True})
        self.assertEqual(subject["lookup"], {"query": "Computer Science", "match": ["Computer Science"], "exact": True})
        self.assertEqual(demographic["value"], "Decline")
        payload["observed_choices"]["f2"].append("Another option")
        self.assertEqual(host.preview(payload, loader, model, memory_store=memory)["answers"][1]["value"], "Decline")
        payload["observed_choices"]["f2"].remove("Decline")
        self.assertEqual(host.preview(payload, loader, model, memory_store=memory)["answers"][1]["value"], "Example option")
        self.assertIsNone(host.preview(request(survey), loader, model, memory_store=memory)["answers"][0]["value"])
        model.assert_not_called()

    def test_disability_correction_is_remembered_only_for_matching_scope(self):
        choices = ["Yes, I have or have previously had a disability", "No, I have never had a disability", "I do not want to answer"]
        question = {**field("f1", "Disability Status", "select", choices,
                            "Voluntary Self-Identification of Disability (Form CC-305)"),
                    "required": False, "choice_key": "disability_status"}
        directory = self.enterContext(tempfile.TemporaryDirectory())
        memory = host.PilotStore(Path(directory) / "memory.sqlite3")
        path = Path(directory) / SETUP
        path.write_text(STANDING, encoding="utf-8")
        with patch.object(host.applicant_sources, "resolve", return_value={"setup": str(path)}):
            host.save_reviewed_answer({**request(question), "value": choices[0]}, Path(directory), memory)
        content = path.read_text(encoding="utf-8")
        model = Mock()
        source = lambda _: ([(SETUP, content)], [], {}, "Approved.pdf")
        widget = {**question, "type": "text", "choices": [], "unsupported": True}
        remembered = host.preview(request(widget), source, model, memory_store=memory)["answers"][0]
        self.assertEqual(remembered["value"], choices[0])
        self.assertEqual(remembered["choices"], choices)
        revised_choices = [*choices, "Another answer"]
        revised = host.preview({**request(widget), "observed_choices": {"f1": revised_choices}}, source, model, memory_store=memory)["answers"][0]
        self.assertEqual(revised["choices"], revised_choices)
        self.assertEqual(revised["value"], "No, I have never had a disability")
        same = host.preview({**request(widget), "observed_choices": {"f1": list(reversed(choices))}}, source, model, memory_store=memory)["answers"][0]
        self.assertEqual(same["value"], choices[0])
        changed = host.preview(request({**widget, "context": "Current disability only"}), source, model, memory_store=memory)["answers"][0]
        self.assertIsNone(changed["value"])
        self.assert_review_only_calls(model)

    def test_race_widget_maps_explicit_saved_answer_to_live_label(self):
        contents = STANDING + "| Race / ethnicity | Asian |\n"
        widget = {**field("f1", "Please identify your race"), "required": False, "unsupported": True, "choice_key": "race"}
        payload = {**request(widget), "observed_choices": {"f1": ["Asian", "White", "Decline to Self Identify"]}}
        result = host.preview(payload, lambda _: ([(SETUP, contents)], [], {}, "Approved.pdf"), Mock())
        self.assertEqual(result["answers"][0]["value"], "Asian")

    def test_nimble_gravity_style_required_fields_resolve_with_one_draft_call(self):
        sources = [(SETUP, STANDING + "| Currently authorized to work lawfully in the United States | Yes |\n"
                    "| Desired compensation | $170,000 – $230,000 |\n")]
        evidence = [{"id": "Approved.pdf:17", "text": "Owned the reasoning loop and function calling for LLM agents through production launch."}]
        residence = ("Example City", "TX", "Texas", "Profile.md (confirmed residence)")
        opening = "Describe one GenAI system you personally built and shipped"
        work = "Are you legally authorized to work in your country of residence?"
        combo = {**field("f3", work), "unsupported": True, "choice_key": "question_123"}
        schema = {"id": 123, "questions": [{"label": work, "required": True, "fields": [
            {"name": "question_123", "type": "multi_value_single_select", "values": [{"label": "Yes"}, {"label": "No"}]}]}]}
        model = Mock(return_value=[{"id": "f1", "value": "I built the agent reasoning loop and delivered it through launch.",
                                   "evidence": ["e1"]}])
        result = host.preview(request(field("f1", opening, "textarea"), field("f2", "Salary expectation"), combo),
                              lambda _: (sources, evidence, {"residence": residence}, "Approved.pdf"), model,
                              questions_loader=Mock(return_value=schema))
        self.assertEqual([(a["status"], a["value"]) for a in result["answers"]], [
            ("draft", model.return_value[0]["value"]), ("confirmed", "$170,000–$230,000"), ("confirmed", "Yes")])
        self.assertEqual(result["answers"][2]["choices"], ["Yes", "No"])
        self.assertEqual([row["id"] for row in model.call_args.args[1]], ["f1"])

    def test_salary_uses_late_advertised_range_or_saved_range_for_incomplete_descriptions(self):
        sources = [(SETUP, "| Desired compensation | $170,000–$230,000 |")]
        residence = ("Example City", "TX", "Texas", "Profile.md")
        model = Mock()
        req = request(field("f1", "Salary expectation"))
        req["posting"].update(description="Responsibilities and experience. " * 100
                              + " U.S. annual base salary range: $140,000–$160,000.", description_complete=True)
        source_loader = lambda _: (sources, [], {"residence": residence}, "Approved.pdf")
        full = host.preview(req, source_loader, model)["answers"][0]
        self.assertEqual(full["value"], "$160,000")
        req["posting"].update(description=req["posting"]["description"][:2400], description_complete=False)
        clipped = host.preview(req, source_loader, model)["answers"][0]
        self.assertEqual((clipped["status"], clipped["value"]), ("confirmed", "$170,000–$230,000"))
        model.assert_not_called()

    def test_private_and_foreign_data_are_filtered(self):
        lines = host.professional_lines(Path("Applicant.md"), "## Personal Information\n555 Secret Street\n"
                                                                          "## Work Experience\nMaintained deployment tooling.\n"
                                                                          "Email hidden@example.test\n", True)
        self.assertEqual([line["text"] for line in lines], ["Maintained deployment tooling."])
        untrusted = request(field("f1", "Why this role?"))
        untrusted["posting"]["url"] = "https://job-boards.greenhouse.io.example.test/example/jobs/123"
        with self.assertRaises(ValueError):
            host.preview(untrusted, Mock())

    def test_native_protocol_round_trip(self):
        stream = io.BytesIO()
        host.write_message(stream, {"message_id": "test-1", "operation": "invalid"})
        process = subprocess.run([sys.executable, "-B", str(Path(host.__file__))], input=stream.getvalue(),
                                 capture_output=True, check=True, timeout=10)
        reply = host.read_message(io.BytesIO(process.stdout))
        self.assertEqual(reply["message_id"], "test-1")
        self.assertFalse(reply["ok"])

    def test_native_preview_progress_depends_on_the_stages_that_actually_run(self):
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(field("f1", "Why this role?", "textarea")), "trace_attempt": attempt,
                   "operation": "preview", "report_progress": True}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        index = Mock()
        index.search.return_value = ({}, "ready")
        original = host.preview

        def preview_fixture(message, usage_store, report_progress):
            return original(message, source_loader=snapshot, trace_preview=Mock(), index=index,
                            matching_rules=lambda *_: [], record_prompt=Mock(), report_progress=report_progress)

        expected = ["loading-context", "classifying", "matching-answers", "searching-evidence"]
        drafted = [{"id": "f1", "value": None, "evidence": [], "discretionary": False}]
        with patch.object(host, "preview", side_effect=preview_fixture), patch.object(host, "execute_codex", return_value=drafted) as model:
            for enabled in (False, True):
                stream, output = io.BytesIO(), io.BytesIO()
                host.write_message(stream, {**payload, "message_id": "fixture", "use_codex": enabled})
                stream.seek(0)
                host.serve(stream, output)
                output.seek(0)
                events = []
                while (message := host.read_message(output)) is not None:
                    events.append(message)
                self.assertTrue(all(event["message_id"] == "fixture" for event in events))
                self.assertTrue(events[-1]["ok"])
                self.assertTrue(all(event["event"] == "preview-progress" for event in events[:-1]))
                expected_stages = expected + (["waiting-for-codex", "drafting", "validating-drafts"] if enabled else [])
                self.assertEqual([event["stage"] for event in events[:-1]], expected_stages)
            model.assert_called_once()

    def test_approved_resume_chunks_are_limited_to_the_linked_pdf_and_resume_field(self):
        resume = field("f1", "Resume/CV", "file")
        cover = field("f2", "Cover Letter", "file")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "Approved.pdf"
            pdf = b"%PDF-1.5\n" + b"0" * host.RESUME_CHUNK + b"\n%%EOF"
            path.write_bytes(pdf)
            links = {"resume": str(path), "resume_bytes": len(pdf), "resume_mtime_ns": path.stat().st_mtime_ns}
            result = host.preview(request(resume, cover), snapshot, Mock())
            self.assertEqual([row["status"] for row in result["answers"]], ["attachment", "manual"])
            base = {**request(resume), "filename": "Approved.pdf", "offset": 0}
            with patch.object(host.applicant_sources, "resolve", return_value=links):
                first = host.approved_resume_chunk(base, Path(directory))
                last = host.approved_resume_chunk({**base, "offset": host.RESUME_CHUNK, "revision": first["revision"]}, Path(directory))
                self.assertEqual(b64decode(first["chunk"]) + b64decode(last["chunk"]), pdf)
                self.assertEqual(first["sha256"], host.sha256(pdf).hexdigest())
                for invalid in ({**base, "filename": "Other.pdf"}, {**base, "fields": [cover]},
                                {**base, "offset": host.RESUME_CHUNK, "revision": "changed"}):
                    with self.assertRaises(ValueError):
                        host.approved_resume_chunk(invalid, Path(directory))

    def test_native_version_reads_only_the_local_extension_manifest(self):
        stream, output = io.BytesIO(), io.BytesIO()
        host.write_message(stream, {"message_id": "test-version", "operation": "extension-version", "path": "ignored"})
        stream.seek(0)
        host.serve(stream, output)
        output.seek(0)
        expected = json.loads((host.HERE / "extension" / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(host.read_message(output), {"message_id": "test-version", "ok": True, "version": expected["version"]})

    def test_history_completes_while_companion_requests_wait_in_both_other_lanes(self):
        stream, output = io.BytesIO(), io.BytesIO()
        ids = {"receipt"}
        for operation, count in (("applicants", 18), ("queue-load", 12)):
            for number in range(count):
                identity = f"{operation}-{number}"
                ids.add(identity)
                host.write_message(stream, {"message_id": identity, "operation": operation})
        host.write_message(stream, {"message_id": "receipt", "operation": "application-history",
                                    "history_action": "RecordReceipt"})
        stream.seek(0)

        release, recorded = Event(), Event()
        original_write = host.write_message

        def blocked(*_):
            if not release.wait(10):
                raise TimeoutError("Companion test did not release the worker")
            return []

        def capture(target, reply):
            original_write(target, reply)
            if reply["message_id"] == "receipt" and reply["ok"]:
                recorded.set()

        with (patch.object(host.applicant_sources, "discover", side_effect=blocked),
              patch.object(host.STORE, "load_queue", side_effect=blocked),
              patch.object(host, "application_history", return_value={"history": {"status": "submitted"}}),
              patch.object(host, "write_message", side_effect=capture), ThreadPoolExecutor(max_workers=1) as runner):
            serving = runner.submit(host.serve, stream, output)
            try:
                self.assertTrue(recorded.wait(4), "Receipt was delayed by unrelated requests")
            finally:
                release.set()
            serving.result(timeout=5)
        output.seek(0)
        replies = {}
        while (reply := host.read_message(output)) is not None:
            self.assertNotIn(reply["message_id"], replies)
            replies[reply["message_id"]] = reply
        self.assertEqual(set(replies), ids)
        self.assertTrue(all(item["ok"] for item in replies.values()))

    @unittest.skipUnless(sys.platform == "win32" and (host.HERE / "host-build" / "manifest.json").is_file(),
                         "Build the Windows native launcher to test its persistent pipe.")
    def test_native_launcher_replies_with_input_open(self):
        manifest = json.loads((host.HERE / "host-build" / "manifest.json").read_text(encoding="utf-8"))
        command = [manifest["path"], manifest["allowed_origins"][0]]
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child, \
             ThreadPoolExecutor(max_workers=1) as reader:
            try:
                for message_id in ("first", "second"):
                    host.write_message(child.stdin, {"operation": "invalid", "message_id": message_id})
                    reply = reader.submit(host.read_message, child.stdout).result(timeout=10)
                    self.assertEqual(reply["message_id"], message_id)
                    self.assertFalse(reply["ok"])
            except TimeoutError:
                self.fail("The launcher buffered its response until native stdin closed.")
            finally:
                child.stdin.close()
                try:
                    child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill()


class RememberRouteTests(unittest.TestCase):
    def test_remembered_voluntary_selection_is_marked_for_safe_form_refresh(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        options = ["Asian", "White", "Decline To Self Identify"]
        field_shape = {**field("f1", "Please identify your race", "select", options),
                       "choice_key": "race", "required": False}
        with patch.object(host.applicant_sources, "resolve"):
            host.save_reviewed_answer({**request(field_shape), "value": options[0]}, directory, store)
        picker = {**field_shape, "unsupported": True, "type": "text", "choices": []}
        model = Mock()
        [confirmed] = host.preview({**request(picker), "observed_choices": {"f1": options}},
                                   snapshot, model, memory_store=store)["answers"]
        self.assertEqual((confirmed["status"], confirmed["value"]), ("confirmed", options[0]))
        self.assertTrue(confirmed["confirmed_voluntary_selection"])
        [changed] = host.preview({**request(picker), "observed_choices": {"f1": [*options, "Another choice"]}},
                                 snapshot, model, memory_store=store)["answers"]
        self.assertEqual(changed["value"], options[0])
        self.assertTrue(changed["confirmed_voluntary_selection"])

    def test_identity_pickers_reuse_confirmed_choices_across_question_labels(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        pairs = (("How would you describe your gender identity?", "Gender Identity", "Option A"),
                 ("How would you describe your racial/ethnic background?", "Race/Ethnicity", "Option B"),
                 ("How would you describe your sexual orientation?", "Sexual Orientation", "Option C"),
                 ("Pronouns", "Pronoun", "Option D"))
        model = Mock()
        with patch.object(host.applicant_sources, "resolve"):
            for old, new, value in pairs:
                with self.subTest(question=new):
                    saved = {**field("f1", old), "required": False,
                             "choice_key": "identity-survey" if new == "Pronoun" else "optional-survey"}
                    host.save_reviewed_answer({**request(saved), "value": [value]}, directory, store)
                    live = {**field("f1", new), "unsupported": True, "choice_key": "identity-survey"}
                    payload = {**request(live), "observed_choices": {"f1": ["Decline", value]}}
                    answer = host.preview(payload, snapshot, model, memory_store=store)["answers"][0]
                    self.assertEqual((answer["status"], answer["value"]), ("confirmed", value))
                    self.assertTrue(answer["confirmed_voluntary_selection"])
                    payload["observed_choices"]["f1"] = ["Different choice", "Decline"]
                    self.assertEqual(host.preview(payload, snapshot, model, memory_store=store)["answers"][0]["value"], "Decline")
        model.assert_not_called()

    def test_remember_ashby_residence_region_from_a_bound_trace(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        region = {**field("f1", "Which state, province, or region do you currently live in?"),
                  "choice_key": "ashby-current-location", "unsupported": True}
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(region), "trace_attempt": attempt, "use_codex": False}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        payload["posting"]["url"] = "https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application"
        index = Mock()
        index.search.return_value = ({}, "ready")
        options = {"source_loader": snapshot, "model": Mock(), "memory_store": store, "index": index,
                   "trace_preview": store.trace_preview, "matching_rules": lambda *_: []}
        self.assertIsNone(host.preview(payload, **options)["answers"][0]["value"])
        value = "Example City, Texas, United States"
        with patch.object(host.applicant_sources, "resolve"):
            saved = host.save_reviewed_answer({**payload, "fields": [{**region, "unsupported": False}], "value": value},
                                              directory, store)
        self.assertEqual((saved["memory_kind"], saved["scope"]), ("structured", "applicant"))
        payload["posting"]["url"] = payload["posting"]["url"].replace("/example/", "/another/")
        answer = host.preview(payload, **options)["answers"][0]
        self.assertEqual(answer["value"], value)
        self.assertEqual(answer["lookup"], {"query": value, "match": [value], "exact": True})

    def test_remember_ashby_current_location_as_a_tier_one_answer(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        location = {**field("f1", "Location"), "choice_key": "ashby-current-location"}
        payload = request(location)
        payload["posting"]["url"] = "https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application"
        value = "Example City, Texas, United States"
        with patch.object(host.applicant_sources, "resolve"):
            saved = host.save_reviewed_answer({**payload, "value": value}, directory, store)
        self.assertEqual((saved["memory_kind"], saved["scope"]), ("structured", "applicant"))
        payload["fields"] = [{**location, "unsupported": True}]
        answer = host.preview(payload, snapshot, Mock(), memory_store=store)["answers"][0]
        self.assertEqual(answer["value"], value)
        self.assertEqual(answer["lookup"], {"query": value, "match": [value], "exact": True})

    def test_ashby_country_and_optional_eeo_choices_remember_separately(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        country = {**field("f1", "From which country will you work?", context="Please select CITY and COUNTRY from the options"),
                   "choice_key": "ashby-current-location"}
        race = {**field("f2", "Race", "radio", ["Example label", "Decline to self-identify"], "Employer definitions"),
                "choice_key": "ashby-eeo-survey", "required": False}
        role = field("f3", "What best describes your experience operating high-scale production systems?", "radio",
                     ["Moderate scale", "High throughput"])
        payload = request(country, race, role)
        payload["posting"]["url"] = "https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application"
        payload["use_codex"] = False
        with patch.object(host.applicant_sources, "resolve"):
            for question, answer, scope in [(country, "United States", "applicant"), (race, "Decline to self-identify", "applicant")]:
                saved = host.save_reviewed_answer({**payload, "fields": [question], "value": answer}, directory, store)
                self.assertEqual((saved["memory_kind"], saved["scope"]), ("structured", scope))
            attempt = "f4916a72-0996-49c8-abbc-7eff35a8afb1:1760000000000"
            role_request = {**payload, "fields": [role], "trace_attempt": attempt,
                            "binding": {**payload["binding"], "request_id": attempt.split(":")[0]}}
            store.trace_preview(attempt, "single", "r1", {"f3": role}, {"f3": {"route_tier": 2}}, {})
            saved = host.save_reviewed_answer({**role_request, "value": "High throughput"}, directory, store)
            self.assertEqual(saved["memory_kind"], "semantic")
        payload["fields"][0] = {**country, "unsupported": True}
        answers = host.preview(payload, snapshot, Mock(), memory_store=store)["answers"]
        self.assertEqual([answer["value"] for answer in answers[:2]], ["United States", "Decline to self-identify"])
        payload["posting"]["url"] = payload["posting"]["url"].replace("abcdef12", "abcdef13")
        self.assertEqual(host.preview(payload, snapshot, Mock(), memory_store=store)["answers"][0]["value"], "United States")

    def test_answers_saved_on_one_posting_are_reused_at_a_different_company(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        salary = field("f1", "What are your salary expectations for this role?")
        relocate = field("f2", "Would you be willing to relocate to Boston, MA?", "select", ["Yes", "No"])
        referred = field("f3", "If you were referred by a current employee, what is the employee's full name?")
        payload = {**request(salary, relocate, referred), "use_codex": False}
        payload["posting"]["url"] = "https://job-boards.greenhouse.io/firstco/jobs/111"
        with patch.object(host.applicant_sources, "resolve"):
            for question, value in ((salary, "$150,000"), (relocate, "Yes"), (referred, "Jordan Example")):
                saved = host.save_reviewed_answer({**payload, "fields": [question], "value": value}, directory, store)
                self.assertEqual(saved["scope"], "posting" if question is referred else "applicant")
        with store.transaction() as db:
            scopes = {row["field_key"]: row["scope_type"] for row in db.execute(
                "SELECT field_key, scope_type FROM confirmed_answers WHERE active = 1")}
        self.assertEqual(scopes, {"salary_expectation": "global", "relocation": "global"})
        payload["posting"].update(url="https://jobs.ashbyhq.com/otherco/abcdef12-aaaa-bbbb-cccc-0123456789ab/application",
                                  employer="Other Company")
        answers = {item["id"]: item["value"] for item in host.preview(payload, snapshot, Mock(), memory_store=store)["answers"]}
        self.assertEqual(answers["f1"], "$150,000")
        self.assertEqual(answers["f2"], "Yes")
        self.assertIsNone(answers["f3"], "an employee's name is never reused at another company")

    def test_remember_compound_work_authorization_preserves_the_selected_label_and_scope(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        screening = field("f1", "Are you currently authorized to work in the United States on a full-time basis "
                          "without the need for sponsorship now or in the future?", "radio",
                          ["Yes", "No - I would need sponsorship"])
        payload = request(screening)
        payload["posting"]["url"] = "https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application"
        chosen = screening["choices"][1]
        with patch.object(host.applicant_sources, "resolve"):
            saved = host.save_reviewed_answer({**payload, "value": chosen}, directory, store)
        self.assertEqual((saved["memory_kind"], saved["scope"]), ("structured", "applicant"))
        self.assertEqual(host.preview(payload, snapshot, Mock(), memory_store=store)["answers"][0]["value"], chosen)
        payload["posting"]["url"] = payload["posting"]["url"].replace("/example/", "/another/")
        self.assertEqual(host.preview(payload, snapshot, Mock(), memory_store=store)["answers"][0]["value"], chosen,
                         "work authorization is the same fact at every employer")

    def test_remember_preferred_first_name_as_a_separate_tier_one_preference(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        preference = field("f1", "Preferred First Name")
        first_name = field("f2", "First Name")
        model, trace = Mock(), Mock()
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        payload = {**request(preference), "trace_attempt": attempt, "use_codex": False}
        payload["binding"]["request_id"] = attempt.split(":")[0]
        store.trace_preview(attempt, "single", "r1", {"f1": preference}, {"f1": {"route_tier": 2}}, {})
        with patch.object(host.applicant_sources, "resolve"):
            saved = host.save_reviewed_answer({**payload, "value": "Sam"}, directory, store)
        self.assertEqual((saved["memory_kind"], saved["scope"]), ("structured", "applicant"))
        payload["fields"].append(first_name)
        payload["posting"]["url"] = payload["posting"]["url"].replace("/123", "/124")
        result = host.preview(payload, snapshot, model, memory_store=store, trace_preview=trace,
                              matching_rules=lambda *_: [])
        self.assertEqual([row["value"] for row in result["answers"]], ["Sam", None])
        classified = trace.call_args.args[4]["f1"]
        self.assertEqual((classified["field_key"], classified["route_tier"]), ("preferred_first_name", 1))
        model.assert_not_called()

    def test_voluntary_survey_chips_save_to_sqlite_and_referral_answer_is_posting_scoped(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        survey = {**field("f1", "How would you describe your racial/ethnic background?"),
                  "required": False, "choice_key": "optional-survey"}
        referral = {**field("f2", "If you were referred by a current employee, what is the employee's full name?"),
                    "required": False}
        with patch.object(host.applicant_sources, "resolve", return_value={}):
            saved = host.save_reviewed_answer({**request(survey), "value": ["Example category", "Other"]}, directory, store)
            scoped = host.save_reviewed_answer({**request(referral), "value": "Example Employee"}, directory, store)
        self.assertEqual(saved["memory_kind"], "structured")
        self.assertEqual(store.memory_records(APPLICANT, saved["memory_id"])[0]["payload"]["answer"],
                         ["Example category", "Other"])
        self.assertEqual(scoped["scope"], "posting")
        self.assertEqual(scoped["memory_kind"], "structured")
        self.assertEqual(host.preview(request(referral), snapshot, Mock(), memory_store=store)["answers"][0]["value"],
                         "Example Employee")
        another = request(referral)
        another["posting"]["url"] = another["posting"]["url"].replace("/123", "/124")
        self.assertIsNone(host.preview(another, snapshot, Mock(), memory_store=store)["answers"][0]["value"])

    def test_greenhouse_demographic_section_questions_are_optional_surveys(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        questions = {"f1": ("I identify my gender identity as:", ["Female", "Male", "Non-binary", "Other", "Prefer not to disclose"]),
                     "f2": ("I identify my race or ethnicity as:", ["Asian or Asian American", "Black or African American",
                                                                    "Two or More Races", "Prefer not to disclose"]),
                     "f3": ("Do you identify as LGBTQ+?", ["Yes", "No", "Prefer not to disclose"]),
                     "f4": ("Do you identify as a person with a disability?", ["Yes", "No", "Prefer not to disclose"]),
                     "f5": ("Are you a veteran/have you served in the military?", ["Yes", "No", "Prefer not to disclose"])}
        fields = [{**field(identity, question), "required": False, "unsupported": True, "choice_key": "demographic-survey"}
                  for identity, (question, _) in questions.items()]
        payload = {**request(*fields), "observed_choices": {identity: choices for identity, (_, choices) in questions.items()}}
        host.validate_request(payload)
        self.assertTrue(all(host.optional_survey({**row, "choices": questions[row["id"]][1]}) for row in fields))
        self.assertFalse(host.optional_survey({**fields[0], "required": True}))
        with patch.object(host.applicant_sources, "resolve", return_value={}):
            saved = host.save_reviewed_answer({**request({**fields[2], "unsupported": False, "type": "select",
                                                         "choices": questions["f3"][1]}), "value": "No"}, directory, store)
        self.assertEqual(saved["memory_kind"], "structured")
        answers = {row["id"]: row for row in host.preview(payload, snapshot, Mock(), memory_store=store)["answers"]}
        self.assertEqual((answers["f3"]["status"], answers["f3"]["value"]), ("confirmed", "No"))
        for identity in ("f1", "f2", "f4", "f5"):
            self.assertIn(answers[identity]["value"], [None, *questions[identity][1]], identity)
        setup = (SETUP, "## Application Answers\n| Race / ethnicity | Asian |\n| Gender | Male |\n| Disability | No |\n"
                        "| Veteran | No |\n- **Voluntary self-identification.** Use the available decline option when there "
                        "is no matching or permitted answer.\n")
        picked = {identity: host.demographic_answer({**row, "choices": questions[identity][1]}, setup)["value"]
                  for identity, row in zip(questions, fields)}
        self.assertEqual(picked, {"f1": "Male", "f2": "Asian or Asian American", "f3": "Prefer not to disclose",
                                  "f4": "No", "f5": "No"})
        self.assertIsNone(host.demographic_answer({**fields[1], "choices": ["Asian Indian", "Asian or Asian American"]},
                                                  (SETUP, "| Race / ethnicity | Asian |\n")))

    def test_required_greenhouse_demographic_questions_use_saved_self_identification(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        questions = {
            "f1": ("Gender", ["Female", "Male", "I don't wish to answer"]),
            "f2": ("Are you Hispanic/Latinx?", ["Yes", "No", "I don't wish to answer"]),
            "f3": ("Are you a protected veteran?", [
                "I identify as one or more of the above categories of “protected veteran”",
                "I do not fall into one of the above categories of “protected veteran”",
                "I previously served in the military (US), but none of the above apply to me.", "I don't wish to answer"]),
            "f4": ("Do you have a disability?", ["Yes, I have a disability", "No, I don’t have a disability", "I don't wish to answer"]),
            "f5": ("What are your personal pronouns?", ["He/Him", "She/Her", "They/Them"]),
            "f6": ("Which community do you belong to?", ["One", "Two", "I don't wish to answer"]),
        }
        fields = [{**field(identity, question), "unsupported": True, "choice_key": "demographic-survey"}
                  for identity, (question, _) in questions.items()]
        earlier = {**field("f1", "Are you Hispanic/Latino?", "select", ["Yes", "No", "Decline To Self Identify"]),
                   "choice_key": "hispanic_ethnicity", "required": False}
        setup = ("## Application Answers\n| Gender | Male |\n| Disability | No |\n| Veteran | No |\n"
                 "| Preferred pronouns when required | He/Him |\n- **Voluntary self-identification.** Use the available "
                 "decline option when there is no matching or permitted answer.\n")
        loader = lambda _: ([(SETUP, setup)], [], {}, "Approved.pdf")
        with patch.object(host.applicant_sources, "resolve", return_value={}):
            host.save_reviewed_answer({**request(earlier), "value": "No"}, directory, store)
        payload = {**request(*fields), "use_codex": False,
                   "observed_choices": {identity: choices for identity, (_, choices) in questions.items()}}
        host.validate_request(payload)
        answers = {row["id"]: row for row in host.preview(payload, loader, Mock(), memory_store=store)["answers"]}
        self.assertEqual({identity: answers[identity]["value"] for identity in questions}, {
            "f1": "Male", "f2": "No", "f3": questions["f3"][1][1], "f4": "No, I don’t have a disability",
            "f5": "He/Him", "f6": "I don't wish to answer"})
        self.assertEqual(answers["f6"]["status"], "confirmed", "a required question is never auto-declined")
        with patch.object(host.applicant_sources, "resolve", return_value={}):
            saved = host.save_reviewed_answer({**request({**fields[5], "unsupported": False, "type": "select",
                                                         "choices": questions["f6"][1]}), "value": "Two"}, directory, store)
        self.assertEqual((saved["memory_kind"], saved["scope"]), ("structured", "applicant"))
        answers = {row["id"]: row for row in host.preview(payload, loader, Mock(), memory_store=store)["answers"]}
        self.assertEqual(answers["f6"]["value"], "Two")

    def test_required_agreement_boxes_follow_the_standing_preference(self):
        questions = [("f1", "By checking this box, I consent to Example collecting my demographic survey responses.", True),
                     ("f2", "I confirm the information in this application is true.", True),
                     ("f3", "I agree to let Example keep my data for future opportunities.", False),
                     ("f4", "I consent to biometric data collection.", True),
                     ("f5", "I agree to receive text messages about this role.", True),
                     ("f6", "I require an accommodation.", True),
                     ("f7", "I agree to the optional terms.", False)]
        fields = [{**field(identity, question, "checkbox"), "required": required} for identity, question, required in questions]
        payload = {**request(*fields), "use_codex": False}
        preference = ("- **Required application agreements.** For my authorized applications, use the affirmative option "
                      "(check the box, Agree, or Yes) for required terms.\n")
        for content, ticked in ((STANDING + preference, {"f1", "f2"}), (STANDING, set())):
            loader = lambda _, content=content: ([(SETUP, content)], [], {}, "Approved.pdf")
            answers = host.preview(payload, loader, Mock())["answers"]
            self.assertEqual({row["id"] for row in answers if row.get("policy") == "required-agreement"}, ticked)
            self.assertTrue(all(row["value"] == "checked" for row in answers if row["id"] in ticked))

    def test_ashby_checkbox_groups_remember_visible_options(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        source = {**field("f1", "How did you hear about us?", "checkbox", ["Company Website", "LinkedIn", "Other"]),
                  "required": False, "multiple": True, "choice_key": "ashby-discovery-checkboxes"}
        survey = {**field("f2", "Which ethnicity(ies) do you identify with? Please select all that apply.",
                          "checkbox", ["Example category", "Decline to specify"]),
                  "required": False, "multiple": True, "choice_key": "optional-survey"}
        payload = request(source, survey)
        payload["posting"]["url"] = "https://jobs.ashbyhq.com/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/application"
        model = Mock()
        with patch.object(host.applicant_sources, "resolve"):
            for question, selections, scope in [(source, ["LinkedIn", "Other"], "applicant"),
                                                (survey, ["Example category"], "applicant")]:
                saved = host.save_reviewed_answer({**payload, "fields": [question], "value": selections}, directory, store)
                self.assertEqual((saved["memory_kind"], saved["scope"]), ("structured", scope))
                with self.assertRaises(host.RememberAnswerError):
                    host.save_reviewed_answer({**payload, "fields": [question], "value": ["Unlisted"]}, directory, store)
        answers = host.preview(payload, snapshot, model, memory_store=store)["answers"]
        self.assertEqual([answer["value"] for answer in answers], [["LinkedIn", "Other"], ["Example category"]])
        payload["posting"]["url"] = payload["posting"]["url"].replace("abcdef12", "abcdef13")
        answers = host.preview(payload, snapshot, model, memory_store=store)["answers"]
        self.assertEqual(answers[0]["value"], ["LinkedIn", "Other"])
        model.assert_not_called()

    def test_remember_uses_recorded_tier_for_narrative_and_choice_fields(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "memory.sqlite3")
        question = field("f1", "How do you use AI in daily work?", "textarea")
        choice = field("f2", "Have you previously worked in e-learning?", "select", ["Yes", "No"])
        demographic = {**field("f3", "Are you Hispanic/Latino?", "select", ["Yes", "No"]),
                       "choice_key": "hispanic_ethnicity", "required": False}
        attempt = "abcdef12-aaaa-bbbb-cccc-0123456789ab:1780000000000"
        fields = {item["id"]: item for item in (question, choice, demographic)}
        store.trace_preview(attempt, "single", "r1", fields,
                            {"f1": {"route_tier": 1}, "f2": {"route_tier": 2}, "f3": {"route_tier": 1}}, {})
        index = host.EvidenceIndex(store)
        index.model = Mock()
        index.model.passage_embed.return_value = [[1.0] * 384]
        with patch.object(host.applicant_sources, "resolve", return_value={}):
            saved = []
            for item, value in ((question, "I review generated tests before merging."), (choice, "Yes"), (demographic, "No")):
                payload = {**request(item), "value": value, "trace_attempt": attempt}
                payload["binding"]["request_id"] = attempt.split(":")[0]
                saved.append(host.save_reviewed_answer(payload, directory, store, index))
        self.assertEqual([row["memory_kind"] for row in saved], ["structured", "semantic", "structured"])
        self.assertTrue(saved[1]["indexed"])
        self.assertIn(saved[1]["evidence"], store.read_answer_embeddings(APPLICANT))
        index.model.passage_embed.assert_called_once_with([choice["question"] + "\nYes"], batch_size=32)
        self.assertEqual(host.classify(demographic)["category"], "DEMOGRAPHICS")
        self.assertTrue(store.remembered_answers(APPLICANT, "structured", ["hispanic"]))
        self.assertEqual([row["answer"] for row in store.remembered_answers(APPLICANT, "semantic")], ["Yes"])
        paraphrase = field("f1", "Have you worked in the ed-tech industry?", "radio", ["Yes", "No"])
        preview = {**request(paraphrase), "trace_attempt": attempt}
        preview["binding"]["request_id"] = attempt.split(":")[0]
        recalled = Mock()
        recalled.search.return_value = ({"f1": [{"source": saved[1]["evidence"], "match_type": "evidence_match",
                                                  "score": .95}]}, "ready")
        def model(_, fields, evidence):
            match = next(row for row in evidence if row["source"] == saved[1]["evidence"])
            self.assertEqual(fields[0]["permitted_memory"], [match["id"]])
            self.assertEqual(match["text"], choice["question"] + "\nYes")
            return [{"id": "f1", "value": "Yes", "evidence": [match["id"]]}]
        result = host.preview(preview, snapshot, model, index=recalled, memory_store=store,
                              matching_rules=lambda *_: [], trace_preview=Mock())
        self.assertEqual(result["answers"][0]["value"], "Yes")
        self.assertEqual(recalled.search.call_args.args[2][0]["answer_type"], "choice")


class ScraperNativeTests(unittest.TestCase):
    def test_scoped_classification_requires_explicit_send_in_both_categories(self):
        from platform_client import Companion

        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        store = host.PilotStore(directory / "pilot.sqlite3")
        companion = Companion(store)
        binding = companion.bind(APPLICANT, "https://example.org", "workspace", 1, "device")
        companion.bind(APPLICANT, "https://example.org", "workspace", 1, "complex-device", category="complex")
        identity = {"applicant": APPLICANT, "scope": binding["scope"]}
        hosted_url = "https://job-boards.greenhouse.io/example/jobs/123"
        cases = [("simple", hosted_url, "one-page", hosted_url),
                 ("manual", "https://careers.example.org/jobs/456", "complex", None)]

        with patch.object(host, "STORE", store):
            for job_id, url, category, canonical in cases:
                with self.subTest(category=category):
                    job = {"id": job_id, "title": "Engineer", "company": "Example", "applyUrl": url,
                           "sourceUrl": f"https://jobright.ai/jobs/info/{job_id}"}
                    host.scrape_request({"operation": "scrape-upsert", "job": job, **identity})
                    result = host.scrape_request({"operation": "scrape-classify", "id": job_id,
                                                  "applyUrl": url, "category": category, "canonical": canonical,
                                                  "reason": "Checked", **identity})
                    self.assertEqual(result["job"]["category"], category)
                    queue = companion.status(APPLICANT, category)
                    self.assertEqual(queue["stats"]["pending"], 0)
                    sent = companion.handle({"operation": "platform-retry", "jobIds": [job_id],
                                             "applicant": APPLICANT, "scope": queue["scope"], "category": category})
                    self.assertEqual(sent["accepted"], 1)
                    self.assertEqual(companion.status(APPLICANT, category)["stats"]["pending"], 1)

    def test_native_scraper_handoff_works_across_connections(self):
        workspace = Path(self.enterContext(tempfile.TemporaryDirectory()))
        path = workspace / "pilot.sqlite3"
        (workspace / SETUP).touch()
        url = "https://jobs.lever.co/example/abcdef12-aaaa-bbbb-cccc-0123456789ab/apply"
        job = {"id": "job123", "title": "Engineer", "company": "Example", "applyUrl": url,
               "sourceUrl": "https://jobright.ai/jobs/info/job123"}

        def call(operation, **args):
            stream, output = io.BytesIO(), io.BytesIO()
            host.write_message(stream, {"message_id": "scraper-test", "operation": operation, **args})
            stream.seek(0)
            with patch.object(host, "STORE", host.PilotStore(path)), patch.object(host, "WORKSPACE", workspace):
                host.serve(stream, output)
            output.seek(0)
            reply = host.read_message(output)
            self.assertEqual(reply["message_id"], "scraper-test")
            return reply

        collected = call("scrape-upsert", job=job)
        self.assertTrue(collected["ok"], collected)
        self.assertEqual(collected["job"]["category"], "checking")
        classified = call("scrape-classify", id=job["id"], applyUrl=url, category="one-page",
                          reason="verified-form", canonical=url)
        self.assertTrue(classified["ok"], classified)
        self.assertEqual(call("scrape-list")["jobs"], [classified["job"]])
        self.assertFalse(call("scrape-handoff-add", applicant="Unknown Person", jobIds=[job["id"]])["ok"])
        self.assertEqual(call("scrape-handoff-add", applicant=APPLICANT, jobIds=[job["id"]])["accepted"], 1)
        pending, = call("scrape-handoff-list", applicant=APPLICANT)["jobs"]
        self.assertEqual(pending["canonical"], url)
        self.assertEqual((pending["title"], pending["company"]), ("Engineer", "Example"))
        self.assertEqual(call("scrape-handoff-ack", applicant=APPLICANT, ids=[pending["id"]])["acknowledged"], 1)
        self.assertEqual(call("scrape-handoff-list", applicant=APPLICANT)["jobs"], [])


class ConfigurePlatformTests(unittest.TestCase):
    def pair(self, argv):
        with patch.object(host.applicant_sources, "discover", return_value=["A"]), \
             patch("platform_client.Companion") as companion_cls, \
             patch("platform_client.WindowsCredentials"), \
             patch("builtins.input", side_effect=["https://example.org", "space", "7", "device"]), \
             patch("getpass.getpass", return_value="secret"):
            host.configure_platform(argv)
            return companion_cls.return_value

    def test_pair_defaults_to_the_one_page_category(self):
        companion = self.pair(["pair", "A"])
        self.assertEqual(companion.bind.call_args.kwargs["category"], "one-page")

    def test_pair_accepts_an_explicit_complex_category(self):
        companion = self.pair(["pair", "A", "--category", "complex"])
        self.assertEqual(companion.bind.call_args.kwargs["category"], "complex")

    def test_pair_rejects_an_unknown_category(self):
        with patch.object(host.applicant_sources, "discover", return_value=["A"]), self.assertRaises(SystemExit):
            host.configure_platform(["pair", "A", "--category", "not-a-category"])


if __name__ == "__main__":
    unittest.main()

