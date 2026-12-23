"""Resolve one selected applicant's local sources without printing their contents."""

import re
from pathlib import Path

WORKSPACE = Path(__file__).resolve().parents[1]
SUFFIX = " - Application.md"


def discover(workspace):
    root = workspace.resolve()
    directories = (root / "ref", root.parent / "Job Applications") if root == WORKSPACE else (root,)
    return sorted({path.name.removesuffix(SUFFIX) for directory in directories
                   for path in directory.glob("*" + SUFFIX) if path.is_file()}, key=str.casefold)


def exact_file(directory, filename):
    if (not filename or filename != filename.strip() or filename in {".", ".."}
            or re.search(r'[<>:"/\\|?*\x00-\x1f]', filename) or filename.endswith(".")):
        raise ValueError("Use an exact local filename.")
    path = directory / filename
    if not path.is_file() or path.resolve().name != filename or path.resolve() != directory.resolve() / filename:
        raise ValueError(f"Missing or redirected source: {filename}")
    return path.resolve()


def resolve(applicant, workspace=WORKSPACE, synthetic=False):
    if not applicant or applicant != applicant.strip():
        raise ValueError("Supply the exact selected applicant name.")
    root = workspace.resolve()
    if synthetic and (root in {WORKSPACE, WORKSPACE.parent} or
                      (root.is_relative_to(WORKSPACE.parent) and not root.is_relative_to(WORKSPACE / "evals"))):
        raise ValueError("Synthetic context must live in an isolated fixture directory.")
    source_root = root if synthetic else root.parent
    filename = applicant + SUFFIX
    if root == WORKSPACE and not synthetic:
        reference = root / "ref" / filename
        if reference.is_file():
            setup = exact_file(root / "ref", filename)
            if re.search(r"^type:\s*application-reference\s*$", setup.read_text(encoding="utf-8-sig"), re.M):
                setup = exact_file(source_root / "Job Applications", filename)
        else:
            setup = exact_file(source_root / "Job Applications", filename)
    else:
        setup = exact_file(root, filename)
    parts = setup.read_text(encoding="utf-8-sig").splitlines()
    if not parts or parts[0] != "---" or "---" not in parts[1:]:
        raise ValueError("Applicant setup frontmatter is required.")
    frontmatter = parts[1:parts.index("---", 1)]
    links = {}
    for key in ("profile", "resume"):
        matching = [line for line in frontmatter if line.split(":", 1)[0].strip() == key]
        if len(matching) != 1:
            raise ValueError(f"Expected one {key} link in the selected setup.")
        link = re.fullmatch(rf'{key}:\s*"\[\[([^\[\]]+)\]\]"\s*', matching[0])
        if not link:
            raise ValueError(f"Use an exact wiki link for {key}.")
        links[key] = link[1]
    if links["profile"] != applicant:
        raise ValueError("The profile link does not match the selected applicant.")
    profile = exact_file(source_root / "Profile", links["profile"] + ".md")
    if not links["resume"].lower().endswith(".pdf"):
        raise ValueError("The approved resume link must name a PDF.")
    resume = exact_file(source_root / "Resumes" / "Attachments", links["resume"])
    if any(not path.is_relative_to(source_root.resolve()) for path in (profile, resume)):
        raise ValueError("A linked source leaves the selected vault.")
    with profile.open("rb"):
        pass
    with resume.open("rb") as file:
        if file.read(5) != b"%PDF-":
            raise ValueError("The approved resume is not a readable PDF.")
        info = resume.stat()
        if info.st_size > 10 * 1024 * 1024:
            raise ValueError("The approved PDF exceeds the upload limit.")
        file.seek(max(0, info.st_size - 1024))
        if b"%%EOF" not in file.read():
            raise ValueError("The approved PDF is incomplete.")
    return {"applicant": applicant, "setup": str(setup), "profile": str(profile),
            "resume": str(resume), "resume_bytes": info.st_size, "resume_mtime_ns": info.st_mtime_ns}
