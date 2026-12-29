"""SQLite persistence for the local queue and submission ledger."""

from contextlib import closing, contextmanager
from datetime import UTC, datetime, timedelta
import json
import re
import sqlite3
from time import monotonic, sleep, time
from urllib.parse import parse_qsl, quote, urlsplit
from uuid import uuid4

from answer_memory import NEGATIVES, REGISTRY, SEED_ALIASES, scope_values
from draft_rules import ALL_PROFILES

GREENHOUSE_HOSTS = {"job-boards.greenhouse.io", "boards.greenhouse.io"}
POSTING_PATH = re.compile(r"/([a-zA-Z0-9_-]+)/jobs/(\d+)/?")
HOSTED_APPLICATIONS = {"jobs.ashbyhq.com": "application", "jobs.lever.co": "apply", "jobs.eu.lever.co": "apply"}
HOSTED_POSTING_PATH = re.compile(r"/([a-zA-Z0-9_][a-zA-Z0-9_.-]*)/([a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})/(application|apply)/?")
LEGACY_HEADER = "| Applicant | Employer | Role | Posting keys | Posting URL | Status | First recorded UTC | Updated UTC | Submitted UTC | Attempt | Evidence |"
JOBRIGHT_HOSTS = {"jobright.ai", "www.jobright.ai"}
SCRAPE_JOB_ID = re.compile(r"[a-zA-Z0-9_-]{1,128}")
SCRAPE_HANDOFF_ID = re.compile(r"[a-f0-9]{32}")
SCRAPE_PUBLIC_HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}")
SCRAPE_URL_SAFE = "-._~:/?#[]@!$&'()*+,;=%"
SCRAPE_URL = re.compile(r"[a-zA-Z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+")
SCRAPE_JOB_COLUMNS = ("id, title, company, apply_url AS applyUrl, source_url AS sourceUrl, category, reason, canonical, "
                      "collected_at AS collectedAt, match_score AS matchScore")
SCRAPE_PAGE_SIZE = 100
SCRAPE_BATCH_SIZE = 1000
LINKEDIN_EXCLUDED = "linkedin-excluded"
REDIRECT_PARAMETERS = frozenset({
    "url", "u", "target", "dest", "destination", "redirect", "redirecturl", "redirecturi", "redirectto",
    "applyurl", "externalapplyurl", "originalposturl", "joburl", "link", "next", "continue",
})


def posting_key(url):
    route = urlsplit(url)
    if route.scheme != "https" or route.username or route.password or route.port:
        raise ValueError("Expected a public posting URL.")
    if route.hostname in GREENHOUSE_HOSTS:
        match = re.fullmatch(r"/(?:embed/)?([\w-]+)/jobs/(\d+)/?", route.path, re.ASCII)
        if match:
            return f"greenhouse/{match[1].lower()}/{match[2]}"
    return f"{route.hostname}{route.path.rstrip('/')}"


def scrape_url(value):
    if isinstance(value, str) and len(value) <= 2048 and SCRAPE_URL.fullmatch(value):
        try:
            route = urlsplit(value)
            port = route.port
            if (route.scheme in {"https", "http"} and not route.username and route.username is None
                    and route.hostname and len(route.hostname) <= 253 and SCRAPE_PUBLIC_HOST.fullmatch(route.hostname)
                    and (":" not in route.netloc or port)):
                return route
        except ValueError:
            pass
    raise ValueError("Enter a valid public application or JobRight URL.")


def supplied_destinations(route):
    return (value.strip() for key, value in parse_qsl(route.query)
            if key.lower().replace("_", "").replace("-", "") in REDIRECT_PARAMETERS)


def is_jobright_host(host):
    return host == "jobright.ai" or host.endswith(".jobright.ai")


def is_linkedin_job_url(value, depth=0):
    if not isinstance(value, str) or not value:
        return False
    try:
        route = urlsplit(value if not value.startswith("//") else "https:" + value)
        host = (route.hostname or "").rstrip(".")
    except ValueError:
        return False
    if route.scheme not in {"http", "https"}:
        return False
    if host in {"linkedin.com", "lnkd.in"} or host.endswith((".linkedin.com", ".lnkd.in")):
        return True
    return depth < 3 and len(value) <= 2048 and any(
        is_linkedin_job_url(destination, depth + 1) for destination in supplied_destinations(route))


def jobright_destination(route):
    urls = set()
    for destination in supplied_destinations(route):
        if destination.startswith("//"):
            destination = "https:" + destination
        destination = quote(destination, safe=SCRAPE_URL_SAFE)
        try:
            target = scrape_url(destination)
        except ValueError:
            continue
        if not is_jobright_host(target.hostname):
            urls.add(destination)
    return next(iter(urls)) if len(urls) == 1 else ""


def scrape_text(value, limit):
    if not isinstance(value, str) or len(value) > limit or value and not value.isprintable():
        raise ValueError("Invalid scraped job text.")
    return value.strip()


def scrape_ids(values, pattern):
    if (not isinstance(values, list) or len(values) > SCRAPE_BATCH_SIZE
            or any(not isinstance(value, str) or not pattern.fullmatch(value) for value in values)):
        raise ValueError("Invalid scraped job or handoff selection.")
    return values


def valid_match_score(value):
    return type(value) in (int, float) and 0 <= value <= 100


def scrape_applicant(value):
    if not isinstance(value, str) or not 1 <= len(value) <= 120 or value != value.strip() or re.search(r'[<>:"/\\|?*\x00-\x1f]', value):
        raise ValueError("Choose a valid applicant for the handoff.")
    return value


# Jobs kept by one browser profile across all of its windows; matches MAX_JOBS in queue.mjs.
MAX_QUEUE_JOBS = 1000
QUEUE_PAGE_BYTES = 512 * 1024
QUEUE_OPERATION_TTL = 24 * 60 * 60
QUEUE_OPERATION_ID = re.compile(r"[a-f0-9-]{36}")
DEFAULT_QUEUE_OWNER = "default"
HANDOFF_CLAIM_LEASE = timedelta(minutes=2)
# Job statuses in which a browser is working on the employer form (see extension/queue.mjs).
ACTIVE_ELSEWHERE = {"queued", "opening", "reading", "ready", "filling", "filled", "checking", "submitting",
                    "manual-submitting"}
# A claimed job in any non-waiting state on the claiming browser means that browser took
# ownership; other browsers' stale waiting copies should leave.
CLAIMED_ELSEWHERE = ACTIVE_ELSEWHERE | {"submitted", "skipped", "deferred", "attention", "uncertain"}


def queue_owner(value):
    """A browser profile's random queue identity, generated by the extension."""
    if value == DEFAULT_QUEUE_OWNER or (isinstance(value, str) and re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", value)):
        return value
    raise ValueError("Invalid browser identity.")


class QueueRevisionError(ValueError):
    pass


def queue_page(rows, encode):
    items, size, next_position = [], 0, None
    for position, row in rows:
        item = encode(row)
        item_size = len(json.dumps(item, ensure_ascii=False).encode("utf-8")) + 1
        if item_size > QUEUE_PAGE_BYTES:
            raise ValueError("A queue entry is too large for the companion to return.")
        if size + item_size > QUEUE_PAGE_BYTES or len(items) >= 250:
            next_position = position
            break
        size += item_size
        items.append(item)
    return items, next_position


class PilotStore:
    def __init__(self, path):
        self.path = path

    @contextmanager
    def transaction(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path, timeout=3)
        db.row_factory = sqlite3.Row
        try:
            deadline = monotonic() + 3
            while True:
                try:
                    if db.execute("PRAGMA journal_mode").fetchone()[0] != "wal":
                        db.execute("PRAGMA journal_mode = WAL")
                    break
                except sqlite3.OperationalError as error:
                    if error.sqlite_errorcode not in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED} or monotonic() >= deadline:
                        raise
                    sleep(0.025)
            db.execute("BEGIN IMMEDIATE")
            db.execute("""CREATE TABLE IF NOT EXISTS queue (
                job_id TEXT PRIMARY KEY, position INTEGER UNIQUE NOT NULL,
                payload TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS attempts (
                attempt_id TEXT PRIMARY KEY, applicant TEXT NOT NULL, posting_url TEXT NOT NULL,
                started_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, status TEXT NOT NULL,
                elapsed_ms INTEGER, reason TEXT NOT NULL, model_calls INTEGER NOT NULL,
                model_usage TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS attempt_labels (
                attempt_id TEXT PRIMARY KEY, employer TEXT NOT NULL, role TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS submissions (
                applicant TEXT NOT NULL, posting_key TEXT NOT NULL, posting_url TEXT NOT NULL,
                employer TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL,
                attempt_id TEXT NOT NULL, evidence TEXT NOT NULL, updated_at TEXT NOT NULL,
                PRIMARY KEY(applicant, posting_key))""")
            db.execute("""CREATE TABLE IF NOT EXISTS imports (
                name TEXT PRIMARY KEY, imported_at TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS model_calls (
                attempt_id TEXT PRIMARY KEY, started_at TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS field_traces (
                attempt_id TEXT NOT NULL, revision TEXT NOT NULL, phase TEXT NOT NULL,
                field_id TEXT NOT NULL, stage TEXT NOT NULL, payload TEXT NOT NULL,
                recorded_at TEXT NOT NULL,
                PRIMARY KEY (attempt_id, revision, phase, field_id, stage))""")
            db.execute("""CREATE TABLE IF NOT EXISTS answer_reviews (
                attempt_id TEXT NOT NULL, revision TEXT NOT NULL, phase TEXT NOT NULL, field_id TEXT NOT NULL,
                decision TEXT NOT NULL CHECK(decision IN ('approved', 'rejected')), updated_at TEXT NOT NULL,
                PRIMARY KEY (attempt_id, revision, phase, field_id))""")
            db.execute("""CREATE TABLE IF NOT EXISTS trace_cases (
                case_id TEXT PRIMARY KEY, applicant TEXT NOT NULL, question TEXT NOT NULL, widget TEXT NOT NULL,
                context TEXT NOT NULL, expected TEXT NOT NULL, created_at TEXT NOT NULL,
                UNIQUE(applicant, question, widget, context))""")
            db.execute("""CREATE TABLE IF NOT EXISTS prompt_traces (
                attempt_id TEXT PRIMARY KEY, payload TEXT NOT NULL, recorded_at TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS codex_batches (
                batch_id TEXT PRIMARY KEY, attempt_id TEXT, revision TEXT, phase TEXT,
                requested_model TEXT, started_at TEXT NOT NULL, finished_at TEXT, payload TEXT NOT NULL)""")
            db.execute("CREATE INDEX IF NOT EXISTS codex_batches_attempt ON codex_batches(attempt_id)")
            if db.execute("INSERT OR IGNORE INTO imports VALUES (?, ?)",
                          ("codex_usage_v1", datetime.now(UTC).isoformat())).rowcount:
                # Older traces kept only the latest batch per attempt. Never import cumulative browser counters.
                db.execute("""INSERT OR IGNORE INTO codex_batches
                    SELECT 'legacy:' || attempt_id, attempt_id, NULL, NULL, NULL, recorded_at, recorded_at,
                           json_object('status', json_extract(payload, '$.status'),
                                       'elapsed_ms', json_extract(payload, '$.elapsed_ms'),
                                       'usage', json_extract(payload, '$.usage'),
                                       'cost_usd', json_extract(payload, '$.cost_usd'))
                    FROM prompt_traces WHERE json_valid(payload) AND json_extract(payload, '$.batch_id') IS NULL""")
            db.execute("""CREATE TABLE IF NOT EXISTS evidence_vectors (
                applicant TEXT NOT NULL, corpus_version TEXT NOT NULL,
                position INTEGER NOT NULL, embedding BLOB NOT NULL,
                PRIMARY KEY (applicant, corpus_version, position))""")
            db.execute("""CREATE TABLE IF NOT EXISTS remembered_answers (
                memory_id TEXT PRIMARY KEY, applicant TEXT NOT NULL, kind TEXT NOT NULL,
                question_key TEXT NOT NULL, scope_key TEXT NOT NULL, payload TEXT NOT NULL,
                updated_at TEXT NOT NULL, UNIQUE(applicant, kind, question_key, scope_key))""")
            db.execute("""CREATE TABLE IF NOT EXISTS answer_keywords (
                applicant TEXT NOT NULL, keyword TEXT NOT NULL, memory_id TEXT NOT NULL,
                PRIMARY KEY(applicant, keyword, memory_id))""")
            db.execute("""CREATE TABLE IF NOT EXISTS answer_embeddings (
                applicant TEXT NOT NULL, memory_id TEXT NOT NULL, version TEXT NOT NULL,
                embedding BLOB NOT NULL, PRIMARY KEY(applicant, memory_id))""")
            db.execute("""CREATE TABLE IF NOT EXISTS field_key_registry (
                field_key TEXT PRIMARY KEY, category TEXT NOT NULL, risk_level TEXT NOT NULL,
                scope_policy TEXT NOT NULL, param_type TEXT, description TEXT NOT NULL, status TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS field_key_aliases (
                field_key TEXT NOT NULL, alias_normalized TEXT NOT NULL, source TEXT NOT NULL,
                embedding BLOB, created_at TEXT NOT NULL, PRIMARY KEY(field_key, alias_normalized))""")
            db.execute("""CREATE TABLE IF NOT EXISTS field_key_negatives (
                field_key TEXT NOT NULL, phrase TEXT NOT NULL, PRIMARY KEY(field_key, phrase))""")
            db.execute("""CREATE TABLE IF NOT EXISTS confirmed_answers (
                answer_id TEXT PRIMARY KEY, applicant_id TEXT NOT NULL, field_key TEXT NOT NULL, param TEXT NOT NULL,
                scope_type TEXT NOT NULL, scope_value TEXT NOT NULL, semantic_value TEXT NOT NULL,
                value_type TEXT NOT NULL, source TEXT NOT NULL, confirmed_at TEXT NOT NULL,
                version INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1)""")
            db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS active_confirmed_answer ON confirmed_answers
                (applicant_id, field_key, param, scope_type, scope_value) WHERE active = 1""")
            db.execute("""CREATE TABLE IF NOT EXISTS answer_memory_migration (
                applicant_id TEXT NOT NULL, memory_id TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL,
                PRIMARY KEY(applicant_id, memory_id))""")
            db.execute("""CREATE TABLE IF NOT EXISTS field_key_proposals (
                applicant_id TEXT NOT NULL, alias_normalized TEXT NOT NULL, field_key TEXT NOT NULL,
                created_at TEXT NOT NULL, PRIMARY KEY(applicant_id, alias_normalized))""")
            db.execute("""CREATE TABLE IF NOT EXISTS answer_embedding_updates (
                id INTEGER PRIMARY KEY CHECK(id = 1), generation INTEGER NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS rules (
                rule_id TEXT NOT NULL, version INTEGER NOT NULL, applicant TEXT NOT NULL,
                field_key TEXT NOT NULL, trigger_label TEXT NOT NULL, widget TEXT NOT NULL,
                action TEXT NOT NULL, instruction TEXT NOT NULL, value TEXT NOT NULL,
                created_at TEXT NOT NULL, PRIMARY KEY (rule_id, version))""")
            db.execute("""CREATE TABLE IF NOT EXISTS custom_topics (
                topic_id TEXT PRIMARY KEY, applicant TEXT NOT NULL, label TEXT NOT NULL,
                phrases TEXT NOT NULL, updated_at TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS default_draft_rules (
                version INTEGER PRIMARY KEY, instruction TEXT NOT NULL, created_at TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS draft_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                basis_check_enabled INTEGER NOT NULL CHECK (basis_check_enabled IN (0, 1)))""")
            db.execute("""CREATE TABLE IF NOT EXISTS question_topics (
                question_key TEXT PRIMARY KEY, topic_id TEXT NOT NULL, label TEXT NOT NULL,
                question TEXT NOT NULL, widget TEXT NOT NULL, prototype INTEGER NOT NULL)""")
            db.execute("""CREATE INDEX IF NOT EXISTS question_topics_prototypes
                ON question_topics(prototype, widget)""")
            db.execute("""CREATE TABLE IF NOT EXISTS scraped_jobs (
                id TEXT NOT NULL, applicant TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL, company TEXT NOT NULL,
                apply_url TEXT NOT NULL, source_url TEXT NOT NULL,
                category TEXT NOT NULL CHECK (category IN ('checking', 'one-page', 'complex')),
                reason TEXT NOT NULL, canonical TEXT NOT NULL, collected_at TEXT NOT NULL,
                PRIMARY KEY (id, applicant))""")
            scraped_columns = {row[1] for row in db.execute("PRAGMA table_info(scraped_jobs)")}
            if "applicant" not in scraped_columns:
                db.execute("ALTER TABLE scraped_jobs RENAME TO scraped_jobs_legacy")
                db.execute("""CREATE TABLE scraped_jobs (
                    id TEXT NOT NULL, applicant TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL, company TEXT NOT NULL,
                    apply_url TEXT NOT NULL, source_url TEXT NOT NULL,
                    category TEXT NOT NULL CHECK (category IN ('checking', 'one-page', 'complex')),
                    reason TEXT NOT NULL, canonical TEXT NOT NULL, collected_at TEXT NOT NULL,
                    PRIMARY KEY (id, applicant))""")
                db.execute("""INSERT INTO scraped_jobs (id, applicant, title, company, apply_url, source_url,
                    category, reason, canonical, collected_at)
                    SELECT id, '', title, company, apply_url, source_url,
                    category, reason, canonical, collected_at FROM scraped_jobs_legacy""")
                db.execute("DROP TABLE scraped_jobs_legacy")
            if "discovery" not in scraped_columns:
                db.execute("ALTER TABLE scraped_jobs ADD COLUMN discovery TEXT")
            if "applicant" not in scraped_columns or "variant" not in scraped_columns:
                db.execute("ALTER TABLE scraped_jobs ADD COLUMN variant TEXT")
            if "applicant" not in scraped_columns or "match_score" not in scraped_columns:
                db.execute("ALTER TABLE scraped_jobs ADD COLUMN match_score REAL CHECK (match_score BETWEEN 0 AND 100)")
            db.execute("""CREATE TABLE IF NOT EXISTS scrape_handoffs (
                id TEXT PRIMARY KEY, applicant TEXT NOT NULL, posting_key TEXT NOT NULL,
                source_id TEXT NOT NULL, canonical TEXT NOT NULL, created_at TEXT NOT NULL,
                acknowledged_at TEXT, UNIQUE (applicant, posting_key))""")
            db.execute("""CREATE INDEX IF NOT EXISTS scrape_handoffs_pending
                ON scrape_handoffs(applicant) WHERE acknowledged_at IS NULL""")
            handoff_columns = {row[1] for row in db.execute("PRAGMA table_info(scrape_handoffs)")}
            if "claimed_by" not in handoff_columns:
                db.execute("ALTER TABLE scrape_handoffs ADD COLUMN claimed_by TEXT")
                db.execute("ALTER TABLE scrape_handoffs ADD COLUMN claimed_at TEXT")
            if "retry_at" not in handoff_columns:
                db.execute("ALTER TABLE scrape_handoffs ADD COLUMN retry_at REAL NOT NULL DEFAULT 0")
                db.execute("ALTER TABLE scrape_handoffs ADD COLUMN failures INTEGER NOT NULL DEFAULT 0")
                db.execute("ALTER TABLE scrape_handoffs ADD COLUMN rejection_reason TEXT")
            if "details" not in handoff_columns:
                db.execute("ALTER TABLE scrape_handoffs ADD COLUMN details TEXT")
            # Each browser profile keeps its own application queue. The legacy table holds a single shared queue.
            # Waiting jobs shared by every browser for an applicant. A browser claims a job before opening it.
            db.execute("""CREATE TABLE IF NOT EXISTS shared_queue (
                applicant TEXT NOT NULL, posting_key TEXT NOT NULL, canonical TEXT NOT NULL, url TEXT NOT NULL,
                title TEXT, company TEXT, added_by TEXT NOT NULL, added_at TEXT NOT NULL,
                claimed_by TEXT, claimed_at TEXT, PRIMARY KEY (applicant, posting_key))""")
            db.execute("""CREATE TABLE IF NOT EXISTS browser_queue (
                owner TEXT NOT NULL, job_id TEXT NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL,
                PRIMARY KEY (owner, job_id), UNIQUE (owner, position))""")
            db.execute("""CREATE TABLE IF NOT EXISTS browser_queue_revision (
                owner TEXT PRIMARY KEY, revision INTEGER NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS browser_queue_operation (
                owner TEXT, operation TEXT, revision INTEGER NOT NULL, created REAL NOT NULL,
                PRIMARY KEY(owner, operation))""")
            db.execute("""CREATE TABLE IF NOT EXISTS browser_queue_chunk (
                owner TEXT, operation TEXT, part INTEGER NOT NULL, body TEXT NOT NULL, created REAL NOT NULL,
                PRIMARY KEY(owner, operation, part))""")
            db.execute("""CREATE TABLE IF NOT EXISTS shared_queue_dismissal (
                applicant TEXT, posting_key TEXT, dismissed_at REAL NOT NULL,
                PRIMARY KEY(applicant, posting_key))""")
            import platform_client
            platform_client.initialize(db)
            import sheet_sync
            sheet_sync.initialize(db)
            yield db
            db.commit()
        finally:
            db.close()

    def load_queue(self, owner=DEFAULT_QUEUE_OWNER):
        owner = queue_owner(owner)
        with self.transaction() as db:
            self.adopt_legacy_queue(db, owner)
            return [json.loads(row["payload"]) for row in db.execute(
                "SELECT payload FROM browser_queue WHERE owner = ? ORDER BY position", (owner,))]

    @staticmethod
    def queue_revision(db, owner):
        row = db.execute("SELECT revision FROM browser_queue_revision WHERE owner=?", (owner,)).fetchone()
        return row[0] if row else 0

    @staticmethod
    def set_queue_revision(db, owner, revision):
        db.execute("""INSERT INTO browser_queue_revision VALUES (?, ?)
            ON CONFLICT(owner) DO UPDATE SET revision=excluded.revision""", (owner, revision))

    def load_queue_page(self, owner, offset, revision):
        owner = queue_owner(owner)
        if type(offset) is not int or not 0 <= offset <= MAX_QUEUE_JOBS:
            raise ValueError("Invalid queue page offset.")
        with self.transaction() as db:
            self.adopt_legacy_queue(db, owner)
            current = self.queue_revision(db, owner)
            if revision is not None and (type(revision) is not int or revision != current):
                raise QueueRevisionError("The queue changed while loading. Refresh the queue.")
            rows = db.execute("""SELECT position, payload FROM browser_queue
                WHERE owner=? AND position>=? ORDER BY position LIMIT 251""", (owner, offset))
            jobs, next_offset = queue_page(rows, json.loads)
            return {"queueProtocol": 1, "revision": current, "jobs": jobs, "nextOffset": next_offset}

    def load_all_queues(self):
        """Every browser's saved jobs, for read-only reports such as the replay harness."""
        with self.transaction() as db:
            return [json.loads(row["payload"]) for row in db.execute(
                "SELECT payload FROM browser_queue ORDER BY owner, position")]

    @staticmethod
    def live_claim(db, row, owner, now):
        """A claim by another browser counts while that browser works on the job or within the claim lease."""
        if not row or not row["claimed_by"] or row["claimed_by"] == owner:
            return False
        if row["claimed_at"] and row["claimed_at"] >= (now - HANDOFF_CLAIM_LEASE).isoformat():
            return True
        for (payload,) in db.execute("SELECT payload FROM browser_queue WHERE owner = ?", (row["claimed_by"],)):
            job = json.loads(payload)
            if (job.get("applicant") == row["applicant"] and job.get("canonical") == row["canonical"]
                    and job.get("status") in ACTIVE_ELSEWHERE):
                return True
        return False

    @staticmethod
    def publish_shared_job(db, owner, applicant, job, now):
        canonical, url = job.get("canonical"), job.get("url")
        if not isinstance(canonical, str) or not isinstance(url, str) or len(url) > 2048:
            raise ValueError("Each shared job needs its posting URL.")
        title, company = (job.get(key) if isinstance(job.get(key), str) else None for key in ("title", "company"))
        key = posting_key(canonical)
        db.execute("""INSERT OR IGNORE INTO shared_queue
            (applicant, posting_key, canonical, url, title, company, added_by, added_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM shared_queue_dismissal WHERE applicant=? AND posting_key=?)""",
                   (applicant, key, canonical, url, title and title[:240],
                    company and company[:160], owner, now.isoformat(), applicant, key))

    @classmethod
    def publish_waiting_job(cls, db, owner, job, now):
        applicant = job.get("applicant")
        if (job.get("status") != "waiting" or job.get("mode") not in {"single", "auto"}
                or job.get("platform") or job.get("source") == "shared" or not isinstance(applicant, str)
                or not applicant.strip()):
            return
        try:
            cls.publish_shared_job(db, owner, applicant, job, now)
        except ValueError:
            # Older queue snapshots can contain listings without a usable posting URL.
            pass

    @classmethod
    def recover_unpublished_waiting_jobs(cls, db, now):
        if not db.execute("INSERT OR IGNORE INTO imports VALUES (?, ?)",
                          ("shared_waiting_jobs_v1", now.isoformat())).rowcount:
            return
        for owner, payload in db.execute("""SELECT owner, payload FROM browser_queue
                WHERE json_extract(payload,'$.status')='waiting' ORDER BY owner, position"""):
            cls.publish_waiting_job(db, owner, json.loads(payload), now)

    def clear_applicant_queue(self, owner, applicant):
        owner = queue_owner(owner)
        applicant = scrape_applicant(applicant)
        now = time()
        with self.transaction() as db:
            self.adopt_legacy_queue(db, owner)
            rows = db.execute("""SELECT owner, job_id, json_extract(payload,'$.canonical')
                FROM browser_queue WHERE json_extract(payload,'$.applicant')=?""",
                              (applicant,)).fetchall()
            self.dismiss_postings(db, applicant, {url for _, _, url in rows if isinstance(url, str) and url})
            db.execute("""INSERT OR IGNORE INTO shared_queue_dismissal (applicant, posting_key, dismissed_at)
                SELECT applicant, posting_key, ? FROM shared_queue WHERE applicant=?""", (now, applicant))
            db.execute("""UPDATE scrape_handoffs SET acknowledged_at=?, rejection_reason='cleared'
                WHERE applicant=? AND acknowledged_at IS NULL""", (datetime.now(UTC).isoformat(), applicant))
            db.executemany("DELETE FROM browser_queue WHERE owner=? AND job_id=?",
                           ((browser, job_id) for browser, job_id, _ in rows))
            for browser in {row[0] for row in rows}:
                remaining = db.execute("SELECT rowid FROM browser_queue WHERE owner=? ORDER BY position",
                                       (browser,)).fetchall()
                db.executemany("UPDATE browser_queue SET position=? WHERE rowid=?",
                               ((i, row[0]) for i, row in enumerate(remaining)))
                self.set_queue_revision(db, browser, self.queue_revision(db, browser) + 1)
            return {"removed": len(rows), "revision": self.queue_revision(db, owner)}

    def dispatch_pending(self, owner, applicant, job_id):
        with self.transaction() as db:
            return bool(db.execute("""SELECT 1 FROM browser_queue WHERE owner=? AND job_id=?
                AND json_extract(payload,'$.applicant')=? AND json_extract(payload,'$.status')='submitting'""",
                                   (queue_owner(owner), job_id, scrape_applicant(applicant))).fetchone())

    def shared_sync(self, owner, applicant, publish, waiting, *, paged=False, after=0, include_pull=True):
        """Publish this browser's waiting jobs, return unclaimed jobs from the shared list, and report
        waiting jobs that another browser has taken."""
        owner = queue_owner(owner)
        if (not isinstance(applicant, str) or not applicant.strip() or not isinstance(publish, list) or len(publish) > MAX_QUEUE_JOBS
                or not isinstance(waiting, list) or len(waiting) > MAX_QUEUE_JOBS
                or any(not isinstance(job, dict) for job in publish) or any(not isinstance(url, str) for url in waiting)):
            raise ValueError("Invalid shared queue sync.")
        if type(after) is not int or after < 0 or type(include_pull) is not bool:
            raise ValueError("Invalid shared queue page.")
        now = datetime.now(UTC)
        with self.transaction() as db:
            revision = self.queue_revision(db, owner)
            for job in publish:
                self.publish_shared_job(db, owner, applicant, job, now)
            pull, next_after = [], None
            if include_pull:
                if after == 0:
                    self.recover_unpublished_waiting_jobs(db, now)
                rows = db.execute("""SELECT q.rowid, q.canonical, q.url, q.title, q.company FROM shared_queue q
                    WHERE q.applicant=? AND q.claimed_by IS NULL AND q.rowid>?
                    AND NOT EXISTS (SELECT 1 FROM shared_queue_dismissal d
                        WHERE d.applicant=q.applicant AND d.posting_key=q.posting_key)
                    ORDER BY q.rowid LIMIT ?""", (applicant, after, 251 if paged else MAX_QUEUE_JOBS))
                items = ((row["rowid"], {k: row[k] for k in ("canonical", "url", "title", "company") if row[k]})
                         for row in rows)
                if paged:
                    pull, next_row = queue_page(items, lambda item: item)
                    next_after = next_row - 1 if next_row is not None else None
                else:
                    pull = [item for _, item in items]
            taken = []
            for canonical in waiting:
                key = posting_key(canonical)
                if db.execute("SELECT 1 FROM shared_queue_dismissal WHERE applicant=? AND posting_key=?",
                              (applicant, key)).fetchone():
                    taken.append(canonical)
                    continue
                row = db.execute("SELECT * FROM shared_queue WHERE applicant = ? AND posting_key = ?",
                                 (applicant, key)).fetchone()
                if self.live_claim(db, row, owner, now):
                    taken.append(canonical)
                elif row and row["claimed_by"] and row["claimed_by"] != owner:
                    for (payload,) in db.execute("SELECT payload FROM browser_queue WHERE owner = ?",
                                                 (row["claimed_by"],)):
                        job = json.loads(payload)
                        if (job.get("applicant") == row["applicant"] and job.get("canonical") == row["canonical"]
                                and job.get("status") in CLAIMED_ELSEWHERE):
                            taken.append(canonical)
                            break
        return {"pull": pull, "taken": taken, **({"nextAfter": next_after, "queueRevision": revision} if paged else {})}

    def shared_claim(self, owner, applicant, canonical, url=None):
        """Claim a posting for this browser before opening it. False when another browser is working on it."""
        owner = queue_owner(owner)
        if not isinstance(applicant, str) or not isinstance(canonical, str):
            raise ValueError("Provide the applicant and posting.")
        now = datetime.now(UTC)
        key = posting_key(canonical)
        with self.transaction() as db:
            if db.execute("SELECT 1 FROM shared_queue_dismissal WHERE applicant=? AND posting_key=?",
                          (applicant, key)).fetchone():
                return False
            row = db.execute("SELECT * FROM shared_queue WHERE applicant = ? AND posting_key = ?", (applicant, key)).fetchone()
            if self.live_claim(db, row, owner, now):
                return False
            db.execute("""INSERT INTO shared_queue (applicant, posting_key, canonical, url, added_by, added_at, claimed_by, claimed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(applicant, posting_key) DO UPDATE SET claimed_by = excluded.claimed_by,
                claimed_at = excluded.claimed_at""",
                       (applicant, key, canonical, url if isinstance(url, str) else canonical, owner, now.isoformat(),
                        owner, now.isoformat()))
        return True

    def shared_dismiss(self, owner, applicant, canonicals):
        """Claim multiple postings at once so they leave the shared pull results."""
        owner = queue_owner(owner)
        if not isinstance(applicant, str) or not isinstance(canonicals, list):
            raise ValueError("Provide the applicant and posting list.")
        with self.transaction() as db:
            self.dismiss_postings(db, applicant, canonicals)

    @staticmethod
    def dismiss_postings(db, applicant, canonicals):
        for canonical in canonicals:
            try:
                key = posting_key(canonical)
            except ValueError:
                continue
            db.execute("""INSERT INTO shared_queue_dismissal VALUES (?, ?, ?)
                ON CONFLICT(applicant, posting_key) DO UPDATE SET dismissed_at=excluded.dismissed_at""",
                       (applicant, key, time()))

    def queue_active_elsewhere(self, owner, applicant, canonical):
        """Whether another browser is already preparing or submitting this applicant's posting."""
        owner = queue_owner(owner)
        if not isinstance(applicant, str) or not isinstance(canonical, str):
            raise ValueError("Provide the applicant and posting.")
        with self.transaction() as db:
            for row in db.execute("SELECT payload FROM browser_queue WHERE owner != ?", (owner,)):
                job = json.loads(row["payload"])
                if (job.get("applicant") == applicant and job.get("canonical") == canonical
                        and job.get("status") in ACTIVE_ELSEWHERE):
                    return True
        return False

    def adopt_legacy_queue(self, db, owner):
        """The first browser to open after the per-browser upgrade receives the previously shared queue."""
        legacy = db.execute("SELECT job_id, position, payload FROM queue ORDER BY position").fetchall()
        if owner != DEFAULT_QUEUE_OWNER:
            # Saves from an extension version without browser identities, made before it reloaded.
            legacy += db.execute("SELECT job_id, position, payload FROM browser_queue WHERE owner = ? ORDER BY position",
                                 (DEFAULT_QUEUE_OWNER,)).fetchall()
            db.execute("DELETE FROM browser_queue WHERE owner = ?", (DEFAULT_QUEUE_OWNER,))
        if not legacy:
            return
        offset = db.execute("SELECT COALESCE(MAX(position) + 1, 0) FROM browser_queue WHERE owner = ?",
                            (owner,)).fetchone()[0]
        db.executemany("INSERT OR IGNORE INTO browser_queue VALUES (?, ?, ?, ?)",
                       ((owner, row["job_id"], offset + index, row["payload"]) for index, row in enumerate(legacy)))
        db.execute("DELETE FROM queue")
        self.set_queue_revision(db, owner, self.queue_revision(db, owner) + 1)

    def scrape_upsert(self, job, applicant=None, scope=None):
        if not isinstance(job, dict):
            raise ValueError("Invalid scraped job.")
        identity = job.get("id")
        if not isinstance(identity, str) or not SCRAPE_JOB_ID.fullmatch(identity):
            raise ValueError("Invalid JobRight job identity.")
        title = scrape_text(job.get("title", ""), 300)
        company = scrape_text(job.get("company", ""), 200)
        score = job.get("matchScore")
        if score is not None and not valid_match_score(score):
            raise ValueError("Invalid JobRight match score.")
        source_url = job.get("sourceUrl")
        source = scrape_url(source_url)
        if (source.scheme != "https" or source.netloc not in JOBRIGHT_HOSTS
                or source.path.rstrip("/") != f"/jobs/info/{identity}"):
            raise ValueError("The JobRight URL does not match the collected job.")
        apply_url = job.get("applyUrl")
        if apply_url is None:
            apply_url = ""
        unusable = False
        linkedin = isinstance(apply_url, str) and is_linkedin_job_url(apply_url.strip())
        if apply_url != "":
            # Employer links sometimes carry spaces, pipes or non-ASCII text; encode those before checking.
            apply_url = quote(apply_url.strip(), safe=SCRAPE_URL_SAFE) if isinstance(apply_url, str) else ""
            try:
                route = scrape_url(apply_url)
                if is_jobright_host(route.hostname):
                    destination = jobright_destination(route)
                    if not linkedin or is_linkedin_job_url(destination):
                        apply_url = destination
            except ValueError:
                # Keep the listing: an unusable employer link must not stop collection.
                apply_url, unusable = "", True
        if linkedin:
            category, reason = "complex", LINKEDIN_EXCLUDED
        else:
            category, reason = ("checking", "") if apply_url else ("complex", "unusable-link" if unusable else "missing-link")
        applicant_name = applicant or ""
        with self.transaction() as db:
            if apply_url and applicant_name:
                from cafe_store import existing_capture
                prior = existing_capture(db, applicant_name, scope, apply_url, score)
                if prior:
                    return prior
            row = db.execute(f"""INSERT INTO scraped_jobs
                (id, applicant, title, company, apply_url, source_url, category, reason, canonical, collected_at, match_score)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
                ON CONFLICT(id, applicant) DO UPDATE SET title = excluded.title, company = excluded.company,
                    source_url = excluded.source_url,
                    apply_url = COALESCE(NULLIF(excluded.apply_url, ''), scraped_jobs.apply_url),
                    match_score = COALESCE(excluded.match_score, scraped_jobs.match_score),
                    category = CASE WHEN excluded.reason != '{LINKEDIN_EXCLUDED}' AND
                                         (excluded.apply_url = '' OR scraped_jobs.apply_url = excluded.apply_url)
                                    THEN scraped_jobs.category ELSE excluded.category END,
                    reason = CASE WHEN excluded.reason != '{LINKEDIN_EXCLUDED}' AND
                                       (excluded.apply_url = '' OR scraped_jobs.apply_url = excluded.apply_url)
                                  THEN scraped_jobs.reason ELSE excluded.reason END,
                    canonical = CASE WHEN excluded.reason != '{LINKEDIN_EXCLUDED}' AND
                                          (excluded.apply_url = '' OR scraped_jobs.apply_url = excluded.apply_url)
                                     THEN scraped_jobs.canonical ELSE '' END,
                    variant = CASE WHEN excluded.reason != '{LINKEDIN_EXCLUDED}' AND
                                        (excluded.apply_url = '' OR scraped_jobs.apply_url = excluded.apply_url)
                                   THEN scraped_jobs.variant ELSE NULL END
                RETURNING {SCRAPE_JOB_COLUMNS}""", (identity, applicant_name, title, company, apply_url, source_url, category, reason,
                                                    datetime.now(UTC).isoformat(), score)).fetchone()
            if scope is not None:
                from platform_client import capture
                return capture(db, applicant, scope, dict(row))
            return dict(row)

    def scrape_list(self, before=None, *, pending=False, applicant=None, scope=None):
        if before is not None and (type(before) is not int or not 0 < before < 2**63):
            raise ValueError("Invalid scraper page cursor.")
        if scope is not None:
            from platform_client import binding_for
            with self.transaction() as db:
                binding_for(db, applicant, scope)
                db.create_function("is_linkedin_job_url", 1, is_linkedin_job_url, deterministic=True)
                rows = db.execute("""SELECT rowid, job FROM platform_capture WHERE scope=? AND rowid < ?
                    AND NOT is_linkedin_job_url(url) AND json_extract(job,'$.reason') IS NOT ?
                    AND (?=0 OR json_extract(job,'$.category')='checking' OR
                    json_extract(job,'$.reason') IN ('Unsupported application destination.',
                    'The application redirected outside the expected posting.'))
                    ORDER BY rowid DESC LIMIT ?""",
                                  (scope, before or 2**63-1, LINKEDIN_EXCLUDED, pending, SCRAPE_PAGE_SIZE+1)).fetchall()
                return {"jobs": [json.loads(row["job"]) for row in rows[:SCRAPE_PAGE_SIZE]],
                        **({"nextBefore": rows[SCRAPE_PAGE_SIZE-1]["rowid"]} if len(rows) > SCRAPE_PAGE_SIZE else {})}
        if not self.path.exists():
            return {"jobs": []}
        applicant_name = applicant or ""
        candidates = """AND (category = 'checking' OR (category = 'complex' AND reason IN (
            'Unsupported application destination.', 'The application redirected outside the expected posting.')))""" if pending else ""
        try:
            # WAL readers can show the last committed inbox while Apply or Scrape writes.
            with closing(sqlite3.connect(self.path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
                db.row_factory = sqlite3.Row
                db.create_function("is_linkedin_job_url", 1, is_linkedin_job_url, deterministic=True)
                fields = {row[1] for row in db.execute("PRAGMA table_info(scraped_jobs)")}
                has_score = "match_score" in fields
                columns = SCRAPE_JOB_COLUMNS if has_score else SCRAPE_JOB_COLUMNS.replace("match_score AS", "NULL AS")
                if "discovery" in fields:
                    columns += ", discovery"
                rows = db.execute(f"""SELECT rowid, {columns} FROM scraped_jobs
                    WHERE applicant = ? AND rowid < ? AND NOT is_linkedin_job_url(apply_url) AND reason != ?
                    {candidates} ORDER BY rowid DESC LIMIT ?""",
                                  (applicant_name, before or 2**63 - 1, LINKEDIN_EXCLUDED, SCRAPE_PAGE_SIZE + 1)).fetchall()
        except sqlite3.OperationalError as error:
            if str(error) == "no such table: scraped_jobs":
                return {"jobs": []}
            raise
        page = {"jobs": [{key: row[key] for key in row.keys() if key != "rowid"} for row in rows[:SCRAPE_PAGE_SIZE]]}
        for job in page["jobs"]:
            if metadata := job.pop("discovery", None):
                job.update(json.loads(metadata))
        if len(rows) > SCRAPE_PAGE_SIZE:
            page["nextBefore"] = rows[SCRAPE_PAGE_SIZE - 1]["rowid"]
        return page

    def scrape_classify(self, identity, apply_url, category, reason, canonical=None, *,
                        applicant=None, scope=None, variant="hosted"):
        if not isinstance(identity, str) or not SCRAPE_JOB_ID.fullmatch(identity):
            raise ValueError("Invalid JobRight job identity.")
        if apply_url is None:
            apply_url = ""
        if apply_url != "":
            scrape_url(apply_url)
        if category not in ("one-page", "complex") or category == "one-page" and (not apply_url or not canonical):
            raise ValueError("Invalid scraped job classification.")
        reason = scrape_text(reason, 160)
        if is_linkedin_job_url(apply_url) or reason == LINKEDIN_EXCLUDED:
            category, reason, canonical = "complex", LINKEDIN_EXCLUDED, ""
        if not apply_url:
            reason = "missing-link"
        canonical = "" if canonical is None else canonical
        if canonical != "":
            route = scrape_url(canonical)
            if route.netloc == "job-boards.greenhouse.io":
                valid_path = POSTING_PATH.fullmatch(route.path)
            else:
                match = HOSTED_POSTING_PATH.fullmatch(route.path)
                valid_path = match and HOSTED_APPLICATIONS.get(route.netloc) == match[3]
            if not apply_url or route.scheme != "https" or route.query or route.fragment or not valid_path:
                raise ValueError("Invalid verified hosted application URL.")
        if variant not in {"hosted", "greenhouse_embed"}:
            raise ValueError("Invalid application variant.")
        with self.transaction() as db:
            from platform_client import classify_captures
            scoped = classify_captures(db, identity, apply_url, category, reason, canonical, variant, applicant, scope)
            if scope is not None and scoped is None:
                prior = db.execute("SELECT job FROM platform_capture WHERE scope=? AND source_id=?", (scope, identity)).fetchone()
                if not prior:
                    raise ValueError("The captured job no longer exists for this applicant.")
                return {"job": json.loads(prior[0]), "stale": True}
            applicant_name = applicant or ""
            row = db.execute(f"""UPDATE scraped_jobs SET category = ?, reason = ?, canonical = ?, variant = ?
                WHERE id = ? AND applicant = ? AND apply_url = ? RETURNING {SCRAPE_JOB_COLUMNS}""",
                             (category, reason, canonical, variant, identity, applicant_name, apply_url)).fetchone()
            if scope is not None:
                return {"job": scoped}
            if row:
                return {"job": dict(row)}
            row = db.execute(f"SELECT {SCRAPE_JOB_COLUMNS} FROM scraped_jobs WHERE id = ? AND applicant = ?",
                             (identity, applicant_name)).fetchone()
            if not row:
                raise ValueError("The scraped job no longer exists.")
            return {"job": dict(row), "stale": True}

    def scrape_clear(self, category, *, applicant=None, scope=None, below_score=None):
        """Remove one finished category or its scored jobs below the given cutoff."""
        if category not in ("one-page", "complex"):
            raise ValueError("Choose the one-page or other job list to clear.")
        if below_score is not None and not valid_match_score(below_score):
            raise ValueError("Enter a match score from 0 to 100.")
        with self.transaction() as db:
            db.create_function("is_linkedin_job_url", 1, is_linkedin_job_url, deterministic=True)
            if scope is not None:
                from platform_client import binding_for
                binding_for(db, applicant, scope)
                return db.execute("""DELETE FROM platform_capture WHERE scope=? AND json_extract(job,'$.category')=?
                    AND json_extract(job,'$.reason') IS NOT ? AND NOT is_linkedin_job_url(url)
                    AND (? IS NULL OR (json_type(job,'$.matchScore') IN ('integer', 'real')
                        AND json_extract(job,'$.matchScore') < ?))""",
                                  (scope, category, LINKEDIN_EXCLUDED, below_score, below_score)).rowcount
            applicant_name = applicant or ""
            return db.execute("""DELETE FROM scraped_jobs WHERE category=? AND applicant=? AND reason != ?
                AND NOT is_linkedin_job_url(apply_url) AND (? IS NULL OR match_score < ?)""",
                              (category, applicant_name, LINKEDIN_EXCLUDED, below_score, below_score)).rowcount

    def scrape_handoff_add(self, applicant, job_ids):
        applicant = scrape_applicant(applicant)
        job_ids = scrape_ids(job_ids, SCRAPE_JOB_ID)
        result = {"accepted": 0, "duplicates": 0, "skipped": 0, "processedJobIds": []}
        now = datetime.now(UTC).isoformat()
        with self.transaction() as db:
            for identity in dict.fromkeys(job_ids):
                row = db.execute("""SELECT category, reason, canonical, apply_url, title, company, variant FROM scraped_jobs WHERE id = ?
                    AND applicant IN (?, '') ORDER BY (applicant=?) DESC LIMIT 1""", (identity, applicant, applicant)).fetchone()
                if (not row or row["category"] != "one-page" or row["reason"] == LINKEDIN_EXCLUDED
                        or is_linkedin_job_url(row["apply_url"])):
                    result["skipped"] += 1
                    continue
                canonical = row["canonical"]
                details = json.dumps({"title": row["title"], "company": row["company"],
                                      "applyUrl": row["apply_url"], "applicationVariant": row["variant"]})
                inserted = db.execute("""INSERT INTO scrape_handoffs (id, applicant, posting_key, source_id, canonical, created_at, details)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(applicant, posting_key) DO NOTHING""", (uuid4().hex, applicant,
                        posting_key(canonical), identity, canonical, now, details)).rowcount
                result["accepted" if inserted else "duplicates"] += 1
                result["processedJobIds"].append(identity)
        return result

    def scrape_handoff_list(self, applicant, owner=DEFAULT_QUEUE_OWNER):
        applicant, owner = scrape_applicant(applicant), queue_owner(owner)
        now = datetime.now(UTC)
        with self.transaction() as db:
            # Claim pending handoffs for this browser so two Apply browsers never import the same job.
            # An unacknowledged claim expires, so a browser that closes mid-import does not strand jobs.
            db.execute("""UPDATE scrape_handoffs SET claimed_by = ?, claimed_at = ?
                WHERE rowid IN (SELECT rowid FROM scrape_handoffs WHERE applicant = ? AND acknowledged_at IS NULL
                    AND retry_at<=? AND (claimed_by IS NULL OR claimed_by = ? OR claimed_at < ?)
                    ORDER BY rowid LIMIT ?)""",
                       (owner, now.isoformat(), applicant, now.timestamp(), owner, (now - HANDOFF_CLAIM_LEASE).isoformat(), SCRAPE_PAGE_SIZE))
            return [dict(row) for row in db.execute("""SELECT h.id, h.canonical AS url, h.canonical,
                h.source_id AS sourceId, h.created_at AS createdAt,
                COALESCE(json_extract(h.details,'$.title'),j.title) AS title,
                COALESCE(json_extract(h.details,'$.company'),j.company) AS company,
                COALESCE(json_extract(h.details,'$.applyUrl'),j.apply_url) AS applyUrl,
                COALESCE(json_extract(h.details,'$.applicationVariant'),j.variant) AS applicationVariant
                FROM scrape_handoffs AS h LEFT JOIN scraped_jobs AS j ON j.rowid = (
                    SELECT rowid FROM scraped_jobs WHERE id=h.source_id AND canonical=h.canonical AND applicant IN (h.applicant, '')
                    ORDER BY applicant DESC LIMIT 1)
                WHERE h.applicant = ? AND h.acknowledged_at IS NULL AND h.claimed_by = ?
                AND h.retry_at<=? ORDER BY h.rowid LIMIT ?""", (applicant, owner, now.timestamp(), SCRAPE_PAGE_SIZE))]

    def scrape_handoff_ack(self, applicant, ids, owner=None, rejected=(), retry=()):
        applicant = scrape_applicant(applicant)
        ids = scrape_ids(ids, SCRAPE_HANDOFF_ID)
        rejected = scrape_ids(list(rejected), SCRAPE_HANDOFF_ID)
        retry = scrape_ids(list(retry), SCRAPE_HANDOFF_ID)
        owner = queue_owner(owner) if owner is not None else None
        now = datetime.now(UTC)
        match = "WHERE applicant=? AND id=? AND acknowledged_at IS NULL AND (? IS NULL OR claimed_by=?)"
        with self.transaction() as db:
            count = db.executemany("UPDATE scrape_handoffs SET acknowledged_at=? " + match,
                                   ((now.isoformat(), applicant, identity, owner, owner) for identity in ids)).rowcount
            db.executemany("UPDATE scrape_handoffs SET acknowledged_at=?, rejection_reason='invalid_posting' " + match,
                           ((now.isoformat(), applicant, identity, owner, owner) for identity in rejected))
            db.executemany("""UPDATE scrape_handoffs SET claimed_by=NULL, claimed_at=NULL, failures=failures+1,
                retry_at=? + min(1800, 60 * (1 << failures)),
                rejection_reason=CASE WHEN failures>=5 THEN 'history_unavailable' ELSE NULL END,
                acknowledged_at=CASE WHEN failures>=5 THEN ? ELSE NULL END """ + match,
                           ((now.timestamp(), now.isoformat(), applicant, identity, owner, owner) for identity in retry))
            return count

    def claim_model(self, attempt_id):
        with self.transaction() as db:
            return db.execute("INSERT OR IGNORE INTO model_calls VALUES (?, ?)",
                              (attempt_id, datetime.now(UTC).isoformat())).rowcount == 1

    def trace_preview(self, attempt, phase, revision, fields, classifications, answers):
        now = datetime.now(UTC).isoformat()
        rows = ((attempt, revision, phase, identity, stage, json.dumps(payload), now)
                for stage, records in (("extract", fields), ("classify", classifications), ("resolve", answers))
                for identity, payload in records.items())
        with self.transaction() as db:
            for identity, payload in answers.items():
                db.execute("""DELETE FROM answer_reviews
                    WHERE attempt_id = ? AND revision = ? AND phase = ? AND field_id = ?
                    AND EXISTS (SELECT 1 FROM field_traces WHERE attempt_id = ? AND revision = ?
                                AND phase = ? AND field_id = ? AND stage = 'resolve' AND payload != ?)""",
                           (attempt, revision, phase, identity, attempt, revision, phase, identity, json.dumps(payload)))
            db.executemany("INSERT OR REPLACE INTO field_traces VALUES (?, ?, ?, ?, ?, ?, ?)", rows)

    def trace_rows(self, attempt):
        with self.transaction() as db:
            return [dict(row) for row in db.execute(
                """SELECT field_id, revision, phase, stage, payload FROM field_traces
                   WHERE attempt_id = ? ORDER BY recorded_at, rowid""", (attempt,))]

    def recorded_classification(self, attempt, revision, field):
        with self.transaction() as db:
            row = db.execute("""SELECT c.payload FROM field_traces AS c
                JOIN field_traces AS e USING (attempt_id, revision, phase, field_id)
                WHERE c.attempt_id = ? AND c.revision = ? AND c.field_id = ?
                  AND c.stage = 'classify' AND e.stage = 'extract'
                  AND json_extract(e.payload, '$.question') = ? AND json_extract(e.payload, '$.context') = ?
                ORDER BY c.recorded_at DESC, c.rowid DESC LIMIT 1""",
                             (attempt, revision, field["id"], field["question"], field["context"])).fetchone()
            return json.loads(row["payload"]) if row else {}

    def record_prompt(self, attempt, details):
        with self.transaction() as db:
            cutoff = (datetime.now(UTC) - timedelta(days=30)).isoformat()
            db.execute("DELETE FROM prompt_traces WHERE recorded_at < ?", (cutoff,))
            db.execute("INSERT OR REPLACE INTO prompt_traces VALUES (?, ?, ?)",
                       (attempt, json.dumps(details), datetime.now(UTC).isoformat()))

    def prompt(self, attempt):
        with self.transaction() as db:
            cutoff = (datetime.now(UTC) - timedelta(days=30)).isoformat()
            row = db.execute("SELECT payload FROM prompt_traces WHERE attempt_id = ? AND recorded_at >= ?",
                             (attempt, cutoff)).fetchone()
            return json.loads(row["payload"]) if row else {}

    def start_codex_batch(self, attempt, revision, phase, requested_model):
        identity = uuid4().hex
        with self.transaction() as db:
            db.execute("INSERT INTO codex_batches VALUES (?, ?, ?, ?, ?, ?, NULL, '{}')",
                       (identity, attempt, revision, phase, requested_model, datetime.now(UTC).isoformat()))
        return identity

    def finish_codex_batch(self, identity, status, elapsed_ms, usage, cost_usd, **diagnostics):
        payload = json.dumps({"status": status, "elapsed_ms": elapsed_ms, "usage": usage, "cost_usd": cost_usd, **diagnostics})
        with self.transaction() as db:
            db.execute("UPDATE codex_batches SET payload = ?, finished_at = ? WHERE batch_id = ? AND finished_at IS NULL",
                       (payload, datetime.now(UTC).isoformat(), identity))

    def codex_batches(self, attempt=None):
        query = "SELECT * FROM codex_batches"
        args = ()
        if attempt is not None:
            query += " WHERE attempt_id = ?"
            args = (attempt,)
        with self.transaction() as db:
            rows = db.execute(query + " ORDER BY started_at DESC, rowid DESC", args)
            return [{**json.loads(row["payload"]), **{key: row[key] for key in row.keys() if key != "payload"}}
                    for row in rows]

    def reviews(self, attempt):
        with self.transaction() as db:
            return {(row["revision"], row["phase"], row["field_id"]): row["decision"] for row in db.execute(
                "SELECT revision, phase, field_id, decision FROM answer_reviews WHERE attempt_id = ?", (attempt,))}

    def review(self, attempt, revision, phase, field, decision):
        if decision not in {"approved", "rejected"}:
            raise ValueError("Choose Approve or Reject.")
        with self.transaction() as db:
            answer = db.execute("""SELECT payload FROM field_traces
                WHERE attempt_id = ? AND revision = ? AND phase = ? AND field_id = ? AND stage = 'resolve'""",
                                (attempt, revision, phase, field)).fetchone()
            if not answer or json.loads(answer["payload"]).get("value") is None:
                raise ValueError("There is no recorded answer to review.")
            db.execute("INSERT OR REPLACE INTO answer_reviews VALUES (?, ?, ?, ?, ?, ?)",
                       (attempt, revision, phase, field, decision, datetime.now(UTC).isoformat()))

    def save_case(self, applicant, field, expected):
        with self.transaction() as db:
            db.execute("""INSERT INTO trace_cases VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(applicant, question, widget, context) DO UPDATE SET expected = excluded.expected""",
                       (uuid4().hex, applicant, field["question"], field["type"], field.get("context", ""),
                        json.dumps(expected), datetime.now(UTC).isoformat()))

    def cases(self):
        with self.transaction() as db:
            return [dict(row) for row in db.execute("SELECT * FROM trace_cases ORDER BY created_at DESC")]

    def rule_versions(self):
        with self.transaction() as db:
            return [dict(row) for row in db.execute("SELECT * FROM rules ORDER BY rule_id, version DESC")]

    def latest_rule(self, rule_id):
        with self.transaction() as db:
            row = db.execute("SELECT * FROM rules WHERE rule_id = ? ORDER BY version DESC LIMIT 1", (rule_id,)).fetchone()
            return dict(row) if row else None

    def custom_topics(self, applicant=None):
        """Topics described in the user's own words, each with its latest rule; an applicant's own come first."""
        with self.transaction() as db:
            rows = db.execute("""SELECT t.topic_id, t.applicant, t.label, t.phrases, r.rule_id, r.version, r.action,
                       r.instruction, r.value FROM custom_topics AS t
                JOIN rules AS r ON r.field_key = t.topic_id AND r.applicant = t.applicant AND r.trigger_label = ''
                WHERE (? IS NULL OR t.applicant IN (?, ?))
                  AND r.version = (SELECT max(version) FROM rules WHERE rule_id = r.rule_id)
                ORDER BY t.applicant = ?, t.updated_at DESC, t.topic_id""",
                              (applicant, applicant, ALL_PROFILES, ALL_PROFILES))
            return [{**dict(row), "phrases": json.loads(row["phrases"])} for row in rows]

    def question_topics(self):
        with self.transaction() as db:
            return {row["question_key"]: dict(row) for row in db.execute("SELECT * FROM question_topics")}

    def remember_question_topics(self, entries):
        with self.transaction() as db:
            db.executemany("INSERT OR IGNORE INTO question_topics VALUES (?, ?, ?, ?, ?, ?)", entries)
            return {key: dict(db.execute("SELECT * FROM question_topics WHERE question_key = ?", (key,)).fetchone())
                    for key, *_ in entries}

    def latest_default_rule(self):
        with self.transaction() as db:
            row = db.execute("SELECT * FROM default_draft_rules ORDER BY version DESC LIMIT 1").fetchone()
            return dict(row) if row else None

    def default_rule_versions(self):
        with self.transaction() as db:
            return [dict(row) for row in db.execute("SELECT * FROM default_draft_rules ORDER BY version DESC")]

    def draft_basis_check_enabled(self):
        with self.transaction() as db:
            row = db.execute("SELECT basis_check_enabled FROM draft_settings WHERE id = 1").fetchone()
            return row is None or bool(row[0])

    def set_draft_basis_check(self, enabled):
        with self.transaction() as db:
            db.execute("""INSERT INTO draft_settings VALUES (1, ?)
                ON CONFLICT(id) DO UPDATE SET basis_check_enabled = excluded.basis_check_enabled""", (int(enabled),))

    def save_default_rule(self, instruction, expected_version):
        with self.transaction() as db:
            current, = db.execute("SELECT COALESCE(MAX(version), 0) FROM default_draft_rules").fetchone()
            if current != expected_version:
                raise ValueError("The default instruction changed. Reopen it before saving.")
            db.execute("INSERT INTO default_draft_rules VALUES (?, ?, ?)",
                       (current + 1, instruction, datetime.now(UTC).isoformat()))
            return current + 1

    def replay_fields(self, applicant):
        """Recorded questions and their answers for one applicant, or for every profile."""
        with self.transaction() as db:
            records = db.execute("""SELECT extract.attempt_id, extract.field_id,
                extract.payload AS observed, resolved.payload AS answer
                FROM field_traces AS extract
                JOIN field_traces AS resolved USING (attempt_id, revision, phase, field_id)
                JOIN attempts USING (attempt_id)
                WHERE (? = ? OR applicant = ?) AND extract.stage = 'extract' AND resolved.stage = 'resolve'
                ORDER BY resolved.recorded_at, resolved.rowid""", (applicant, ALL_PROFILES, applicant))
            latest = {}
            for row in records:
                latest[(row["attempt_id"], row["field_id"])] = (json.loads(row["observed"]), json.loads(row["answer"]))
            return list(latest.values())

    def read_vectors(self, applicant, version):
        with self.transaction() as db:
            return [row["embedding"] for row in db.execute(
                "SELECT embedding FROM evidence_vectors WHERE applicant = ? AND corpus_version = ? ORDER BY position",
                (applicant, version))]

    def remember_answer(self, applicant, kind, question_key, scope_key, record, keywords, *, trace=None, canonical=None):
        with self.transaction() as db:
            now = datetime.now(UTC).isoformat()
            row = db.execute("""INSERT INTO remembered_answers VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(applicant, kind, question_key, scope_key) DO UPDATE SET
                payload = excluded.payload, updated_at = excluded.updated_at RETURNING memory_id""",
                             (uuid4().hex, applicant, kind, question_key, scope_key, json.dumps(record, ensure_ascii=False),
                              now)).fetchone()
            identity = row["memory_id"]
            db.execute("DELETE FROM answer_keywords WHERE applicant = ? AND memory_id = ?", (applicant, identity))
            db.executemany("INSERT INTO answer_keywords VALUES (?, ?, ?)",
                           ((applicant, keyword, identity) for keyword in keywords))
            if trace:
                attempt, revision, field_id = trace
                receipt = {"memory_kind": kind, "memory_scope": record["scope"], "memory_id": identity,
                           "value": record["answer"], "page_action": "remembered"}
                db.execute("INSERT OR REPLACE INTO field_traces VALUES (?, ?, ?, ?, ?, ?, ?)",
                           (attempt, revision, "memory", field_id, "remember", json.dumps(receipt), now))
            if canonical:
                self.seed_answer_registry(db)
                self.write_confirmed_answer(db, applicant, identity, canonical, now, replace=True)
        return identity

    @staticmethod
    def seed_answer_registry(db):
        db.executemany("INSERT OR IGNORE INTO field_key_registry VALUES (?, ?, ?, ?, ?, ?, 'active')",
                       ((key, *spec, key.replace('_', ' ').replace('-', ' ')) for key, spec in REGISTRY.items()))
        db.executemany("INSERT OR IGNORE INTO field_key_aliases VALUES (?, ?, 'seed', NULL, ?)",
                       ((key, alias, datetime.now(UTC).isoformat()) for alias, key in SEED_ALIASES.items()))
        db.executemany("INSERT OR IGNORE INTO field_key_negatives VALUES (?, ?)",
                       ((key, phrase) for key, phrases in NEGATIVES.items() for phrase in phrases))

    @staticmethod
    def write_confirmed_answer(db, applicant, identity, record, now, *, replace):
        keys = tuple(record[key] for key in ("field_key", "param", "scope_type", "scope_value"))
        value = json.dumps(record["semantic_value"], ensure_ascii=False)
        existing = db.execute("""SELECT answer_id, semantic_value FROM confirmed_answers WHERE applicant_id = ?
            AND field_key = ? AND param = ? AND scope_type = ? AND scope_value = ? AND active = 1""",
                              (applicant, *keys)).fetchone()
        if existing and not replace:
            return existing["semantic_value"] == value
        if existing:
            db.execute("""UPDATE confirmed_answers SET semantic_value = ?, value_type = ?, source = ?,
                confirmed_at = ?, version = version + 1 WHERE applicant_id = ? AND answer_id = ?""",
                       (value, record["value_type"], record["source"], now, applicant, existing["answer_id"]))
        else:
            db.execute("""INSERT INTO confirmed_answers (answer_id, applicant_id, field_key, param, scope_type,
                scope_value, semantic_value, value_type, source, confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                       (identity, applicant, *keys, value, record["value_type"], record["source"], now))
        if not record["param"] and record["method"] != "known_field":
            db.execute("INSERT OR IGNORE INTO field_key_aliases VALUES (?, ?, ?, NULL, ?)",
                       (record["field_key"], record["observed_alias"], record["source"], now))
        return True

    def confirmed_answers_for(self, applicant, posting=None):
        scopes = scope_values(posting or {})
        with self.transaction() as db:
            # Global answers still belong to the selected applicant. Prefer the narrowest match.
            rows = db.execute("""SELECT * FROM confirmed_answers WHERE applicant_id = ? AND active = 1
                AND ((scope_type = 'posting' AND scope_value = NULLIF(?, ''))
                  OR (scope_type = 'company' AND scope_value = NULLIF(?, ''))
                  OR (scope_type = 'job_family' AND scope_value = NULLIF(?, ''))
                  OR (scope_type = 'global' AND scope_value = ''))
                ORDER BY CASE scope_type WHEN 'posting' THEN 1 WHEN 'company' THEN 2
                    WHEN 'job_family' THEN 3 ELSE 4 END, confirmed_at DESC""",
                (applicant, scopes["posting"], scopes["company"], scopes["job_family"]))
            results = {}
            for row in rows:
                key = (row["field_key"], row["param"])
                results.setdefault(key, {**dict(row), "semantic_value": json.loads(row["semantic_value"])})
            return results

    def confirmed_aliases(self):
        with self.transaction() as db:
            return dict(db.execute("""SELECT alias_normalized, min(a.field_key) FROM field_key_aliases a
                JOIN field_key_registry r USING (field_key) WHERE r.status = 'active' AND r.param_type IS NULL
                GROUP BY alias_normalized HAVING count(*) = 1""").fetchall())

    def alias_vectors(self):
        with self.transaction() as db:
            self.seed_answer_registry(db)
            return [tuple(row) for row in db.execute("""SELECT a.field_key, a.alias_normalized, a.embedding
                FROM field_key_aliases a JOIN field_key_registry r USING (field_key) WHERE r.status = 'active'""")]

    def save_alias_vectors(self, vectors):
        with self.transaction() as db:
            db.executemany("UPDATE field_key_aliases SET embedding = ? WHERE field_key = ? AND alias_normalized = ?", vectors)

    def learn_answer_alias(self, applicant, alias, key, action):
        if not alias or not re.fullmatch(r"[a-z][a-z0-9_-]{1,79}", key):
            raise ValueError("Enter a valid key for this question.")
        with self.transaction() as db:
            self.seed_answer_registry(db)
            now = datetime.now(UTC).isoformat()
            if action == "map":
                if key not in REGISTRY or REGISTRY[key][3] or REGISTRY[key][1] == "knockout":
                    raise ValueError("Select an active key without parameters or eligibility restrictions.")
                other = db.execute("SELECT field_key FROM field_key_aliases WHERE alias_normalized = ?", (alias,)).fetchone()
                if other and other["field_key"] != key:
                    raise ValueError("This wording already belongs to another key.")
                db.execute("INSERT OR IGNORE INTO field_key_aliases VALUES (?, ?, 'user_confirmed', NULL, ?)", (key, alias, now))
            elif action == "propose":
                if key in REGISTRY:
                    raise ValueError("Use an existing key or propose a new one.")
                db.execute("INSERT OR REPLACE INTO field_key_proposals VALUES (?, ?, ?, ?)", (applicant, alias, key, now))
            elif action == "approve":
                proposed = db.execute("""SELECT 1 FROM field_key_proposals
                    WHERE applicant_id = ? AND alias_normalized = ? AND field_key = ?""", (applicant, alias, key)).fetchone()
                active = db.execute("SELECT 1 FROM field_key_registry WHERE field_key = ? OR EXISTS (SELECT 1 FROM field_key_aliases WHERE alias_normalized = ?)",
                                    (key, alias)).fetchone()
                if not proposed or active:
                    raise ValueError("Approve a pending proposal with an unused key and wording.")
                db.execute("INSERT INTO field_key_registry VALUES (?, 'CUSTOM', 'cautious', 'posting', NULL, ?, 'active')", (key, alias))
                db.execute("INSERT INTO field_key_aliases VALUES (?, ?, 'user_confirmed', NULL, ?)", (key, alias, now))
                db.execute("DELETE FROM field_key_proposals WHERE applicant_id = ? AND alias_normalized = ?", (applicant, alias))
            else:
                raise ValueError("Select Map, Propose, or Approve.")

    def answer_migration_review(self, applicant):
        with self.transaction() as db:
            return [dict(row) for row in db.execute("""SELECT m.memory_id, m.status, m.reason, r.question_key
                FROM answer_memory_migration m JOIN remembered_answers r USING (memory_id)
                WHERE m.applicant_id = ? AND r.applicant = ? AND m.status != 'mapped' ORDER BY m.status, r.updated_at DESC""",
                                                  (applicant, applicant))]

    def remembered_answers(self, applicant, kind, keywords=()):
        with self.transaction() as db:
            if keywords:
                terms = ",".join("?" for _ in keywords)
                sql = f"""SELECT DISTINCT r.memory_id, r.payload FROM answer_keywords AS k
                    JOIN remembered_answers AS r ON k.memory_id = r.memory_id
                    WHERE k.applicant = ? AND k.keyword IN ({terms}) AND r.kind = ?
                    ORDER BY r.updated_at DESC, r.memory_id"""
                rows = db.execute(sql, (applicant, *keywords, kind))
            else:
                rows = db.execute("""SELECT memory_id, payload FROM remembered_answers
                    WHERE applicant = ? AND kind = ? ORDER BY updated_at DESC""", (applicant, kind))
            return [{**json.loads(row["payload"]), "memory_id": row["memory_id"]} for row in rows]

    def read_answer_embeddings(self, applicant):
        with self.transaction() as db:
            return {row["memory_id"]: (row["version"], row["embedding"]) for row in db.execute(
                "SELECT memory_id, version, embedding FROM answer_embeddings WHERE applicant = ?", (applicant,))}

    def memory_records(self, applicant="", identity=""):
        with self.transaction() as db:
            rows = db.execute("""SELECT r.*, e.version AS embedding_version, length(e.embedding) AS embedding_bytes
                FROM remembered_answers AS r LEFT JOIN answer_embeddings AS e
                    ON e.applicant = r.applicant AND e.memory_id = 'Answer memory ' || r.memory_id
                WHERE (? = '' OR r.applicant = ?) AND (? = '' OR r.memory_id = ?)
                ORDER BY r.updated_at DESC, r.memory_id""", (applicant, applicant, identity, identity))
            records = [{**dict(row), "payload": json.loads(row["payload"]), "keywords": []} for row in rows]
            by_id = {row["memory_id"]: row for row in records}
            for row in db.execute("""SELECT k.memory_id, k.keyword FROM answer_keywords AS k
                JOIN remembered_answers AS r ON r.memory_id = k.memory_id AND r.applicant = k.applicant
                WHERE (? = '' OR k.applicant = ?) AND (? = '' OR k.memory_id = ?)
                ORDER BY k.keyword""", (applicant, applicant, identity, identity)):
                by_id[row["memory_id"]]["keywords"].append(row["keyword"])
            return records

    def save_answer_embeddings(self, applicant, vectors):
        with self.transaction() as db:
            written = db.executemany("""INSERT INTO answer_embeddings (applicant, memory_id, version, embedding)
                VALUES (?, ?, ?, ?) ON CONFLICT(applicant, memory_id) DO UPDATE SET version = excluded.version,
                embedding = excluded.embedding""", ((applicant, identity, version, value) for identity, version, value in vectors))
            if written.rowcount:
                db.execute("""INSERT INTO answer_embedding_updates VALUES (1, 1)
                    ON CONFLICT(id) DO UPDATE SET generation = generation + 1""")

    def save_vectors(self, applicant, version, vectors):
        with self.transaction() as db:
            db.execute("DELETE FROM evidence_vectors WHERE applicant = ?", (applicant,))
            db.executemany("INSERT INTO evidence_vectors VALUES (?, ?, ?, ?)",
                           ((applicant, version, index, value) for index, value in enumerate(vectors)))

    def matching_rules(self, applicant, field_key, label, widget):
        with self.transaction() as db:
            return [dict(row) for row in db.execute(
                """SELECT * FROM rules AS r WHERE applicant IN (?, ?)
                   AND ((trigger_label = ? AND widget = ?)
                        OR (trigger_label = '' AND field_key = ?
                            AND (widget IN (?, 'topic') OR (action IN ('compose','disable')
                                 AND widget IN ('text','textarea') AND ? IN ('text','textarea')))))
                   AND version = (SELECT max(version) FROM rules WHERE rule_id = r.rule_id)
                   ORDER BY applicant = ?, (trigger_label != '') DESC, created_at DESC, rule_id""",
                (applicant, ALL_PROFILES, label, widget, field_key, widget, widget, ALL_PROFILES))]

    def save_rule(self, applicant, field_key, label, widget, action, instruction, value, *, edit_id=None, expected_version=None,
                  custom_topic=None):
        with self.transaction() as db:
            if custom_topic is not None:
                # The topic's name and wording change with its rule, in the same transaction.
                topic_label, phrases = custom_topic
                db.execute("""INSERT INTO custom_topics VALUES (?, ?, ?, ?, ?) ON CONFLICT(topic_id) DO UPDATE SET
                    applicant = excluded.applicant, label = excluded.label, phrases = excluded.phrases,
                    updated_at = excluded.updated_at WHERE custom_topics.applicant = excluded.applicant OR ?""",
                           (field_key, applicant, topic_label, json.dumps(phrases), datetime.now(UTC).isoformat(),
                            edit_id is not None))
            scope = (applicant, field_key, label, widget)
            if edit_id:
                prior = db.execute("""SELECT rule_id, max(version) AS version FROM rules
                    WHERE field_key = ? AND trigger_label = ? AND widget = ? AND rule_id = ?
                    GROUP BY rule_id""", (*scope[1:], edit_id)).fetchone()
                if not prior or prior["version"] != expected_version:
                    raise ValueError("This rule changed. Reopen it before saving.")
                # Reassigning a rule must not leave one profile with two rules for the same question.
                if db.execute("""SELECT 1 FROM rules AS r WHERE applicant = ? AND field_key = ? AND trigger_label = ?
                        AND widget = ? AND rule_id != ?
                        AND version = (SELECT max(version) FROM rules WHERE rule_id = r.rule_id)""",
                              (*scope, edit_id)).fetchone():
                    raise ValueError("That assignment already has its own rule for this. Edit that rule instead.")
            else:
                prior = db.execute("""SELECT rule_id, max(version) AS version FROM rules
                    WHERE applicant = ? AND field_key = ? AND trigger_label = ? AND widget = ?
                    GROUP BY rule_id""", scope).fetchone()
            identity = prior["rule_id"] if prior else uuid4().hex
            version = prior["version"] + 1 if prior else 1
            db.execute("INSERT INTO rules VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                       (identity, version, applicant, field_key, label, widget, action, instruction, value,
                        datetime.now(UTC).isoformat()))
            return {"rule_id": identity, "version": version}

    def patch_queue(self, owner, message):
        owner = queue_owner(owner)
        operation = message.get("operationId")
        revision, length = message.get("revision"), message.get("length")
        part, parts, changes = message.get("part"), message.get("parts"), message.get("changes")
        dismiss, restore = message.get("dismissApplicant"), message.get("restoreApplicant")
        clear_all = message.get("clearAllWaiting") is True
        if (not isinstance(operation, str) or not QUEUE_OPERATION_ID.fullmatch(operation)
                or type(revision) is not int or revision < 0 or type(length) is not int or not 0 <= length <= MAX_QUEUE_JOBS
                or type(part) is not int or type(parts) is not int or not 0 <= part < parts <= MAX_QUEUE_JOBS
                or not isinstance(changes, list) or len(changes) > length):
            raise ValueError("Invalid queue mutation.")
        for item in changes:
            if (not isinstance(item, dict) or type(item.get("position")) is not int or not 0 <= item["position"] < length
                    or not isinstance(item.get("job"), dict) or not isinstance(item["job"].get("id"), str)):
                raise ValueError("Invalid queue row.")
        for applicant in (dismiss, restore):
            if applicant is not None:
                scrape_applicant(applicant)
        now = time()
        with self.transaction() as db:
            self.adopt_legacy_queue(db, owner)
            db.execute("DELETE FROM browser_queue_operation WHERE created<?", (now - QUEUE_OPERATION_TTL,))
            db.execute("DELETE FROM browser_queue_chunk WHERE created<?", (now - QUEUE_OPERATION_TTL,))
            committed = db.execute("SELECT revision FROM browser_queue_operation WHERE owner=? AND operation=?",
                                   (owner, operation)).fetchone()
            if committed:
                return {"revision": committed[0], "committed": True}
            if revision != self.queue_revision(db, owner):
                raise QueueRevisionError("The companion queue changed. Refresh before making further changes.")
            body = json.dumps({"length": length, "parts": parts, "revision": revision,
                               "dismiss": dismiss, "clearAll": clear_all, "restore": restore, "changes": changes}, separators=(",", ":"))
            db.execute("INSERT OR IGNORE INTO browser_queue_chunk VALUES (?, ?, ?, ?, ?)",
                       (owner, operation, part, body, now))
            stored = db.execute("""SELECT body FROM browser_queue_chunk WHERE owner=? AND operation=? AND part=?""",
                                (owner, operation, part)).fetchone()
            if stored[0] != body:
                raise ValueError("A queue mutation retry did not match the original.")
            if part != parts - 1:
                return {"revision": revision, "committed": False}
            chunks = [json.loads(row[0]) for row in db.execute("""SELECT body FROM browser_queue_chunk
                WHERE owner=? AND operation=? ORDER BY part""", (owner, operation))]
            if len(chunks) != parts or any(chunk.get("clearAll", False) != clear_all for chunk in chunks) or any(
                (chunk["parts"], chunk["length"], chunk["revision"], chunk["dismiss"], chunk["restore"])
                != (parts, length, revision, dismiss, restore) for chunk in chunks
            ):
                raise ValueError("Incomplete queue mutation.")
            rows = db.execute("SELECT position,payload FROM browser_queue WHERE owner=? ORDER BY position", (owner,)).fetchall()
            previous = [json.loads(row["payload"]) for row in rows]
            next_jobs = (previous + [None] * length)[:length]
            positions = {}
            for chunk in chunks:
                for item in chunk["changes"]:
                    position, job = item["position"], item["job"]
                    if position in positions:
                        raise ValueError("Duplicate queue position.")
                    positions[position] = job
                    next_jobs[position] = job
            if any(job is None for job in next_jobs) or len({job["id"] for job in next_jobs}) != length:
                raise ValueError("The queue mutation does not contain a complete set of jobs.")
            if dismiss:
                if clear_all:
                    # Other profiles drop these links on their next shared sync.
                    db.execute("""INSERT OR IGNORE INTO shared_queue_dismissal (applicant, posting_key, dismissed_at)
                        SELECT applicant, posting_key, ? FROM shared_queue
                        WHERE applicant=? AND claimed_by IS NULL""", (now, dismiss))
                remaining = {(job.get("applicant"), job.get("canonical")) for job in next_jobs
                             if job.get("status") == "waiting" and not job.get("platform")}
                self.dismiss_postings(db, dismiss, (job["canonical"] for job in previous
                    if job.get("status") == "waiting" and not job.get("platform")
                    and job.get("applicant") == dismiss and job.get("canonical")
                    and (dismiss, job["canonical"]) not in remaining))
            if restore:
                previous_ids = {job["id"] for job in previous}
                for job in positions.values():
                    if job["id"] not in previous_ids and not job.get("source") and job.get("applicant") == restore and job.get("canonical"):
                        db.execute("DELETE FROM shared_queue_dismissal WHERE applicant=? AND posting_key=?",
                                   (restore, posting_key(job["canonical"])))
            if any(index != row["position"] for index, row in enumerate(rows)):
                db.execute("DELETE FROM browser_queue WHERE owner=?", (owner,))
                self.write_queue_rows(db, owner, enumerate(next_jobs))
            else:
                db.execute("DELETE FROM browser_queue WHERE owner=? AND position>=?", (owner, length))
                db.executemany("DELETE FROM browser_queue WHERE owner=? AND position=?",
                               ((owner, position) for position in positions))
                self.write_queue_rows(db, owner, positions.items())
            self.write_queue_traces(db, positions.values())
            published_at = datetime.fromtimestamp(now, UTC)
            for job in positions.values():
                self.publish_waiting_job(db, owner, job, published_at)
            new_revision = revision + 1
            self.set_queue_revision(db, owner, new_revision)
            db.execute("INSERT INTO browser_queue_operation VALUES (?, ?, ?, ?)", (owner, operation, new_revision, now))
            db.execute("DELETE FROM browser_queue_chunk WHERE owner=? AND operation=?", (owner, operation))
            return {"revision": new_revision, "committed": True}

    @staticmethod
    def write_queue_rows(db, owner, rows):
        db.executemany("INSERT INTO browser_queue VALUES (?, ?, ?, ?)", (
            (owner, job["id"], position, json.dumps({key: value for key, value in job.items() if key not in {"preview", "result"}}))
            for position, job in rows))

    def save_queue(self, jobs, owner=DEFAULT_QUEUE_OWNER):
        owner = queue_owner(owner)
        if not isinstance(jobs, list) or any(not isinstance(job, dict) or not isinstance(job.get("id"), str) for job in jobs):
            raise ValueError("Invalid queue snapshot.")
        if len(jobs) > MAX_QUEUE_JOBS:
            raise ValueError(f"Clear completed jobs before adding more than {MAX_QUEUE_JOBS} jobs.")
        with self.transaction() as db:
            self.adopt_legacy_queue(db, owner)
            db.execute("DELETE FROM browser_queue WHERE owner = ?", (owner,))
            self.write_queue_rows(db, owner, enumerate(jobs))
            self.write_queue_traces(db, jobs)
            self.set_queue_revision(db, owner, self.queue_revision(db, owner) + 1)

    @staticmethod
    def write_queue_traces(db, jobs):
        for job in jobs:
            start, end = job.get("startedAt"), job.get("updatedAt")
            if job.get("mode") not in {"auto", "single"} or type(start) is not int or type(end) is not int:
                continue
            status = job["status"]
            terminal = status in {"submitted", "attention", "skipped", "uncertain", "deferred"}
            db.execute("""INSERT INTO attempts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(attempt_id) DO UPDATE SET updated_ms = excluded.updated_ms,
                status = excluded.status, elapsed_ms = excluded.elapsed_ms, reason = excluded.reason,
                model_calls = excluded.model_calls, model_usage = excluded.model_usage""",
                       (f"{job['id']}:{start}", job["applicant"], job["canonical"], start, end, status,
                        max(0, end - start) if terminal else None, job.get("message") or "",
                        job.get("modelCalls", 0), json.dumps(job.get("modelUsage", []))))
            preview, result = job.get("preview") or {}, job.get("result") or {}
            posting = preview.get("posting") or {}
            if posting.get("employer") or posting.get("role"):
                db.execute("INSERT OR REPLACE INTO attempt_labels VALUES (?, ?, ?)",
                           (f"{job['id']}:{start}", posting.get("employer") or "", posting.get("role") or ""))
            revision = (preview.get("binding") or {}).get("revision")
            if revision:
                now = datetime.now(UTC).isoformat()
                by_id = {item["id"]: item for item in result.get("outcomes", [])}
                for item in result.get("outcomes", []):
                    outcome = {name: item[name] for name in ("status", "elapsedMs", "reason") if name in item}
                    db.execute("INSERT OR REPLACE INTO field_traces VALUES (?, ?, ?, ?, ?, ?, ?)",
                               (f"{job['id']}:{start}", revision, "browser", item["id"], "verify",
                                json.dumps(outcome), now))
                for answer in preview.get("answers", []):
                    editor = answer.get("editor")
                    if editor not in {"page", "panel"} or answer["id"] not in by_id:
                        continue
                    outcome = by_id[answer["id"]]["status"]
                    payload = {"editor": editor, "value": answer["value"], "outcome": outcome,
                               "reason": answer.get("reason", "")}
                    if answer.get("pageAction") in ("applied", "remembered"):
                        payload["page_action"] = answer["pageAction"]
                    if answer.get("memoryKind") in ("structured", "semantic"):
                        payload["memory_kind"] = answer["memoryKind"]
                        payload["memory_scope"] = answer.get("memoryScope")
                        identity = answer.get("memoryId")
                        if isinstance(identity, str) and re.fullmatch(r"[0-9a-f]{32}", identity):
                            payload["memory_id"] = identity
                    db.execute("""INSERT INTO field_traces VALUES (?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(attempt_id, revision, phase, field_id, stage) DO UPDATE
                        SET payload = excluded.payload, recorded_at = excluded.recorded_at
                        WHERE field_traces.payload != excluded.payload""",
                               (f"{job['id']}:{start}", revision, "browser", answer["id"], "answer_edit",
                                json.dumps(payload), now))

    def attempts(self):
        with self.transaction() as db:
            return [dict(row) for row in db.execute("""SELECT attempts.*, employer, role FROM attempts
                LEFT JOIN attempt_labels USING (attempt_id) ORDER BY started_ms DESC LIMIT 100""")]

    def dashboard_version(self):
        # The page initializes the schema before this read-only poll is requested.
        with closing(sqlite3.connect(self.path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
            return json.dumps(db.execute("""SELECT
                (SELECT count(*) FROM attempts), (SELECT max(updated_ms) FROM attempts),
                (SELECT count(*) FROM field_traces), (SELECT max(recorded_at) FROM field_traces),
                (SELECT max(updated_at) FROM answer_reviews), (SELECT max(updated_at) FROM remembered_answers),
                (SELECT count(*) FROM answer_embeddings), (SELECT generation FROM answer_embedding_updates WHERE id = 1),
                (SELECT count(*) FROM codex_batches), (SELECT max(finished_at) FROM codex_batches)""").fetchone(),
                              separators=(",", ":"))

    def gaps(self):
        with self.transaction() as db:
            return [dict(row) for row in db.execute("""SELECT
                json_extract(extract.payload, '$.question') AS question,
                count(DISTINCT missing.attempt_id) AS jobs,
                max(missing.attempt_id) AS example_attempt
                FROM field_traces AS missing
                JOIN field_traces AS extract USING (attempt_id, revision, phase, field_id)
                WHERE missing.stage = 'resolve' AND extract.stage = 'extract'
                AND json_extract(missing.payload, '$.status') IN ('unresolved', 'manual')
                GROUP BY question ORDER BY jobs DESC, question LIMIT 50""")]

    def import_history(self, db, path):
        if db.execute("SELECT 1 FROM imports WHERE name = 'legacy_history'").fetchone():
            return
        if not path.is_file():
            return
        lines = path.read_text(encoding="utf-8-sig").splitlines()
        start = lines.index(LEGACY_HEADER) + 2
        for line in filter(str.strip, lines[start:]):
            marker, applicant, employer, role, _, url, status, _, updated, _, attempt, _, end = (
                cell.strip() for cell in line.split("|"))
            if marker or end or not re.fullmatch(r"\[\[Profile/[^\[\]]+\]\]", applicant):
                raise ValueError("Invalid legacy submission record.")
            if status not in {"submitted", "submitting", "needs_verification", "unused", "not_submitted"}:
                raise ValueError("Invalid legacy submission status.")
            if status in {"unused", "not_submitted"}:
                continue
            if not url:
                raise ValueError("A protected legacy record has no posting URL.")
            name = applicant.removeprefix("[[Profile/").removesuffix("]]").casefold()
            db.execute("INSERT INTO submissions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                       (name, posting_key(url), url, employer, role,
                        "submitted" if status == "submitted" else "needs_verification", attempt,
                        "Imported legacy submission history", updated))
        db.execute("INSERT INTO imports VALUES ('legacy_history', ?)", (datetime.now(UTC).isoformat(),))

    def history(self, action, applicant, posting, attempt, outcome, evidence, legacy_path, *, platform=None):
        url = posting["url"]
        who, key = applicant.casefold(), posting_key(url)
        now = datetime.now(UTC).isoformat()
        with self.transaction() as db:
            self.import_history(db, legacy_path)
            def read_record():
                row = db.execute("SELECT * FROM submissions WHERE applicant = ? AND posting_key = ?",
                                 (who, key)).fetchone()
                if not row:
                    return None
                record = dict(row)
                record["attemptId"] = record.pop("attempt_id")
                return record

            record = read_record()
            if action == "Lookup":
                return {"result": "found", "record": record} if record else {"result": "clear"}
            if platform is not None and action in {"Resolve", "Reconcile", "RecordReceipt"}:
                from platform_client import record_outcome
                record_outcome(db, applicant, platform, "submitted" if action == "RecordReceipt" else outcome)
            if action in {"Reserve", "RecordReceipt"}:
                if (action == "Reserve" and record and attempt and record["attemptId"] == attempt
                        and record["status"] == "submitting" and record["evidence"] == "click_not_started"):
                    return {"result": "reserved", "attemptId": attempt, "record": record}
                if record and record["status"] not in {"unused", "not_submitted"}:
                    return {"result": "found" if action == "RecordReceipt" else "blocked", "record": record}
                attempt = (attempt if action == "Reserve" else None) or uuid4().hex
                submitted = action == "RecordReceipt"
                db.execute("INSERT OR REPLACE INTO submissions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           (who, key, url, posting.get("employer") or "", posting.get("role") or "",
                            "submitted" if submitted else "submitting", attempt,
                            evidence if submitted else "click_not_started", now))
                return {"result": "recorded" if submitted else "reserved", "attemptId": attempt,
                        "record": read_record()}
            if not record or record["attemptId"] != attempt:
                raise ValueError("Submission reservation does not match.")
            status = record["status"]
            if action in {"Begin", "ReleaseUnused"}:
                if status != "submitting" or record["evidence"] != "click_not_started":
                    raise ValueError("Submission has left the reserved state.")
                status = "submitting" if action == "Begin" else "unused"
                evidence = "dispatch_started" if action == "Begin" else evidence
            elif status not in {"submitting", "needs_verification"} or record["evidence"] == "click_not_started":
                raise ValueError("Submission has no dispatch to resolve.")
            else:
                status = outcome
            db.execute("""UPDATE submissions SET status = ?, evidence = ?, updated_at = ?
                          WHERE applicant = ? AND posting_key = ?""", (status, evidence, now, who, key))
            return {"result": "updated", "record": read_record()}
