"""Applicant intake and readiness checks for the vault-backed pilot."""

from datetime import datetime
from hashlib import sha256
from pathlib import Path
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import applicant_sources


def candidate_paths(workspace, name):
    if (not isinstance(name, str) or not 1 <= len(name) <= 100 or name != name.strip()
            or name.startswith(("-", ".")) or name.endswith(".")
            or not re.fullmatch(r"[^<>:\"/\\|?*\[\]\x00-\x1f]+", name)):
        raise ValueError("Enter a valid applicant name.")
    return (workspace.parent / "Profile" / f"{name}.md",
            workspace.parent / "Job Applications" / (name + applicant_sources.SUFFIX),
            workspace / "ref" / (name + applicant_sources.SUFFIX))


def preview(workspace, data):
    name = data.get("name")
    mode = data.get("mode")
    profile, application, reference = candidate_paths(workspace, name)
    if mode not in {"link", "create"}:
        raise ValueError("Choose whether to create or link applicant notes.")
    if mode == "link":
        for path in (profile, application):
            applicant_sources.exact_file(path.parent, path.name)
    resume = data.get("resume", "").strip()
    if resume:
        if not resume.lower().endswith(".pdf") or "[" in resume or "]" in resume:
            raise ValueError("Use the filename of an approved PDF.")
        applicant_sources.exact_file(workspace.parent / "Resumes" / "Attachments", resume)
    return {"name": name, "mode": mode, "resume": resume,
            "paths": [str(path) for path in (profile, application, reference)]}


def create_once(path, content):
    try:
        with path.open("x", encoding="utf-8", newline="\n") as output:
            output.write(content)
    except FileExistsError:
        applicant_sources.exact_file(path.parent, path.name)


def commit(workspace, draft):
    current = preview(workspace, draft)
    profile, application, reference = map(Path, current["paths"])
    name, resume = current["name"], current["resume"]
    try:
        today = datetime.now(ZoneInfo("America/Chicago")).date().isoformat()
    except ZoneInfoNotFoundError:
        raise ValueError("Install the tzdata package to enable applicant intake.") from None
    if current["mode"] == "create":
        create_once(profile, f"""---
type: profile
updated: {today}
---

# {name}

## Personal Information

| Field | Value |
| --- | --- |
| Full name | |
| Address | |
| Phone | |
| Email | |
| Citizenship | |

## Professional Summary

## Work Experience

## Education

## Skills
""")
        approved = f'"[[{resume}]]"' if resume else '""'
        create_once(application, f"""---
type: job-application
profile: "[[{name}]]"
resume: {approved}
updated: {today}
---

# {name} - Application

## Application Answers

| Question | Answer |
| --- | --- |
| Work authorization | |
| Sponsorship | |

## Resume
""")
    create_once(reference, f"""---
type: application-reference
application: "[[Job Applications/{name} - Application]]"
updated: {today}
---

[[Job Applications/{name} - Application]]
""")


def readiness(name, workspace, snapshot):
    issues = []
    try:
        links = applicant_sources.resolve(name, workspace)
        _, _, contacts, _ = snapshot(name)
        legal = contacts.get("legal_name", {})
        if not all(legal.get(key) for key in ("first", "last")):
            issues.append("Confirm first and last name in Profile.")
        if not contacts.get("profile_email"):
            issues.append("Confirm email in Profile.")
        if contacts.get("resume_email") and contacts["resume_email"].casefold() != (
                contacts.get("profile_email") or "").casefold():
            issues.append("The approved PDF email differs from the Profile email.")
        digest = sha256(Path(links["resume"]).read_bytes()).hexdigest()
    except (OSError, ValueError):
        issues.append("Link valid Profile and application notes and a readable approved PDF.")
        digest = None
    return {"name": name, "readiness": "needs_setup" if issues else "ready", "setup_issues": issues,
            "resume_sha256": digest}
