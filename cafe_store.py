"""Applicant-scoped employer captures. No HiringCafe page data or application writes."""
from datetime import UTC, datetime
from hashlib import sha256
import json
from urllib.parse import parse_qs

from pilot_store import (GREENHOUSE_HOSTS, HOSTED_APPLICATIONS, HOSTED_POSTING_PATH,
                         POSTING_PATH, SCRAPE_JOB_COLUMNS, posting_key, scrape_applicant,
                         scrape_text, scrape_url)


def employer_url(value):
    try:
        url = scrape_url(value)
        if url.scheme != "https" or url.port:
            return None
        path = url.path.rstrip("/")
        params = parse_qs(url.query)
        if url.hostname in ("klaviyo.com", "www.klaviyo.com"):
            job = path.removeprefix("/careers/jobs/")
            if path.startswith("/careers/jobs/") and job.isdecimal() and params.get("gh_jid", [job]) == [job]:
                return f"https://job-boards.greenhouse.io/klaviyo/jobs/{job}"
        if url.hostname in ("tower-research.com", "www.tower-research.com") and path == "/open-positions":
            ids = params.get("gh_jid", [])
            if len(ids) == 1 and ids[0].isdecimal():
                return f"https://job-boards.greenhouse.io/towerresearchcapital/jobs/{ids[0]}"
        if url.hostname in GREENHOUSE_HOSTS:
            if path == "/embed/job_app" and len(params.get("for", [])) == len(params.get("token", [])) == 1:
                path = f"/{params['for'][0]}/jobs/{params['token'][0]}"
            if POSTING_PATH.fullmatch(path):
                return "https://job-boards.greenhouse.io" + path
        if url.hostname in HOSTED_APPLICATIONS:
            suffix = HOSTED_APPLICATIONS[url.hostname]
            if not path.endswith("/" + suffix):
                path += "/" + suffix
            match = HOSTED_POSTING_PATH.fullmatch(path)
            if match and match[3] == suffix:
                return f"https://{url.hostname}/{match[1]}/{match[2].lower()}/{suffix}"
    except (TypeError, ValueError):
        pass
    return None


def identity(value):
    canonical = employer_url(value)
    return "hc_" + sha256(canonical.lower().encode()).hexdigest() if canonical else None


def capture(store, applicant, scope, job, check_only=False, skip_applied=True):
    from platform_client import binding_for
    applicant = scrape_applicant(applicant)
    if not isinstance(job, dict):
        raise ValueError("Invalid capture.")
    canonical = employer_url(job.get("canonical"))
    if not canonical or canonical != job.get("canonical"):
        raise ValueError("Invalid employer posting.")
    key = identity(canonical)
    with store.transaction() as db:
        external_id = canonical.split("/")[-1 if "greenhouse.io/" in canonical else -2]
        if scope is not None:
            binding_for(db, applicant, scope)
            candidates = db.execute("""SELECT json_extract(job,'$.canonical'),url FROM platform_capture
                WHERE scope=? AND (instr(lower(url),?) OR instr(lower(json_extract(job,'$.canonical')),?))""",
                                    (scope, external_id, external_id))
        else:
            candidates = db.execute("""SELECT canonical,apply_url FROM scraped_jobs WHERE applicant=?
                AND (instr(lower(apply_url),?) OR instr(lower(canonical),?))""", (applicant, external_id, external_id))
        for verified, url in candidates:
            if identity(verified or url) == key:
                return {"status": "duplicate"}
        if skip_applied and db.execute("""SELECT 1 FROM submissions WHERE applicant=? AND posting_key=? COLLATE NOCASE
                AND status='submitted'""", (applicant.casefold(), posting_key(canonical))).fetchone():
            return {"status": "applied"}
        if check_only:
            return {"status": "eligible"}
        apply = job.get("applyUrl")
        # Custom Greenhouse landing pages must resolve to a verified hosted form first.
        if identity(apply) != key:
            raise ValueError("The application does not match the employer posting.")
        category = job.get("category")
        title = scrape_text(job.get("title"), 300)
        if not title or category not in ("one-page", "complex"):
            raise ValueError("Invalid employer job.")
        company = scrape_text(job.get("company", ""), 200)
        reason = scrape_text(job.get("reason", ""), 160)
        url = scrape_url(canonical)
        provider = "greenhouse" if url.hostname in GREENHOUSE_HOSTS else (
            "ashby" if url.hostname == "jobs.ashbyhq.com" else "lever")
        parts = url.path.split("/")
        metadata = {"discoverySource": "hiringcafe", "atsProvider": provider,
                    "boardIdentifier": parts[1], "externalJobId": parts[3 if provider == "greenhouse" else 2]}
        for field in ("location", "employmentType", "workplaceType", "publishedAt", "sourceUpdatedAt", "compensation"):
            metadata[field] = scrape_text(job.get(field) or "", 240) or None
        variant = "greenhouse_embed" if scrape_url(apply).path == "/embed/job_app" else "hosted"
        now = datetime.now(UTC).isoformat()
        if scope is not None:
            saved = dict(metadata, id=key, title=title, company=company, applyUrl=apply, sourceUrl=canonical,
                         canonical=canonical, category=category, reason=reason, collectedAt=now, matchScore=None)
            db.execute("INSERT INTO platform_capture VALUES (?,?,?,?,?)", (scope, key, apply, json.dumps(saved), variant))
        else:
            db.execute("""INSERT INTO scraped_jobs
                (id,applicant,title,company,apply_url,source_url,category,reason,canonical,collected_at,variant,discovery)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                       (key, applicant, title, company, apply, canonical, category, reason, canonical, now, variant,
                        json.dumps(metadata)))
        return {"status": "added"}


def existing_capture(db, applicant, scope, url, score):
    """JobRight rediscovery can supply a score without replacing the first capture."""
    key = identity(url)
    if not key:
        return None
    if scope is not None:
        from platform_client import binding_for
        binding_for(db, applicant, scope)
        row = db.execute("SELECT job FROM platform_capture WHERE scope=? AND source_id=?", (scope, key)).fetchone()
        if not row:
            return None
        job = json.loads(row[0])
        if score is not None and job.get("matchScore") is None:
            job.update(matchScore=score, alsoJobright=True)
            db.execute("UPDATE platform_capture SET job=? WHERE scope=? AND source_id=?", (json.dumps(job), scope, key))
        return job
    row = db.execute(f"SELECT {SCRAPE_JOB_COLUMNS},discovery FROM scraped_jobs WHERE applicant=? AND id=?",
                     (applicant, key)).fetchone()
    if not row or not row["discovery"]:
        return None
    job = dict(row)
    job.update(json.loads(job.pop("discovery")))
    if score is not None and job.get("matchScore") is None:
        db.execute("UPDATE scraped_jobs SET match_score=? WHERE id=? AND applicant=?", (score, key, applicant))
        job["matchScore"] = score
    return job


def retry_backlogs(store, applicants):
    """Describe pre-existing queues without returning links or creating new applicant records."""
    with store.transaction() as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cafe_links'").fetchone():
            return {"backlogs": []}
        rows = db.execute("""SELECT owner,substr(link,1,instr(link,'/job/')-1) AS origin,count(*) AS remaining,
            min(checked + CASE WHEN reason='unsupported' THEN 86400
                WHEN reason IN ('button_missing','ambiguous') THEN 3600 ELSE 300 END) AS due
            FROM cafe_links WHERE target IS NULL GROUP BY owner,origin ORDER BY due,owner""")
        result = []
        for row in rows:
            applicant, scope = json.loads(row["owner"])
            if applicant in applicants and row["origin"] in ("https://hiringcafe.com", "https://hiring.cafe"):
                result.append(dict(applicant=applicant, scope=scope, origin=row["origin"],
                                   remaining=row["remaining"], dueAt=row["due"]*1000))
        return {"backlogs": result}


def discovery_links(store, applicant, scope, request):
    """Remember only public posting identities and verified employer destinations."""
    import re
    import time
    from platform_client import binding_for

    applicant = scrape_applicant(applicant)
    owner = json.dumps([applicant, scope])
    now = int(time.time())

    def validate(url):
        if not isinstance(url, str) or len(url) > 2048 or not re.fullmatch(
                r"https://(?:hiringcafe\.com|hiring\.cafe)/job/[\w.%~-]+", url):
            raise ValueError("Invalid HiringCafe posting.")
        return url

    with store.transaction() as db:
        if scope is not None:
            binding_for(db, applicant, scope)
        db.execute("""CREATE TABLE IF NOT EXISTS cafe_links (
            owner TEXT NOT NULL, link TEXT NOT NULL, target TEXT, reason TEXT, checked INTEGER NOT NULL,
            PRIMARY KEY(owner,link))""")
        db.execute("CREATE INDEX IF NOT EXISTS cafe_review ON cafe_links(owner,target,checked)")
        db.execute("""CREATE TABLE IF NOT EXISTS cafe_destinations (
            owner TEXT NOT NULL, link TEXT NOT NULL, employer_url TEXT NOT NULL,
            PRIMARY KEY(owner,link))""")
        # A detail service restriction applies across scans, including browser restarts.
        if request.get("retry") or request.get("blocked") or request.get("statusOnly"):
            origin = request.get("origin")
            if origin not in ("https://hiringcafe.com", "https://hiring.cafe"):
                raise ValueError("Invalid discovery origin.")
            db.execute("""CREATE TABLE IF NOT EXISTS cafe_backoff (
                origin TEXT PRIMARY KEY, until_at INTEGER, failures INTEGER, reason TEXT)""")
            prior = db.execute("SELECT * FROM cafe_backoff WHERE origin=?", (origin,)).fetchone()
            if request.get("blocked"):
                reason = request["blocked"]
                if reason not in ("challenge", "limited", "signin", "denied"):
                    raise ValueError("Invalid access status.")
                failures = min(5, prior["failures"] + 1) if prior and prior["until_at"] + 3600 > now else 1
                delay = max(300 * 2**(failures-1), int(request.get("retryAfter", 0)))
                until = max(prior["until_at"] if prior else 0, now + delay)
                db.execute("INSERT OR REPLACE INTO cafe_backoff VALUES (?,?,?,?)", (origin, until, failures, reason))
                return {"retryAt": until * 1000, "restriction": reason}
            if prior and prior["until_at"] > now:
                return {"retryAt": prior["until_at"] * 1000, "restriction": prior["reason"], "due": []}
            if request.get("statusOnly"):
                return {"due": [], "retryAt": None}
            # Reserve a small batch in the same transaction so two profiles cannot claim it together.
            due = [row[0] for row in db.execute("""SELECT link FROM cafe_links
                WHERE owner=? AND target IS NULL AND link LIKE ? AND checked<=?
                AND (reason!='unsupported' OR checked<=?)
                AND (reason NOT IN ('button_missing','ambiguous') OR checked<=?)
                AND (reason!='render_pending' OR ?)
                AND (reason NOT IN ('click_pending','outbound_pending','no_link') OR ?)
                ORDER BY (reason IN ('click_pending','no_link')) DESC,checked,link LIMIT ?""",
                (owner, origin + "/job/%", now-300, now-86400, now-3600,
                 request.get("rendered") is True, request.get("outbound") is True, 1 if request.get("single") else 5))]
            db.executemany("UPDATE cafe_links SET checked=? WHERE owner=? AND link=?",
                           [(now, owner, link) for link in due])
            return {"due": due, "retryAt": None}
        if request.get("action") == "review":
            offset = request.get("offset", 0)
            if type(offset) is not int or offset < 0 or offset > 10000000:
                raise ValueError("Invalid review offset.")
            rows = db.execute("""SELECT link, reason, checked, employer_url AS employerUrl FROM cafe_links
                LEFT JOIN cafe_destinations USING(owner,link) WHERE owner=? AND target IS NULL
                ORDER BY checked DESC,link LIMIT 25 OFFSET ?""", (owner, offset))
            return {"links": [dict(row) for row in rows], "total": db.execute(
                "SELECT count(*) FROM cafe_links WHERE owner=? AND target IS NULL", (owner,)).fetchone()[0]}
        urls = request.get("links", [])
        updates = request.get("updates", [])
        if not isinstance(urls, list) or not isinstance(updates, list) or len(urls)+len(updates) > 100:
            raise ValueError("Invalid discovery batch.")
        for item in updates:
            if not isinstance(item, dict):
                raise ValueError("Invalid discovery entry.")
            link = validate(item.get("link"))
            target = item.get("target")
            if target is not None:
                target = employer_url(target)
                if not target:
                    raise ValueError("Invalid employer destination.")
            employer = item.get("employerUrl")
            if employer:
                parsed = scrape_url(employer)
                if parsed.scheme != "https" or parsed.port or parsed.fragment or any(
                        not re.fullmatch(r"job_?id|gh_jid|requisition_?id|posting_?id|id|job|reqid", key, re.I)
                        for key in parse_qs(parsed.query, keep_blank_values=True)):
                    raise ValueError("Invalid employer link.")
                db.execute("INSERT OR REPLACE INTO cafe_destinations VALUES (?,?,?)", (owner, link, employer))
            reason = item.get("reason")
            if reason not in ("restricted", "unavailable", "unsupported", "resolved", "render_pending",
                              "inaccessible", "no_link", "button_missing", "ambiguous", "click_pending", "outbound_pending"):
                raise ValueError("Invalid discovery reason.")
            db.execute("""INSERT INTO cafe_links VALUES (?,?,?,?,?)
                ON CONFLICT(owner,link) DO UPDATE SET target=excluded.target,
                reason=excluded.reason,checked=excluded.checked
                WHERE (cafe_links.target IS NULL OR excluded.target IS NOT NULL)
                AND (excluded.reason!='restricted' OR cafe_links.reason!='restricted')""",
                       (owner, link, target, reason, now))
        known = {}
        for value in urls:
            link = validate(value)
            row = db.execute("SELECT target,checked,reason FROM cafe_links WHERE owner=? AND link=?", (owner, link)).fetchone()
            # Only the retry scheduler claims unresolved work. A scan must not reset its timer.
            if row and (row["target"] is None or now-row["checked"] < 86400):
                known[link] = row["target"]
        return {"known": known}
