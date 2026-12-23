"""Loopback dashboard for applicant setup and the durable queue."""

from html import escape
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from http.cookies import SimpleCookie
import json
from pathlib import Path
from secrets import token_urlsafe
from threading import Lock, Thread
from time import monotonic
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import uuid4

import applicant_sources
import onboarding
import screening
from classification import OFFICE_PREFERENCE, WORK_ARRANGEMENT_TOPICS, classify, normalize, normalize_label
from draft_rules import (ALL_PROFILES, CUSTOM_TOPIC, CUSTOM_TOPIC_ACTIONS, DEFAULT_DRAFT_RULE, DEFAULT_DRAFT_RULE_MAX_LENGTH, custom_topic_allowed, privacy_rule,
                         custom_topic_answer, custom_topic_matches, custom_topic_phrases, office_rule_choices, rule_allowed,
                         rule_topics, work_arrangement_answer)
from question_topics import question_key as learned_question_key
import trace_view as views


ROOT = Path(__file__).parent
ASSETS = {
    "/dashboard.css": (ROOT / "dashboard.css", "text/css; charset=utf-8"),
    "/dashboard.js": (ROOT / "dashboard.js", "text/javascript; charset=utf-8"),
    "/offerpath.css": (ROOT / "extension/offerpath.css", "text/css; charset=utf-8"),
    "/fonts/Inter-latin.woff2": (ROOT / "extension/fonts/Inter-latin.woff2", "font/woff2"),
    "/icons/auto-bid-48.png": (ROOT / "extension/icons/auto-bid-48.png", "image/png"),
}


class Dashboard:
    def __init__(self, workspace, store, snapshot):
        self.workspace = workspace
        self.store = store
        self.snapshot = snapshot
        self.lock = Lock()
        self.handoffs = {}
        self.sessions = {}
        self.drafts = {}
        dashboard = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                return

            def response(self, body="", status=HTTPStatus.OK, **headers):
                body = body.encode("utf-8") if isinstance(body, str) else body
                self.send_response(status)
                self.send_header("Content-Type", headers.pop("Content_Type", "text/html; charset=utf-8"))
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                # Chrome sends a null Origin on form POSTs from no-referrer documents.
                self.send_header("Referrer-Policy", "same-origin" if status != HTTPStatus.SEE_OTHER else "no-referrer")
                self.send_header("Content-Security-Policy",
                                 "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; "
                                 "font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
                self.send_header("X-Content-Type-Options", "nosniff")
                for name, value in headers.items():
                    self.send_header(name.replace("_", "-"), value)
                self.end_headers()
                self.wfile.write(body)

            def allowed_host(self):
                return self.headers.get("Host") == dashboard.address

            def session(self):
                cookies = SimpleCookie(self.headers.get("Cookie", ""))
                cookie = cookies.get(dashboard.cookie_name)
                if cookie:
                    with dashboard.lock:
                        now = monotonic()
                        if dashboard.sessions.get(cookie.value, 0) > now:
                            dashboard.sessions[cookie.value] = now + 1800
                            return cookie.value
                return None

            def do_GET(self):
                if not self.allowed_host():
                    return self.response("Forbidden", HTTPStatus.FORBIDDEN)
                target = urlsplit(self.path)
                if target.path == "/open":
                    key = parse_qs(target.query).get("handoff", [""])[0]
                    with dashboard.lock:
                        expiry, destination = dashboard.handoffs.pop(key, (0, "/"))
                        if expiry <= monotonic():
                            return self.response("Open the dashboard from the side panel.", HTTPStatus.FORBIDDEN)
                        session = token_urlsafe(32)
                        dashboard.sessions[session] = monotonic() + 1800
                    return self.response(status=HTTPStatus.SEE_OTHER, Location=destination,
                                         Set_Cookie=f"{dashboard.cookie_name}={session}; HttpOnly; SameSite=Lax; Path=/")
                if self.session():
                    if target.path == "/api/dashboard-version":
                        return self.response(dashboard.store.dashboard_version(), Content_Type="text/plain; charset=utf-8")
                    if asset := ASSETS.get(target.path):
                        path, media_type = asset
                        return self.response(path.read_bytes(), Content_Type=media_type)
                    if target.path in {"/", "/attempt"}:
                        params = {key: values[0] for key, values in parse_qs(target.query, keep_blank_values=True).items()}
                        return self.response(dashboard.render(params))
                return self.response("Open the dashboard from the side panel.", HTTPStatus.FORBIDDEN)

            def do_POST(self):
                session = self.session()
                if not self.allowed_host() or not session or self.headers.get("Origin") != dashboard.origin:
                    message = "Forbidden"
                    if self.allowed_host() and self.path.startswith("/rules/"):
                        message = views.layout(
                            '<p role="alert">The request was blocked. Reopen the dashboard from OfferPath and try again.</p>',
                            "rules", "Rules")
                    return self.response(message, HTTPStatus.FORBIDDEN)
                try:
                    count = int(self.headers.get("Content-Length", 0))
                    if not 0 < count <= 16000:
                        raise ValueError("Invalid request size.")
                    data = {key: values[0] for key, values in
                            parse_qs(self.rfile.read(count).decode("utf-8"), keep_blank_values=True).items()}
                    with dashboard.lock:
                        if self.path == "/applicants/preview":
                            draft = onboarding.preview(workspace, data)
                            token = token_urlsafe(24)
                            dashboard.drafts[token] = (session, monotonic() + 300, draft)
                            paths = "".join(f"<li>{escape(path)}</li>" for path in draft["paths"])
                            return self.response(dashboard.page(
                                f'<h2>Confirm applicant setup</h2><ul>{paths}</ul>'
                                f'<form action="/applicants/commit" method="post">'
                                f'<input type="hidden" name="draft" value="{token}">'
                                '<button>Confirm applicant</button></form>'))
                        if self.path == "/applicants/commit":
                            token = data.get("draft", "")
                            owner, expiry, draft = dashboard.drafts.get(token, (None, 0, None))
                            if owner != session or expiry <= monotonic() or not draft or "mode" not in draft:
                                raise ValueError("Preview the applicant again before saving.")
                            onboarding.commit(workspace, draft)
                            del dashboard.drafts[token]
                            return self.response(status=HTTPStatus.SEE_OTHER, Location="/?view=applicants")
                        if self.path == "/rules/draft-basis-check":
                            state = data.get("state")
                            if state not in {"active", "disabled"}:
                                raise ValueError("Choose Active or Disabled for the draft basis check.")
                            dashboard.store.set_draft_basis_check(state == "active")
                            return self.response(status=HTTPStatus.SEE_OTHER, Location="/?view=rules#draft-basis-check")
                        if self.path == "/rules/preview":
                            draft = dashboard.rule_preview(data)
                            token = token_urlsafe(24)
                            dashboard.drafts[token] = (session, monotonic() + 300, draft)
                            impact = draft["impact"]
                            effects = ('<p>This instruction applies across the workspace when no custom rule matches.</p>'
                                       if draft.get("edit") == "default" else
                                       f'<p>Fixes {impact["fixes"]} · Changes {impact["changes"]} · Breaks {impact["breaks"]}'
                                       f' · Needs a draft {impact["needs_model"]}</p>')
                            if "matches" in draft:
                                found = "".join(f"<li>{escape(question)} → {escape(outcome)}</li>"
                                                for question, outcome in draft["matches"])
                                effects += (f"<h3>Past questions this topic matches</h3><ul>{found}</ul>" if found else
                                            "<p>No past questions match these phrases yet. The rule still applies to new "
                                            "questions that contain them.</p>")
                            save_label = f'Save new version (v{int(draft["version"]) + 1})' if draft.get("edit") else 'Save rule'
                            return self.response(views.layout(
                                f'<section class="panel form-panel"><h2>Confirm rule</h2>'
                                f'<p>{escape(draft.get("topic_title") or draft["label"] or draft["field_key"].replace("_", " "))}'
                                f' · {escape(views.RULE_ACTIONS[draft["action"]])} · {escape(views.assigned_to(draft["name"]))}</p>'
                                f'{effects}'
                                f'<form action="/rules/commit" method="post">'
                                f'<input type="hidden" name="draft" value="{token}"><div class="actions">'
                                f'<button class="primary" type="submit">{save_label}</button>'
                                f'<a class="quiet" href="{views.url(view="rules", edit=draft.get("edit"), id=draft.get("attempt"), field=draft.get("selection"), new=None if draft.get("edit") or draft.get("attempt") else 1)}">Back to editor</a></div></form>'
                                f'<div class="answer">{escape(draft["instruction"] if draft["action"] == "compose" else draft["value"])}</div></section>',
                                "rules", "Rules"))
                        if self.path == "/rules/commit":
                            token = data.get("draft", "")
                            owner, expiry, draft = dashboard.drafts.get(token, (None, 0, None))
                            if owner != session or expiry <= monotonic() or not draft or "impact" not in draft:
                                raise ValueError("Preview the rule again before saving.")
                            draft = dashboard.rule_preview(draft)
                            if draft["impact"].get("breaks"):
                                raise ValueError("This rule would break previously resolved required fields.")
                            if draft.get("edit") == "default":
                                version = dashboard.store.save_default_rule(draft["instruction"], int(draft["version"]))
                            else:
                                saved = dashboard.store.save_rule(*(draft[key] for key in
                                    ("name", "field_key", "label", "widget", "action", "instruction", "value")),
                                    edit_id=draft.get("edit"), expected_version=int(draft["version"]) if draft.get("edit") else None,
                                    custom_topic=tuple(draft["custom_topic"]) if draft.get("custom_topic") else None)
                                version = saved["version"]
                            del dashboard.drafts[token]
                            return self.response(status=HTTPStatus.SEE_OTHER, Location=f"/?view=rules&saved={version}")
                        if self.path in {"/trace/review", "/trace/test", "/memory/alias"}:
                            job, row = dashboard.selected(data.get("attempt"), data.get("selection"))
                            if not row:
                                raise ValueError("The selected field is no longer available.")
                            attempt = job["attempt_id"]
                            if self.path == "/memory/alias":
                                field = row["extract"]
                                action = data.get("action")
                                key = data.get("map_key" if action == "map" else "proposal", "").strip()
                                alias = normalize_label(field["question"], field.get("context", ""))
                                dashboard.store.learn_answer_alias(job["applicant"], alias, key, action)
                                location = f'/?id={attempt}&field={row["key"]}'
                            elif self.path == "/trace/review":
                                dashboard.store.review(attempt, row["revision"], row["phase"], row["field_id"],
                                                       data.get("decision"))
                                location = f'/?id={attempt}&field={row["key"]}'
                            else:
                                status = data.get("expected")
                                if status not in {"confirmed", "draft", "attachment", "unresolved", "manual", "skipped"}:
                                    raise ValueError("Select an expected resolution status.")
                                dashboard.store.save_case(job["applicant"], row["extract"], {"status": status})
                                location = "/?view=evaluations"
                            return self.response(status=HTTPStatus.SEE_OTHER, Location=location)
                        if self.path == "/evaluations/run":
                            return self.response(dashboard.render({"view": "evaluations"}, checked=True))
                    return self.response("Unknown action", HTTPStatus.NOT_FOUND)
                except (OSError, ValueError) as error:
                    return self.response(dashboard.render({}, f"<p role='alert'>{escape(str(error))}</p>"),
                                         HTTPStatus.BAD_REQUEST)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.address = f"127.0.0.1:{self.server.server_port}"
        self.cookie_name = f"offerpath_{self.server.server_port}"
        self.origin = f"http://{self.address}"
        Thread(target=self.server.serve_forever, daemon=True).start()

    def open_url(self, attempt=None, *, latest=False):
        if latest and attempt:
            attempts = self.store.attempts()
            source = next((row for row in attempts if row["attempt_id"] == attempt), None)
            if source:
                attempt = next(row["attempt_id"] for row in attempts
                               if row["applicant"] == source["applicant"] and row["posting_url"] == source["posting_url"])
        now = monotonic()
        with self.lock:
            self.handoffs = {key: entry for key, entry in self.handoffs.items() if entry[0] > now}
            self.sessions = {key: expiry for key, expiry in self.sessions.items() if expiry > now}
            self.drafts = {key: draft for key, draft in self.drafts.items() if draft[1] > now}
            key = token_urlsafe(32)
            destination = "/?" + urlencode({"id": attempt}) if attempt else "/"
            self.handoffs[key] = (now + 30, destination)
        return f"{self.origin}/open?handoff={key}"

    def selected(self, attempt_id, selection):
        job = next((row for row in self.store.attempts() if row["attempt_id"] == attempt_id), None)
        row = next((row for row in views.observations(self.store, attempt_id) if row["key"] == selection), None) if job else None
        return job, row

    def rule_applicants(self):
        return sorted(set(applicant_sources.discover(self.workspace)) | {job["applicant"] for job in self.store.attempts()},
                      key=str.casefold)

    def assignment(self, data, existing):
        """Who a rule applies to: every profile unless one applicant is chosen."""
        name = data.get("name") or (existing["applicant"] if existing else ALL_PROFILES)
        if name != ALL_PROFILES and not (existing and name == existing["applicant"]) and name not in self.rule_applicants():
            raise ValueError("Select who this rule applies to.")
        return name

    def render(self, params, message="", checked=False):
        view = params.get("view", "applications")
        attempt_id, selection = params.get("id"), params.get("field")
        if view == "rules" and params.get("question"):
            attempt_id, _, selection = params["question"].partition("/")
        job, row = self.selected(attempt_id, selection) if view in {"rules", "evaluations"} and attempt_id else (None, None)
        if view == "applicants":
            return self.page(message)
        if view == "questions":
            return views.layout(views.questions_view(self.store, params), view, "Questions", message=message)
        if view == "memory":
            return views.layout(views.memory_view(self.store, params), view, "Answer Memory", message=message)
        if view == "rules":
            editor = ""
            saved_version = params.get("saved", "")
            if saved_version.isdecimal() and len(saved_version) <= 8:
                message = f'<p class="panel" role="status">Rule saved as version {escape(saved_version)}.</p>'
            edit_id = params.get("edit")
            if edit_id == "default":
                rule = self.store.latest_default_rule() or {"instruction": DEFAULT_DRAFT_RULE, "version": 0}
                editor = views.default_rule_editor(rule)
            elif edit_id:
                rule = self.store.latest_rule(edit_id)
                if rule:
                    controls = (f'<input type="hidden" name="edit" value="{escape(rule["rule_id"])}">'
                                f'<input type="hidden" name="version" value="{rule["version"]}">')
                    topics = self.topics()
                    if custom := next((row for row in self.store.custom_topics(rule["applicant"])
                                       if row["topic_id"] == rule["field_key"]), None):
                        rule = {**rule, "topic_label": custom["label"], "phrases": "\n".join(custom["phrases"])}
                    if rule["trigger_label"]:
                        editor = views.rule_editor(f'Edit rule for {rule["trigger_label"]}', self.rule_applicants(),
                                                   controls, rule, fixed_scope="Exact question")
                    elif rule["field_key"] in topics:
                        editor = views.topic_rule_editor(topics, self.rule_applicants(), rule, controls)
                else:
                    message = "This rule is no longer available."
            elif row or params.get("new") == "1" or params.get("question"):
                topics = self.topics()
                draft, controls, example = {}, "", ""
                if row:
                    field = row["extract"]
                    topic = classify(field)["field_key"] or row.get("classify", {}).get("field_key")
                    draft = {"field_key": topic if topic in topics else "",
                             "action": ("random_choice" if topic == OFFICE_PREFERENCE
                                        else "fixed_answer" if topic in WORK_ARRANGEMENT_TOPICS else "compose")}
                    if topic not in topics:
                        # A question outside every topic starts a custom topic in the applicant's words.
                        draft.update(field_key="__custom", action="fixed_answer", phrases=field["question"])
                    controls = views.field_inputs(job["attempt_id"], row["key"])
                    example = field["question"]
                editor = views.topic_rule_editor(topics, self.rule_applicants(), draft, controls, example)
            return views.layout(editor + views.rules_view(self.store), view, "Rules", message=message)
        if view == "evaluations":
            form = ""
            if row:
                choices = ("confirmed", "draft", "attachment", "unresolved", "manual", "skipped")
                recorded = row.get("resolve", {}).get("status")
                options = "".join(f'<option value="{status}" {"selected" if status == recorded else ""}>'
                                  f'{views.LABELS.get(status, status)}</option>' for status in choices)
                form = (f'<section class="panel form-panel"><h2>{escape(row["extract"]["question"])}</h2>'
                        f'<form action="/trace/test" method="post">{views.field_inputs(job["attempt_id"], row["key"])}'
                        f'<label>Expected resolution <select name="expected">{options}</select></label>'
                        '<button class="primary">Save test case</button></form></section>')
            content = views.evaluations_view(self.store, self.workspace / "auto_bid" / "data" / "reports", checked)
            return views.layout(form + content, view, "Evaluations", message=message)
        people = applicant_sources.discover(self.workspace)
        # Initialize the schema ahead of the read-only version query on the first open.
        self.store.attempts()
        version = escape(self.store.dashboard_version())
        live = (f'<span hidden data-dashboard-version="{version}"></span>'
                '<p id="dashboard-changed" class="panel" hidden>New attempt data is available. '
                '<button type="button" id="refresh-dashboard">Refresh trace</button></p>')
        return views.layout(live + views.applications(self.store, people, params), "applications", "Answer Trace",
                            "Inspect how each application answer was matched, generated, and verified.", message)

    def page(self, message=""):
        people = [onboarding.readiness(name, self.workspace, self.snapshot)
                  for name in applicant_sources.discover(self.workspace)]
        items = "".join(f'<li><strong>{escape(person["name"])}</strong> · '
                        f'{escape(" ".join(person["setup_issues"]) or "Ready")}</li>' for person in people)
        content = f"""<section class="panel form-panel"><h2>Applicant readiness</h2><ul>{items}</ul></section>
<section class="panel form-panel"><h2>Add an applicant</h2>
<form action="/applicants/preview" method="post">
<label>Name <input name="name" required maxlength="100"></label>
<label>Notes <select name="mode"><option value="link">Link existing notes</option>
<option value="create">Create notes</option></select></label>
<label>Approved PDF filename for new notes <input name="resume"></label>
<button class="primary">Preview setup</button></form></section>"""
        return views.layout(content, "applicants", "Applicants", message=message)

    def topics(self):
        return {**rule_topics(self.store.question_topics()),
                **{row["topic_id"]: row["label"] for row in self.store.custom_topics()}}

    def custom_topic_preview(self, data, existing):
        name = self.assignment(data, existing)
        topic = existing["field_key"] if existing else data.get("topic", "")
        if topic == "__custom":
            topic = CUSTOM_TOPIC + uuid4().hex[:12]
        elif not existing:
            owner = next((row["applicant"] for row in self.store.custom_topics() if row["topic_id"] == topic), None)
            if owner is None:
                raise ValueError("This custom topic is no longer available.")
            if owner != name:
                raise ValueError(f"This topic is assigned to {views.assigned_to(owner)}. Edit its rule to change that.")
        label = data.get("topic_label", "").strip()
        phrases = custom_topic_phrases(data.get("phrases", ""))
        if not 1 <= len(label) <= 80:
            raise ValueError("Name the topic in up to 80 characters.")
        if not 1 <= len(phrases) <= 20 or any(len(phrase) > 120 for phrase in phrases):
            raise ValueError("Enter 1 to 20 phrases, one per line, of up to 120 characters each.")
        action = data.get("action")
        value = data.get("custom_answer", "").strip() if action == "fixed_answer" else ""
        instruction = data.get("instruction", "").strip() if action == "compose" else ""
        if (action not in CUSTOM_TOPIC_ACTIONS or action == "fixed_answer" and not 1 <= len(value) <= 2000
                or action == "compose" and not 1 <= len(instruction) <= 400):
            raise ValueError("Enter an answer, a draft instruction of up to 400 characters, or another action.")
        impact = dict(fixes=0, changes=0, breaks=0, needs_model=0)
        matches = {}
        for observed, prior in self.store.replay_fields(name):
            if not custom_topic_matches(observed, phrases):
                continue
            answered = prior["status"] in {"confirmed", "draft", "attachment"}
            mine = {"action": action, "value": value, "phrases": phrases}
            if privacy_rule([mine]) and (ticked := screening.privacy_acknowledgment(observed)) is not None:
                choice = "left blank" if action == "skip" else ", ".join(ticked) if isinstance(ticked, list) else ticked
                matches.setdefault(observed["question"], choice)
                impact["fixes"] += action == "fixed_answer" and not answered
                continue
            if not custom_topic_allowed(observed):
                matches.setdefault(observed["question"], "excluded: legal, screening or employment history")
                continue
            if action == "fixed_answer":
                choice = custom_topic_answer(observed, value)
                if choice is None:
                    matches.setdefault(observed["question"], "answer does not fit; answered as before")
                    continue
                matches.setdefault(observed["question"], choice)
                if not answered:
                    impact["fixes"] += 1
                elif normalize(prior.get("value") or "") != normalize(choice):
                    impact["changes"] += 1
            elif action == "compose":
                fits = observed["type"] in {"text", "textarea"} and not observed["choices"]
                matches.setdefault(observed["question"], "drafted with this instruction" if fits else "not a text box; answered as before")
                impact["needs_model"] += fits
            elif action == "skip":
                matches.setdefault(observed["question"], "left blank")
                if answered:
                    impact["breaks" if observed["required"] else "changes"] += 1
            else:
                matches.setdefault(observed["question"], "rule disabled")
        return {**data, "name": name, "label": "", "field_key": topic, "topic_title": label, "widget": "topic",
                "value": value, "instruction": instruction, "impact": impact, "custom_topic": [label, phrases],
                "matches": list(matches.items())[:12]}

    def rule_preview(self, data):
        if data.get("edit") == "default":
            current = self.store.latest_default_rule()
            if data.get("version") != str(current["version"] if current else 0):
                raise ValueError("The default instruction changed. Reopen it before saving.")
            instruction = data.get("instruction", "").strip()
            if not instruction or len(instruction) > DEFAULT_DRAFT_RULE_MAX_LENGTH:
                raise ValueError(f"Enter a default draft instruction between 1 and {DEFAULT_DRAFT_RULE_MAX_LENGTH:,} characters.")
            return {"edit": "default", "version": data["version"], "instruction": instruction,
                    "label": "Default draft instruction", "action": "compose", "name": "Workspace-wide", "impact": {}}
        existing = self.store.latest_rule(data["edit"]) if data.get("edit") else None
        if data.get("edit") and (not existing or data.get("version") != str(existing["version"])):
            raise ValueError("This rule changed. Reopen it before saving.")
        if data.get("topic") or (existing and not existing["trigger_label"]):
            return self.topic_rule_preview(data, existing)
        if data.get("edit"):
            name = self.assignment(data, existing)
            label, field_key, widget = (existing[key] for key in ("trigger_label", "field_key", "widget"))
            scope = "exact" if label else "topic"
            observations = self.store.replay_fields(name)
            # The question itself may have been seen only by another profile.
            field = next((observed for observed, _ in reversed(self.store.replay_fields(ALL_PROFILES))
                          if rule_field_matches(observed, label, widget, field_key)), None)
            if not field:
                field = {"question": label or field_key.replace("_", " "), "type": widget, "required": False,
                         "context": "", "max_length": None,
                         "choices": [existing["value"]] if existing["action"] == "choose_option" else []}
        else:
            job, row = self.selected(data.get("attempt"), data.get("selection"))
            if not job or not row:
                raise ValueError("The field is no longer available for rule editing.")
            field = row["extract"]
            name = self.assignment(data, None)
            scope = data.get("scope", "exact")
            classification = classify(field)
            if scope == "topic" and classification["category"] != "OPEN_ENDED":
                raise ValueError("This question has no available drafting topic.")
            label = "" if scope == "topic" else normalize(field["question"])
            widget = "textarea" if scope == "topic" else field["type"]
            field_key = classification["field_key"] or ""
            observations = self.store.replay_fields(name)
        if not rule_allowed(field):
            raise ValueError("Use a confirmed applicant source for this question.")
        action = data.get("action")
        value = data.get("value", "").strip()
        instruction = data.get("instruction", "").strip()
        if (action not in {"fixed_answer", "choose_option", "compose", "skip", "block", "disable"}
                or action == "fixed_answer" and (not value or field["type"] not in {"text", "textarea"}
                                                 or len(value) > (field["max_length"] or 2000))
                or action == "choose_option" and value not in field["choices"]
                or action == "compose" and (not instruction or len(instruction) > 400 or field["choices"]
                                             or field["type"] not in {"text", "textarea"})
                or scope not in {"exact", "topic"}
                or scope == "topic" and action not in {"compose", "disable"}):
            raise ValueError("Enter a valid action and answer for this field.")
        impact = dict(fixes=0, changes=0, breaks=0, needs_model=0)
        for observed, prior in observations:
            if not rule_field_matches(observed, label, widget, field_key) or not rule_allowed(observed):
                continue
            answered = prior["status"] in {"confirmed", "draft", "attachment"}
            if action == "compose":
                impact["needs_model"] += 1
            elif action in {"fixed_answer", "choose_option"}:
                supported = value in observed["choices"] if observed["choices"] else (
                    observed["type"] in {"text", "textarea"} and len(value) <= (observed["max_length"] or 2000))
                if supported and not answered:
                    impact["fixes"] += 1
                elif supported and prior.get("value") != value:
                    impact["changes"] += 1
                elif not supported and answered and observed["required"]:
                    impact["breaks"] += 1
            elif action in {"skip", "block"} and answered:
                impact["breaks" if observed["required"] else "changes"] += 1
        return {**data, "name": name, "label": label, "value": value, "instruction": instruction,
                "field_key": field_key, "widget": widget, "impact": impact}

    def topic_rule_preview(self, data, existing):
        if existing and existing["trigger_label"]:
            raise ValueError("Create a topic rule from the Rules page.")
        topic = existing["field_key"] if existing else data["topic"]
        if topic == "__custom" or topic.startswith(CUSTOM_TOPIC):
            return self.custom_topic_preview(data, existing)
        name = self.assignment(data, existing)
        learned = self.store.question_topics()
        topics = rule_topics(learned)
        if topic not in topics:
            raise ValueError("Select a topic.")
        action = data.get("action")
        binary = topic in WORK_ARRANGEMENT_TOPICS
        value, instruction = "", ""
        if topic == OFFICE_PREFERENCE and action in {"random_choice", "disable"}:
            instruction = data.get("topic_name", "").strip() or (existing or {}).get("instruction") or topics[topic]
            value = data.get("exclusions", "").strip() if action == "random_choice" else ""
            if len(instruction) > 80 or len(value) > 400:
                raise ValueError("Use up to 80 characters for the topic name and 400 for exclusions.")
        elif binary and action == "fixed_answer":
            value = data.get("value", "").strip().capitalize()
            if value not in {"Yes", "No"}:
                raise ValueError("Enter Yes or No for this topic.")
        elif not binary and topic != OFFICE_PREFERENCE and action == "compose":
            instruction = data.get("instruction", "").strip()
            if not instruction or len(instruction) > 400:
                raise ValueError("Enter a draft instruction of up to 400 characters.")
        elif action != "disable":
            raise ValueError("Choose an action supported by this topic.")
        impact = dict(fixes=0, changes=0, breaks=0, needs_model=0)
        for observed, prior in self.store.replay_fields(name):
            if action == "random_choice":
                allowed = office_rule_choices(observed, value)
                if allowed and prior["status"] not in {"confirmed", "draft"}:
                    impact["fixes"] += 1
                elif allowed and prior.get("value") not in allowed:
                    impact["changes"] += 1
            elif action == "fixed_answer":
                choice = work_arrangement_answer(observed, topic, value)
                if choice and prior["status"] not in {"confirmed", "draft"}:
                    impact["fixes"] += 1
                elif choice and normalize(prior.get("value") or "") != normalize(choice):
                    impact["changes"] += 1
            elif action == "compose" and rule_allowed(observed) and not observed.get("choices"):
                key = classify(observed)["field_key"] or learned.get(learned_question_key(observed), {}).get("topic_id")
                if key == topic and observed["type"] in {"text", "textarea"}:
                    impact["needs_model"] += 1
        widget = existing["widget"] if existing else "topic"
        if not existing and not binary:
            legacy = next((rule for rule in self.store.matching_rules(name, topic, "", "textarea")
                           if not rule["trigger_label"] and rule["applicant"] == name), None)
            if legacy:
                widget = legacy["widget"]
        return {**data, "name": name, "label": "", "field_key": topic,
                "topic_title": instruction if topic == OFFICE_PREFERENCE else topics[topic],
                "widget": widget, "value": value, "instruction": instruction, "impact": impact}


def rule_field_matches(field, label, widget, field_key):
    if label:
        return field["type"] == widget and normalize(field["question"]) == label
    return (field["type"] in {"text", "textarea"} and not field["choices"]
            and classify(field)["field_key"] == field_key)
