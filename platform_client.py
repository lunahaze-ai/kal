"""Applicant-scoped native companion. The extension never sees the service credential."""

import argparse
import ctypes
from ctypes import wintypes
from getpass import getpass, GetPassWarning
from hashlib import sha256
import json
import os
from pathlib import Path
from random import uniform
import re
import sys
from time import monotonic, time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler, Request
from uuid import UUID, uuid4
import warnings

from pilot_store import (HOSTED_APPLICATIONS, HOSTED_POSTING_PATH, LINKEDIN_EXCLUDED, POSTING_PATH, SCRAPE_JOB_COLUMNS,
                         is_linkedin_job_url, queue_owner,
                         scrape_applicant, scrape_ids, scrape_text, SCRAPE_JOB_ID)


class PlatformError(ValueError):
    def __init__(self, status, code="platform_unavailable"):
        self.status, self.code = status, code
        messages = {
            "public_domain_required": "OfferPath requires its public HTTPS address. Update this pairing’s server address.",
            "client_signature_rejected": "Cloudflare rejected the OfferPath Bid companion (error 1010).",
        }
        super().__init__(messages.get(code, code))


PAIRING_ERRORS = {"public_domain_required", "client_signature_rejected"}


def approved_origin(value, development=False):
    if not isinstance(value, str) or not value.isascii() or not re.fullmatch(r"[A-Za-z0-9.:/\[\]-]+", value):
        raise ValueError("Enter a service origin.")
    route = urlsplit(value)
    if (not route.hostname or route.path not in {"", "/"} or route.username is not None or route.port == 0
            or (route.scheme != "https" and not (development and route.scheme == "http"
                and route.hostname in {"localhost", "127.0.0.1", "::1"}))):
        raise ValueError("Use HTTPS or explicitly enable local development.")
    return f"{route.scheme}://{route.netloc.lower()}"


def verified_job_url(value):
    if not isinstance(value, str) or len(value) > 2048:
        raise ValueError("Invalid verified application URL.")
    route = urlsplit(value)
    hosted = HOSTED_POSTING_PATH.fullmatch(route.path)
    if (route.scheme != "https" or route.query or route.fragment or
        not (route.netloc == "job-boards.greenhouse.io" and POSTING_PATH.fullmatch(route.path)
             or hosted and HOSTED_APPLICATIONS.get(route.netloc) == hosted[3])):
        raise ValueError("Expected a verified hosted application URL.")
    return value


def identifier(value):
    if isinstance(value, int) and type(value) is int and value > 0:
        value = str(value)
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,160}", value):
        raise ValueError("Invalid service identifier.")
    return value


def initialize(db):
    columns = {row[1] for row in db.execute("PRAGMA table_info(platform_binding)").fetchall()}
    if columns and "category" not in columns:
        # Pre-category installs allowed only one binding per applicant; carry those forward as one-page.
        db.execute("ALTER TABLE platform_binding RENAME TO platform_binding_legacy")
        db.execute("""CREATE TABLE platform_binding (
            scope TEXT PRIMARY KEY, applicant TEXT NOT NULL,
            category TEXT NOT NULL DEFAULT 'one-page' CHECK(category IN ('one-page','complex')),
            origin TEXT NOT NULL, workspace TEXT NOT NULL,
            account INTEGER NOT NULL, device TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ready', retry REAL DEFAULT 0,
            failures INTEGER DEFAULT 0, cursor TEXT, generation INTEGER DEFAULT 0, rebuilding INTEGER DEFAULT 0,
            UNIQUE(applicant, category), UNIQUE(origin, workspace, account, category))""")
        db.execute("""INSERT INTO platform_binding
            (scope,applicant,category,origin,workspace,account,device,state,retry,failures,cursor,generation,rebuilding)
            SELECT scope,applicant,'one-page',origin,workspace,account,device,state,retry,failures,cursor,generation,rebuilding
            FROM platform_binding_legacy""")
        db.execute("DROP TABLE platform_binding_legacy")
    # Do not use executescript here: it implicitly commits the store transaction.
    for statement in (
        """CREATE TABLE IF NOT EXISTS platform_binding (
            scope TEXT PRIMARY KEY, applicant TEXT NOT NULL,
            category TEXT NOT NULL DEFAULT 'one-page' CHECK(category IN ('one-page','complex')),
            origin TEXT NOT NULL, workspace TEXT NOT NULL,
            account INTEGER NOT NULL, device TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ready', retry REAL DEFAULT 0,
            failures INTEGER DEFAULT 0, cursor TEXT, generation INTEGER DEFAULT 0, rebuilding INTEGER DEFAULT 0,
            UNIQUE(applicant, category), UNIQUE(origin, workspace, account, category))""",
        """CREATE TABLE IF NOT EXISTS platform_capture (
            scope TEXT, source_id TEXT, url TEXT, job TEXT NOT NULL, variant TEXT NOT NULL,
            PRIMARY KEY(scope,source_id))""",
        """CREATE TABLE IF NOT EXISTS platform_outbox (
            id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, local_key TEXT NOT NULL, body TEXT NOT NULL,
            state TEXT NOT NULL DEFAULT 'pending', reason TEXT NOT NULL DEFAULT '', UNIQUE(scope,kind,local_key))""",
        """CREATE TABLE IF NOT EXISTS platform_batch (
            scope TEXT PRIMARY KEY, body TEXT NOT NULL, members TEXT NOT NULL)""",
        """CREATE TABLE IF NOT EXISTS platform_delivery_lease (
            scope TEXT PRIMARY KEY, token TEXT NOT NULL, expires REAL NOT NULL)""",
        """CREATE TABLE IF NOT EXISTS platform_changes (
            scope TEXT, item TEXT, revision INTEGER NOT NULL, generation INTEGER NOT NULL, body TEXT NOT NULL,
            PRIMARY KEY(scope,item))""",
        """CREATE TABLE IF NOT EXISTS platform_acks (
            scope TEXT, browser TEXT, item TEXT, revision INTEGER NOT NULL, PRIMARY KEY(scope,browser,item))""",
        """CREATE TABLE IF NOT EXISTS platform_attempt (
            scope TEXT, item TEXT, attempt TEXT, browser TEXT NOT NULL, phase INTEGER NOT NULL,
            consumed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,item,attempt))""",
        """CREATE TABLE IF NOT EXISTS platform_operation (
            scope TEXT, operation TEXT, browser TEXT, item TEXT, body TEXT, PRIMARY KEY(scope,operation))""",
    ):
        db.execute(statement)
    outbox_columns = {row[1] for row in db.execute("PRAGMA table_info(platform_outbox)")}
    if "failures" not in outbox_columns:
        db.execute("ALTER TABLE platform_outbox ADD COLUMN failures INTEGER NOT NULL DEFAULT 0")
    if "retry_at" not in outbox_columns:
        db.execute("ALTER TABLE platform_outbox ADD COLUMN retry_at REAL NOT NULL DEFAULT 0")


def binding_for(db, applicant, scope):
    row = db.execute("SELECT * FROM platform_binding WHERE applicant=? AND scope=?", (applicant, scope)).fetchone()
    if row is None:
        raise ValueError("The selected applicant and service binding do not match.")
    return dict(row)


def enqueue(db, scope, kind, key, body):
    return db.execute("""INSERT INTO platform_outbox(id,scope,kind,local_key,body) VALUES (?,?,?,?,?)
        ON CONFLICT(scope,kind,local_key) DO NOTHING""",
        (body.get("batchId") or body["eventId"], scope, kind, key, json.dumps(body))).rowcount


def stage(db, scope, source, key, apply_url, role, company, variant):
    if variant not in {"greenhouse_embed", "hosted"}:
        raise ValueError("Invalid application variant.")
    apply_url = verified_job_url(apply_url)
    job = {"clientItemId": str(uuid4()), "sourceJobId": key, "company": scrape_text(company, 200),
           "role": scrape_text(role, 300), "applyUrl": apply_url, "applicationType": "one-page",
           "applicationVariant": variant}
    return enqueue(db, scope, "ingest", json.dumps([source, key, apply_url]),
                   {"batchId": str(uuid4()), "source": source, "jobs": [job]})


def verified_complex_url(value):
    if not isinstance(value, str) or len(value) > 2048:
        raise ValueError("Invalid application URL.")
    route = urlsplit(value)
    if route.scheme != "https" or not route.hostname or route.username or route.password:
        raise ValueError("Invalid application URL.")
    return value


def can_stage_complex(url):
    try:
        verified_complex_url(url)
    except ValueError:
        return False
    return not is_linkedin_job_url(url)


def stage_complex(db, scope, source, key, apply_url, role, company):
    # Complex/other links are never auto-submitted: this is a one-shot dock
    # into the paired bidder's sheet, with no claim/expose/outcome lifecycle.
    apply_url = verified_complex_url(apply_url)
    job = {"clientItemId": str(uuid4()), "sourceJobId": key, "company": scrape_text(company, 200),
           "role": scrape_text(role, 300), "applyUrl": apply_url, "applicationType": "complex"}
    return enqueue(db, scope, "ingest-complex", json.dumps([source, key, apply_url]),
                   {"batchId": str(uuid4()), "source": source, "jobs": [job]})


def capture(db, applicant, scope, job):
    binding_for(db, applicant, scope)
    prior = db.execute("SELECT * FROM platform_capture WHERE scope=? AND source_id=?", (scope, job["id"])).fetchone()
    if job["reason"] == LINKEDIN_EXCLUDED:
        updated, variant = dict(job), "hosted"
    elif prior and (not job["applyUrl"] or prior["url"] == job["applyUrl"]):
        updated = json.loads(prior["job"])
        updated.update({k: job[k] for k in ("title", "company", "sourceUrl")})
        if job.get("matchScore") is not None:
            updated["matchScore"] = job["matchScore"]
        variant = prior["variant"]
    else:
        # A newly captured applicant must get its own classification even if a global copy was cached.
        updated = dict(job)
        if job["applyUrl"]:
            updated.update(category="checking", reason="", canonical="")
        variant = "hosted"
    db.execute("""INSERT INTO platform_capture VALUES (?,?,?,?,?) ON CONFLICT(scope,source_id)
        DO UPDATE SET url=excluded.url, job=excluded.job, variant=excluded.variant""",
        (scope, job["id"], updated["applyUrl"], json.dumps(updated), variant))
    return updated


def classify_captures(db, identity, url, category, reason, canonical, variant, applicant, scope):
    if scope is not None:
        binding_for(db, applicant, scope)
    elif applicant:
        primary = db.execute("SELECT scope FROM platform_binding WHERE applicant=? AND category='one-page'", (applicant,)).fetchone()
        scope = primary["scope"] if primary else None
    updated = None
    for row in db.execute("SELECT * FROM platform_capture WHERE source_id=? AND url=? AND scope=?", (identity, url, scope)):
        updated = json.loads(row["job"])
        updated.update(category=category, reason=reason, canonical=canonical)
        db.execute("UPDATE platform_capture SET job=?, variant=? WHERE scope=? AND source_id=?",
                   (json.dumps(updated), variant, row["scope"], identity))
    return updated


def retry_captures(db, binding, job_ids, category):
    if category is not None and category != binding["category"]:
        raise ValueError("Choose the paired queue for this job category.")
    applicant = binding["applicant"]
    scopes = dict(db.execute("SELECT category,scope FROM platform_binding WHERE applicant=?", (applicant,)))
    result = {"accepted": 0, "duplicates": 0, "skipped": 0, "processedJobIds": []}
    for identity in dict.fromkeys(scrape_ids(job_ids, SCRAPE_JOB_ID)):
        if "one-page" in scopes:
            row = db.execute("SELECT job,variant FROM platform_capture WHERE scope=? AND source_id=?",
                             (scopes["one-page"], identity)).fetchone()
            job = json.loads(row["job"]) if row else {}
            variant = row["variant"] if row else "hosted"
        else:
            row = db.execute(f"SELECT {SCRAPE_JOB_COLUMNS}, discovery, variant FROM scraped_jobs WHERE applicant=? AND id=?",
                             (applicant, identity)).fetchone()
            job, variant = (dict(row) if row else {}), "hosted"
            if job.get("discovery"):
                job.update(json.loads(job["discovery"]))
                variant = job["variant"] or "hosted"
        source = "manual" if job.get("discoverySource") == "hiringcafe" else "jobright"
        kind = job.get("category")
        if (kind not in scopes or category is not None and kind != category
                or job.get("reason") == LINKEDIN_EXCLUDED or is_linkedin_job_url(job.get("applyUrl"))):
            result["skipped"] += 1
            continue
        if kind == "one-page":
            added = stage(db, scopes[kind], source, identity, job["canonical"], job["title"], job["company"], variant)
        elif can_stage_complex(job["applyUrl"]):
            added = stage_complex(db, scopes[kind], source, identity, job["applyUrl"], job["title"], job["company"])
        else:
            result["skipped"] += 1
            continue
        result["accepted" if added else "duplicates"] += 1
        result["processedJobIds"].append(identity)
    return result


def exclude_pending_linkedin(db, scope):
    db.create_function("is_linkedin_job_url", 1, is_linkedin_job_url, deterministic=True)
    excluded = db.execute("""UPDATE platform_outbox SET state='skipped',reason='linkedin_excluded'
        WHERE scope=? AND kind='ingest-complex' AND state='pending' AND json_extract(body,'$.source')='jobright'
        AND is_linkedin_job_url(json_extract(body,'$.jobs[0].applyUrl')) RETURNING id""", (scope,)).fetchall()
    if not excluded:
        return
    batch = db.execute("SELECT body,members FROM platform_batch WHERE scope=?", (scope,)).fetchone()
    if not batch:
        return
    excluded_ids = {row["id"] for row in excluded}
    members = json.loads(batch["members"])
    kept = {client: item for client, item in members.items() if item not in excluded_ids}
    if len(kept) == len(members):
        return
    if not kept:
        db.execute("DELETE FROM platform_batch WHERE scope=?", (scope,))
        return
    # The parent binds a batch ID to its full payload. Preserve surviving item IDs in a new batch.
    body = json.loads(batch["body"])
    body.update(batchId=str(uuid4()), jobs=[job for job in body["jobs"] if job["clientItemId"] in kept])
    db.execute("UPDATE platform_batch SET body=?,members=? WHERE scope=?", (json.dumps(body), json.dumps(kept), scope))


def attempt_for(db, scope, item, attempt, browser):
    row = db.execute("""SELECT * FROM platform_attempt WHERE scope=? AND item=? AND attempt=? AND browser=?""",
                     (scope, identifier(item), identifier(attempt), queue_owner(browser))).fetchone()
    if not row:
        raise ValueError("No matching attempt for this browser.")
    return row


def record_outcome(db, applicant, metadata, outcome):
    scope = metadata["scope"]
    binding_for(db, applicant, scope)
    item, attempt = metadata["queueItemId"], metadata["attemptId"]
    row = attempt_for(db, scope, item, attempt, metadata.get("browser", "default"))
    evidence = metadata.get("evidence")
    allowed = {"submitted": {"browser_confirmation"}, "needs_verification": {"ambiguous_dispatch"},
               "not_submitted": {"before_exposure", "no_click_tab_closed"}}
    if (evidence not in allowed.get(outcome, set())
            or outcome == "not_submitted" and (row["phase"] >= 3 or row["consumed"])
            or evidence == "before_exposure" and row["phase"] != 1):
        raise ValueError("Outcome evidence does not match this attempt.")
    key = json.dumps([item, attempt, outcome])
    changed = enqueue(db, scope, "outcome", key, {"eventId": str(uuid4()), "queueItemId": item,
                      "attemptId": attempt, "outcome": outcome, "evidence": evidence})
    # A later, independently confirmed receipt can resolve an uncertain dispatch.
    if changed:
        db.execute("UPDATE platform_attempt SET consumed=1 WHERE scope=? AND item=? AND attempt=?", (scope, item, attempt))
    return {"recorded": True}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class WindowsCredentials:
    """Generic Windows credentials persisted on this machine for the current user."""

    class Credential(ctypes.Structure):
        _fields_ = [("Flags", wintypes.DWORD), ("Type", wintypes.DWORD), ("TargetName", wintypes.LPWSTR),
                    ("Comment", wintypes.LPWSTR), ("LastWritten", wintypes.FILETIME),
                    ("CredentialBlobSize", wintypes.DWORD), ("CredentialBlob", ctypes.c_void_p),
                    ("Persist", wintypes.DWORD), ("AttributeCount", wintypes.DWORD),
                    ("Attributes", ctypes.c_void_p), ("TargetAlias", wintypes.LPWSTR), ("UserName", wintypes.LPWSTR)]

    def __init__(self):
        if os.name != "nt":
            raise ValueError("Pairing requires Windows Credential Manager.")
        self.api = ctypes.WinDLL("advapi32", use_last_error=True)
        pointer = ctypes.POINTER(self.Credential)
        self.api.CredWriteW.argtypes = [pointer, wintypes.DWORD]
        self.api.CredReadW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(pointer)]
        self.api.CredFree.argtypes = [ctypes.c_void_p]
        self.api.CredFree.restype = None

    def save(self, scope, token):
        if not isinstance(token, str) or not re.fullmatch(r"[!-~]{1,2048}", token):
            raise ValueError("Enter a valid service credential.")
        raw = token.encode("ascii")
        buffer = ctypes.create_string_buffer(raw)
        value = self.Credential(Type=1, TargetName="OfferPath/companion/" + scope, CredentialBlobSize=len(raw),
                                CredentialBlob=ctypes.cast(buffer, ctypes.c_void_p), Persist=2)
        if not self.api.CredWriteW(ctypes.byref(value), 0):
            raise ValueError("Windows Credential Manager could not save the credential.")

    def load(self, scope):
        pointer = ctypes.POINTER(self.Credential)()
        if not self.api.CredReadW("OfferPath/companion/" + scope, 1, 0, ctypes.byref(pointer)):
            raise PlatformError(401, "credential_unavailable")
        try:
            return ctypes.string_at(pointer.contents.CredentialBlob, pointer.contents.CredentialBlobSize).decode("ascii")
        finally:
            self.api.CredFree(pointer)


def service_request(binding, path, payload):
    token = WindowsCredentials().load(binding["scope"])
    url = f'{binding["origin"]}/api/v1/applicants/{binding["account"]}/job-queue/{path}'
    body = None if payload is None else json.dumps(payload).encode("utf-8")
    req = Request(url, data=body, headers={"Authorization": "Bearer " + token, "Content-Type": "application/json",
                                          "User-Agent": "OfferPathBidCompanion",
                                          "X-OfferPath-Workspace": binding["workspace"]})
    try:
        deadline = monotonic() + 10
        with build_opener(ProxyHandler({}), NoRedirect()).open(req, timeout=5) as response:
            raw = bytearray()
            while chunk := response.read1(64 * 1024):
                raw.extend(chunk)
                if len(raw) > 1024 * 1024 or monotonic() > deadline:
                    raise PlatformError(502)
            reply = json.loads(raw)
            if not isinstance(reply, dict):
                raise PlatformError(502)
            return reply
    except HTTPError as error:
        with error:
            raw = error.read(8192)
            try:
                data = json.loads(raw)
            except (ValueError, UnicodeError):
                data = {}
            if not isinstance(data, dict):
                data = {}
            detail = data.get("detail")
            code = detail.get("code", data.get("code")) if isinstance(detail, dict) else data.get("code")
            if error.code == 403 and data.get("error") == "Use the configured public domain.":
                code = "public_domain_required"
            elif error.code == 403 and raw.strip() == b"error code: 1010":
                code = "client_signature_rejected"
            elif code != "cursor_reset_required":
                code = "service_rejected_request"
            raise PlatformError(error.code, code) from None
    except (OSError, URLError, ValueError) as error:
        if isinstance(error, PlatformError):
            raise
        raise PlatformError(503) from None


class Companion:
    def __init__(self, store, transport=service_request):
        self.store = store
        self.transport = transport

    def bind(self, applicant, origin, workspace, account, device, *, category="one-page",
             development=False, repair=False, save_secret=None):
        applicant = scrape_applicant(applicant)
        origin = approved_origin(origin, development)
        workspace, device = identifier(workspace), identifier(device)
        if category not in ("one-page", "complex"):
            raise ValueError("Choose a one-page or complex queue category.")
        if type(account) is not int or not 0 < account < 2**63:
            raise ValueError("Enter a positive platform account ID.")
        with self.store.transaction() as db:
            row = db.execute("SELECT * FROM platform_binding WHERE applicant=? AND category=?",
                              (applicant, category)).fetchone()
            if row and not repair and (row["origin"], row["workspace"], row["account"], row["device"]) == (origin, workspace, account, device):
                raise ValueError("Applicant already paired. Select repair to rotate the matching credential.")
            scope = row["scope"] if row else str(uuid4())
            if row:
                db.execute("""UPDATE platform_binding SET origin=?,workspace=?,account=?,device=?
                    WHERE scope=?""", (origin, workspace, account, device, scope))
            else:
                db.execute("""INSERT INTO platform_binding(scope,applicant,category,origin,workspace,account,device)
                    VALUES (?,?,?,?,?,?,?)""", (scope, applicant, category, origin, workspace, account, device))
            if save_secret:
                save_secret(scope)
            db.execute("UPDATE platform_binding SET state='ready',retry=0,failures=0 WHERE scope=?", (scope,))
        return self.status(applicant, category)

    def status(self, applicant, category="one-page"):
        with self.store.transaction() as db:
            row = db.execute("SELECT * FROM platform_binding WHERE applicant=? AND category=?",
                              (applicant, category)).fetchone()
            if not row:
                return {"bound": False, "state": "unbound", "category": category}
            counts = dict(db.execute("SELECT state,count(*) FROM platform_outbox WHERE scope=? GROUP BY state", (row["scope"],)))
            reasons = dict(db.execute("""SELECT reason,count(*) FROM platform_outbox WHERE scope=? AND state='skipped'
                GROUP BY reason""", (row["scope"],)))
            return {"bound": True, "state": row["state"], "scope": row["scope"], "workspace": row["workspace"],
                    "accountId": row["account"], "deviceId": row["device"], "retryAt": row["retry"],
                    "category": row["category"],
                    "stats": {**{k: counts.get(k, 0) for k in ("pending", "accepted", "skipped")}, "skipReasons": reasons}}

    def handle(self, message):
        applicant = scrape_applicant(message.get("applicant"))
        op = message["operation"]
        if op == "platform-status":
            return self.status(applicant, message.get("category", "one-page"))
        scope = message.get("scope")
        browser = queue_owner(message.get("browser", "default"))
        with self.store.transaction() as db:
            binding = binding_for(db, applicant, scope)
            if op == "platform-stage":
                url = verified_job_url(message.get("applyUrl"))
                stage(db, scope, "manual", sha256(url.encode()).hexdigest(), url, message.get("role", ""),
                      message.get("company", ""), message.get("applicationVariant", "hosted"))
                return {"staged": True}
            if op == "platform-retry":
                return retry_captures(db, binding, message.get("jobIds"), message.get("category"))
            if op == "platform-ack":
                items = message.get("items")
                if not isinstance(items, list) or len(items) > 250:
                    raise ValueError("Invalid admission acknowledgement.")
                for item in items:
                    revision = item["revision"]
                    if type(revision) is not int or revision < 1:
                        raise ValueError("Invalid change revision.")
                    db.execute("""INSERT INTO platform_acks(scope,browser,item,revision)
                        SELECT scope,?,item,revision FROM platform_changes WHERE scope=? AND item=? AND revision=?
                        ON CONFLICT(scope,browser,item) DO UPDATE SET revision=excluded.revision""",
                        (browser, scope, identifier(item["queueItemId"]), revision))
                return {"acknowledged": True}
            if op == "platform-outcome":
                return record_outcome(db, applicant, message, message.get("outcome"))
            if op == "platform-dispatch":
                row = attempt_for(db, scope, message.get("queueItemId"), message.get("attemptId"), browser)
                granted = binding["state"] == "ready" and db.execute("""UPDATE platform_attempt SET consumed=1
                    WHERE scope=? AND item=? AND attempt=? AND phase=3 AND consumed=0""",
                    (scope, row["item"], row["attempt"])).rowcount == 1
                return {"granted": granted}
        if op == "platform-sync":
            return self.sync(binding, browser, message.get("limit", 100))
        if op == "platform-claim":
            return self.claim(binding, browser, message)
        raise ValueError("Unknown companion operation.")

    def request(self, binding, path, payload=None, *, delivery=False):
        if binding["state"] in {"re_pair_required", "blocked"} or binding["retry"] > time():
            raise PlatformError(0, binding["state"])
        try:
            return self.transport(binding, path, payload)
        except PlatformError as error:
            if error.status == 401:
                state = "re_pair_required"
            elif error.status == 403 and error.code in PAIRING_ERRORS:
                state = "blocked"
            elif error.status == 429 or not delivery and (error.status == 408 or error.status >= 500 or 300 <= error.status < 400):
                state = "backoff"
            else:
                raise
            with self.store.transaction() as db:
                row = db.execute("SELECT failures,state FROM platform_binding WHERE scope=?", (binding["scope"],)).fetchone()
                # A transient failure from another worker cannot clear a revoked credential.
                if row["state"] != "re_pair_required" or state == "re_pair_required":
                    delay = min(1800, 5 * 2 ** min(row["failures"], 9) * uniform(0.8, 1.2)) if state == "backoff" else 0
                    db.execute("UPDATE platform_binding SET state=?,retry=?,failures=failures+1 WHERE scope=?",
                               (state, time()+delay if delay else 0, binding["scope"]))
            raise

    def claim(self, binding, browser, message):
        scope = binding["scope"]
        action = message.get("action")
        mode = message.get("mode", "auto")
        if action not in {"claim", "renew", "expose", "begin", "release"} or mode not in {"single", "auto"}:
            raise ValueError("Invalid claim operation.")
        item = identifier(message.get("queueItemId"))
        operation = str(UUID(message["operationId"]))
        attempt = None if action == "claim" else identifier(message.get("attemptId"))
        body = {"operationId": operation, "action": action, "mode": mode}
        if attempt:
            body["attemptId"] = attempt
        encoded = json.dumps(body, sort_keys=True)
        with self.store.transaction() as db:
            old = db.execute("SELECT * FROM platform_operation WHERE scope=? AND operation=?", (scope, operation)).fetchone()
            if old and (old["item"], old["browser"], old["body"]) != (item, browser, encoded):
                raise ValueError("Claim replay does not match this browser operation.")
            if attempt:
                row = attempt_for(db, scope, item, attempt, browser)
                if action == "release" and row["phase"] != 1:
                    raise ValueError("An exposed attempt requires reconciliation.")
            db.execute("INSERT OR IGNORE INTO platform_operation VALUES (?,?,?,?,?)", (scope, operation, browser, item, encoded))
        result = self.request(binding, "items/" + quote(item, safe="") + "/claim", body)
        remote = identifier(result["attemptId"])
        if attempt and remote != attempt:
            raise ValueError("Service returned a different attempt.")
        phase = {"claim": 1, "renew": 1, "expose": 2, "begin": 3, "release": 4}[action]
        expected = {"claim": "claimed", "expose": "exposed", "begin": "submitting", "release": "queued"}
        if action in expected and result.get("status") != expected[action]:
            raise ValueError("Service declined the requested state transition.")
        with self.store.transaction() as db:
            db.execute("""INSERT INTO platform_attempt(scope,item,attempt,browser,phase) VALUES (?,?,?,?,?)
                ON CONFLICT(scope,item,attempt) DO UPDATE SET phase=max(phase,excluded.phase)
                WHERE browser=excluded.browser""", (scope, item, remote, browser, phase))
            attempt_for(db, scope, item, remote, browser)
        return {key: result[key] for key in ("attemptId", "status", "leaseExpiresAt") if key in result}

    def drain_one(self, binding, *, legacy_only=False):
        scope, token, now = binding["scope"], str(uuid4()), time()
        with self.store.transaction() as db:
            granted = db.execute("""INSERT INTO platform_delivery_lease VALUES (?, ?, ?)
                ON CONFLICT(scope) DO UPDATE SET token=excluded.token,expires=excluded.expires
                WHERE expires<=?""", (scope, token, now + 45, now)).rowcount
        if not granted:
            return False
        try:
            return self.deliver_one(binding, token, legacy_only)
        finally:
            with self.store.transaction() as db:
                db.execute("DELETE FROM platform_delivery_lease WHERE scope=? AND token=?", (scope, token))

    def deliver_one(self, binding, token, legacy_only):
        scope = binding["scope"]
        with self.store.transaction() as db:
            if not self.holds_delivery_lease(db, scope, token):
                return False
            if not legacy_only and binding["category"] == "complex":
                exclude_pending_linkedin(db, scope)
            batch = db.execute("SELECT body,members FROM platform_batch WHERE scope=?", (scope,)).fetchone()
            row = db.execute("""SELECT * FROM platform_outbox WHERE scope=? AND state='pending' AND retry_at<=?
                AND (?=0 OR kind='legacy')
                AND (? IS NULL OR kind IN ('legacy','outcome') OR id IN (SELECT value FROM json_each(?)))
                ORDER BY CASE kind WHEN 'legacy' THEN 0 WHEN 'outcome' THEN 1 ELSE 2 END, rowid LIMIT 1""",
                             (scope, time(), legacy_only, batch["members"] if batch else None,
                              batch["members"] if batch else None)).fetchone()
            if not row:
                return False
            if row["kind"] in ("ingest", "ingest-complex"):
                if batch:
                    body, members = json.loads(batch["body"]), json.loads(batch["members"])
                else:
                    body = json.loads(row["body"])
                    items = db.execute("""SELECT id,body FROM platform_outbox WHERE scope=? AND kind=? AND retry_at<=?
                        AND state='pending' AND json_extract(body,'$.source')=? ORDER BY rowid LIMIT 100""",
                        (scope, row["kind"], time(), body["source"])).fetchall()
                    body["jobs"] = [json.loads(item["body"])["jobs"][0] for item in items]
                    members = {job["clientItemId"]: item["id"] for job, item in zip(body["jobs"], items)}
                    db.execute("INSERT INTO platform_batch VALUES (?,?,?)", (scope, json.dumps(body), json.dumps(members)))
            else:
                body, members = json.loads(row["body"]), {}
        path = "ingest-complex" if row["kind"] == "ingest-complex" else ("ingest" if members else "outcomes")
        try:
            result = self.request(binding, path, body, delivery=True)
            decisions = self.delivery_decisions(row, body, members, result)
        except PlatformError as error:
            if error.status in {0, 401} or error.code in PAIRING_ERRORS:
                raise
            temporary = error.status in {408, 429} or error.status >= 500 or 300 <= error.status < 400
            exhausted = row["failures"] >= 5
            self.delivery_failed(scope, token, row, members, error.code, temporary and not exhausted)
            if error.status == 429:
                raise
            return True
        except (ValueError, TypeError, AttributeError, KeyError):
            self.delivery_failed(scope, token, row, members, "invalid_delivery_reply", False)
            return True
        with self.store.transaction() as db:
            if not self.holds_delivery_lease(db, scope, token):
                return False
            db.executemany("UPDATE platform_outbox SET state=?,reason=? WHERE id=? AND scope=?",
                           [(state, reason, member, scope) for member, state, reason in decisions])
            if members:
                db.execute("DELETE FROM platform_batch WHERE scope=? AND json_extract(body,'$.batchId')=?",
                           (scope, body["batchId"]))
        return True

    @staticmethod
    def holds_delivery_lease(db, scope, token):
        return db.execute("SELECT 1 FROM platform_delivery_lease WHERE scope=? AND token=?", (scope, token)).fetchone()

    def delivery_failed(self, scope, token, row, members, code, retry):
        with self.store.transaction() as db:
            if not self.holds_delivery_lease(db, scope, token):
                return
            retry_at = time() + min(1800, 5 * 2 ** min(row["failures"], 9) * uniform(0.8, 1.2)) if retry else 0
            db.executemany("""UPDATE platform_outbox SET failures=failures+1,state=?,reason=?,retry_at=?
                WHERE scope=? AND id=? AND state='pending'""",
                           (("pending" if retry else "skipped", code, retry_at, scope, item)
                            for item in (members.values() if members else [row["id"]])))
            if members and not retry:
                db.execute("DELETE FROM platform_batch WHERE scope=?", (scope,))

    @staticmethod
    def delivery_decisions(row, body, members, result):
        decisions = [(row["id"], "accepted", "")]
        if members:
            if result.get("batchId") != body["batchId"]:
                raise ValueError("Service returned a different ingest batch.")
            accepted, skipped = result.get("accepted"), result.get("skipped")
            if not isinstance(accepted, list) or not isinstance(skipped, list):
                raise ValueError("Service omitted the per-item ingest decision.")
            received = [decision.get("clientItemId") for decision in accepted + skipped]
            if len(received) != len(members) or set(received) != set(members):
                raise ValueError("Service returned different ingest items.")
            for decision in accepted:
                identifier(decision.get("queueItemId"))
            decisions = [(members[decision["clientItemId"]], "accepted", "") for decision in accepted]
            decisions += [(members[decision["clientItemId"]], "skipped", identifier(decision.get("reason"))) for decision in skipped]
        return decisions

    def pull(self, binding):
        scope = binding["scope"]
        cursor = binding["cursor"]
        query = {"limit": 100}
        if cursor is not None:
            query["after"] = cursor
        try:
            page = self.request(binding, "changes?" + urlencode(query))
        except PlatformError as error:
            if error.status != 409 or error.code != "cursor_reset_required":
                raise
            with self.store.transaction() as db:
                db.execute("""UPDATE platform_binding SET cursor=NULL,rebuilding=1,generation=generation+1
                    WHERE scope=? AND cursor IS ? AND generation=?""", (scope, cursor, binding["generation"]))
            return True
        items, more = page.get("changes"), page.get("hasMore")
        next_cursor = page.get("nextCursor")
        if (not isinstance(items, list) or len(items) > 100 or type(more) is not bool
                or next_cursor is not None and (not isinstance(next_cursor, str) or len(next_cursor) > 2048)
                or more and (not next_cursor or next_cursor == cursor)):
            raise ValueError("Service returned an invalid changes page.")
        with self.store.transaction() as db:
            updated = db.execute("""UPDATE platform_binding SET cursor=?,rebuilding=?
                WHERE scope=? AND cursor IS ? AND generation=?""",
                (next_cursor, int(binding["rebuilding"] and more), scope, cursor, binding["generation"])).rowcount
            if not updated:
                return True
            for change in items:
                item = identifier(change.get("queueItemId"))
                status = change.get("status")
                if status not in {"queued", "claimed", "exposed", "submitting", "needs_verification", "submitted", "cancelled"}:
                    raise ValueError("Service returned an unknown queue state.")
                prior = db.execute("SELECT body FROM platform_changes WHERE scope=? AND item=?", (scope, item)).fetchone()
                saved = json.loads(prior[0]) if prior else {}
                for k in ("queueItemId", "status", "reason", "company", "role", "applyUrl", "applicationVariant", "applicationType"):
                    if k in change:
                        saved[k] = change[k]
                if status == "queued":
                    verified_job_url(saved.get("applyUrl"))
                    if saved.get("applicationType") != "one-page" or saved.get("applicationVariant") not in {"greenhouse_embed", "hosted"}:
                        raise ValueError("Unsupported queue application type.")
                db.execute("""INSERT INTO platform_changes VALUES (?,?,1,?,?)
                    ON CONFLICT(scope,item) DO UPDATE SET revision=revision+(body!=excluded.body),
                    generation=excluded.generation,body=excluded.body""",
                    (scope, item, binding["generation"], json.dumps(saved, sort_keys=True)))
            if binding["rebuilding"] and not more:
                # Rows absent from a fresh snapshot retire any already admitted local copies.
                db.execute("""UPDATE platform_changes SET body=json_set(body,'$.status','cancelled'),
                    generation=?,revision=revision+1 WHERE scope=? AND generation!=?""",
                    (binding["generation"], scope, binding["generation"]))
        return more

    def sync(self, binding, browser, limit):
        if type(limit) is not int or not 0 <= limit <= 250:
            raise ValueError("Invalid local queue limit.")
        scope = binding["scope"]
        more = False
        if binding["state"] not in {"re_pair_required", "blocked"} and binding["retry"] <= time():
            try:
                self.drain_one(binding)
                # Complex jobs are a one-shot dock with no claim/expose/outcome
                # lifecycle, so there is nothing for this scope to pull back.
                more = False if binding["category"] == "complex" else self.pull(binding)
            except PlatformError as error:
                if (error.status not in {0, 401, 408, 429} and error.code not in PAIRING_ERRORS
                        and error.status < 500 and not 300 <= error.status < 400):
                    raise
            else:
                with self.store.transaction() as db:
                    db.execute("""UPDATE platform_binding SET state='ready',retry=0,failures=0
                        WHERE scope=? AND state='backoff' AND retry<=?""", (scope, time()))
        with self.store.transaction() as db:
            current = binding_for(db, binding["applicant"], scope)
            jobs = []
            if not current["rebuilding"]:
                rows = db.execute("""SELECT c.body,c.revision FROM platform_changes c LEFT JOIN platform_acks a
                    ON a.scope=c.scope AND a.browser=? AND a.item=c.item WHERE c.scope=? AND c.revision>coalesce(a.revision,0)
                    ORDER BY (json_extract(c.body,'$.status')='queued'),c.rowid LIMIT ?""", (browser, scope, limit+1)).fetchall()
                jobs = [{**json.loads(r["body"]), "revision": r["revision"]} for r in rows[:limit]]
                more |= len(rows) > limit
            pending = db.execute("SELECT 1 FROM platform_outbox WHERE scope=? AND state='pending' LIMIT 1", (scope,)).fetchone()
            return {"state": current["state"], "jobs": jobs, "hasMore": bool(more or pending)}

    def flush_legacy(self, applicant, scope):
        with self.store.transaction() as db:
            binding = binding_for(db, applicant, scope)
        while self.drain_one(binding, legacy_only=True):
            pass

    def reconcile(self, applicant, scope, legacy):
        with self.store.transaction() as db:
            binding_for(db, applicant, scope)
            self.store.import_history(db, legacy)
            total = 0
            for row in db.execute("""SELECT * FROM submissions WHERE applicant=? AND status IN
                ('submitted','submitting','needs_verification')""", (applicant.casefold(),)):
                outcome = "submitted" if row["status"] == "submitted" else "needs_verification"
                total += enqueue(db, scope, "legacy", json.dumps([row["posting_key"], outcome]),
                    {"eventId": str(uuid4()), "action": "legacy_reconciliation",
                     "applyUrl": verified_job_url(row["posting_url"]), "outcome": outcome})
            return total
