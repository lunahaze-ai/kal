"""Local capture outbox and explicit sheet handoff. No platform credentials stored."""
import json
from datetime import UTC, datetime


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS sheet_routes(
        applicant TEXT PRIMARY KEY,version TEXT NOT NULL,one_page INTEGER NOT NULL,complex INTEGER NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS sheet_outbox(
        operation TEXT PRIMARY KEY,applicant TEXT NOT NULL,source_id TEXT NOT NULL,category TEXT NOT NULL,
        version TEXT NOT NULL,body TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',tab INTEGER,
        UNIQUE(applicant,source_id,category,body))""")
    db.execute("CREATE INDEX IF NOT EXISTS sheet_pending ON sheet_outbox(applicant,state)")
    for name,event in (("insert","INSERT"),("classify","UPDATE OF category,apply_url")):
        db.execute(f"""CREATE TRIGGER IF NOT EXISTS pilot_sheet_{name} AFTER {event} ON scraped_jobs
            WHEN NEW.apply_url<>'' AND NEW.category IN ('one-page','complex') AND NEW.reason!='linkedin-excluded'
            BEGIN
            INSERT OR IGNORE INTO sheet_outbox(operation,applicant,source_id,category,version,body)
            SELECT lower(hex(randomblob(16))),NEW.applicant,NEW.id,NEW.category,version,
                json_object('source',CASE WHEN NEW.discovery LIKE '%hiringcafe%' THEN 'hiringcafe' ELSE 'jobright' END,
                 'category',NEW.category,'title',NEW.title,'company',NEW.company,'url',NEW.apply_url,
                 'collected',NEW.collected_at,'canonical',NEW.canonical)
            FROM sheet_routes WHERE applicant=NEW.applicant AND
                CASE NEW.category WHEN 'one-page' THEN one_page ELSE complex END=1;
            END""")


def handle(store, message):
    from pilot_store import posting_key, HOSTED_APPLICATIONS, HOSTED_POSTING_PATH, GREENHOUSE_HOSTS, POSTING_PATH, scrape_url
    applicant=message["applicant"]
    action=message["command"]
    with store.transaction() as db:
        if action=="bind":
            settings=message["settings"]
            version=message["version"]
            db.execute("INSERT OR REPLACE INTO sheet_routes VALUES (?,?,?,?)",
                       (applicant,version,*[int(bool(settings["enabled"] and settings[k])) for k in ("one-page","complex")]))
            if message.get("resume") and settings["enabled"]:
                for category in ("one-page","complex"):
                    if settings[category]:
                        db.execute("""UPDATE sheet_outbox SET version=?,state='pending' WHERE applicant=?
                            AND category=? AND state='paused'""",(version,applicant,category))
        elif action=="ack":
            for key,value in message["results"].items():
                db.execute("""UPDATE sheet_outbox SET state=?,tab=? WHERE applicant=? AND operation=?
                    AND state='pending' AND version=?""",
                    (value["status"],value.get("tab"),applicant,key,message["versions"][key]))
        elif action in ("check","import"):
            jobs=message.get("jobs")
            if not isinstance(jobs,list) or len(jobs)>250:
                raise ValueError("Invalid queue batch.")
            queued={posting_key(r[0]) for r in db.execute("""SELECT json_extract(payload,'$.canonical') FROM browser_queue
                WHERE json_extract(payload,'$.applicant')=? AND json_extract(payload,'$.canonical') IS NOT NULL""",(applicant,))}
            queued.update(r[0] for r in db.execute("SELECT posting_key FROM shared_queue WHERE applicant=?",(applicant,)))
            submitted={r[0] for r in db.execute("""SELECT posting_key FROM submissions WHERE applicant=?
                AND status NOT IN ('unused','not_submitted')""",(applicant.casefold(),))}
            counts=dict(queued=0,submitted=0,dismissed=0)
            available=[]
            for job in jobs:
                canonical=job["canonical"]
                route=scrape_url(canonical)
                hosted=HOSTED_POSTING_PATH.fullmatch(route.path)
                if not ((route.netloc in GREENHOUSE_HOSTS and POSTING_PATH.fullmatch(route.path)) or
                        (hosted and HOSTED_APPLICATIONS.get(route.netloc)==hosted[3])):
                    raise ValueError("Unsupported posting.")
                key=posting_key(canonical)
                if key in submitted:
                    counts["submitted"]+=1
                elif key in queued:
                    counts["queued"]+=1
                elif db.execute("SELECT 1 FROM shared_queue_dismissal WHERE applicant=? AND posting_key=?",(applicant,key)).fetchone():
                    counts["dismissed"]+=1
                else:
                    available.append(job["id"])
                    queued.add(key)
                    if action=="import":
                        store.publish_shared_job(db,"offerpath-sheets",applicant,job,datetime.now(UTC))
            return dict(available=available,counts=counts)
        elif action!="pending":
            raise ValueError("Unknown sheet command.")
        pending=[dict(json.loads(body),operation=op,version=version) for op,version,body in db.execute(
            "SELECT operation,version,body FROM sheet_outbox WHERE applicant=? AND state='pending' ORDER BY rowid LIMIT 30",(applicant,))]
        counts=dict(db.execute("SELECT state,count(*) FROM sheet_outbox WHERE applicant=? GROUP BY state",(applicant,)))
        recent=[dict(sourceId=r[0],status=r[1],tab=r[2]) for r in db.execute(
            "SELECT source_id,state,tab FROM sheet_outbox WHERE applicant=? ORDER BY rowid DESC LIMIT 150",(applicant,))]
        return dict(pending=pending,counts=counts,recent=recent)
