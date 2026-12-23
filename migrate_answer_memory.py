"""Back up and migrate existing Answer Memory records without deleting legacy data."""

from argparse import ArgumentParser
from collections import Counter, defaultdict
from contextlib import closing
from datetime import UTC, datetime
import json
from pathlib import Path
import sqlite3

from answer_memory import prepare_record, scope_values
from pilot_store import PilotStore


def migrate(store):
    groups = defaultdict(list)
    counts = Counter()
    backup = store.path.with_name(f"{store.path.stem}.pre-confirmed-answers-{datetime.now(UTC):%Y%m%dT%H%M%S%f}.sqlite3")
    with closing(sqlite3.connect(store.path.resolve().as_uri() + "?mode=ro", uri=True)) as source:
        with closing(sqlite3.connect(backup)) as target:
            source.backup(target)

    def record_status(db, row, status, reason=""):
        db.execute("INSERT OR REPLACE INTO answer_memory_migration VALUES (?, ?, ?, ?)",
                   (row["applicant"], row["memory_id"], status, reason))
        counts[status] += 1

    with store.transaction() as db:
        store.seed_answer_registry(db)
        rows = db.execute("SELECT * FROM remembered_answers ORDER BY updated_at, memory_id").fetchall()
        for row in rows:
            saved = json.loads(row["payload"])
            field = saved["field"]
            if saved.get("status") != "confirmed" or saved.get("origin") not in {"offerpath-memory", "offerpath-review"}:
                record_status(db, row, "needs_review", "Confirmation provenance unavailable")
                continue
            record, issue = prepare_record(field, saved, saved["answer"], "migrated")
            if not record:
                record_status(db, row, "unmapped" if issue == "unmapped" else "needs_review", issue)
                continue
            old_scope = {"applicant": "global", "employer": "company", "posting": "posting"}[saved["scope"]]
            if old_scope != record["scope_type"]:
                # Explicit U.S. general authorization has a known country even in older records.
                explicit_us = (record["field_key"] == "work_authorization" and record["param"] == "us-work-authorization"
                               and not saved.get("job_country") and "country where" not in field["question"].casefold())
                if old_scope == "posting" and explicit_us and record["scope_type"] == "global":
                    pass
                elif old_scope == "posting" and (specific := scope_values(saved)["posting"]):
                    record.update(scope_type="posting", scope_value=specific)
                else:
                    record_status(db, row, "needs_review", "Existing scope differs from the registry policy")
                    continue
            identity = (row["applicant"], *(record[key] for key in ("field_key", "param", "scope_type", "scope_value")))
            groups[identity].append((row, record, old_scope != record["scope_type"]))
        for records in groups.values():
            if len({json.dumps(record["semantic_value"], sort_keys=True) for _, record, _ in records}) > 1:
                for row, _, _ in records:
                    record_status(db, row, "needs_review", "Conflicting confirmed values for the same key and scope")
                continue
            row, record, _ = records[-1]
            used = store.write_confirmed_answer(db, row["applicant"], row["memory_id"], record,
                                               row["updated_at"], replace=False)
            for row, _, rescoped in records:
                record_status(db, row, "mapped" if used else "needs_review", "" if used else "Canonical value differs")
                if used and rescoped:
                    counts["rescoped"] += 1
    return backup, counts


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    args = parser.parse_args()
    path, results = migrate(PilotStore(args.database))
    print(json.dumps({"backup": str(path), "counts": results}, indent=2))
