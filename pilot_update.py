"""Stable GitHub updates for the per-user Windows installer. Never modify a checkout."""
from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path
import io
import json
import os
import re
import sys
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request
from zipfile import ZipFile

APP = Path(__file__).resolve().parent
PREFIX = "OfferPath-bid/auto_bid/"
MANIFEST = "extension/manifest.json"
API = "https://api.github.com/repositories/1509224909/releases/latest"
ASSET = "OfferPathPilotSetup.exe"
WITHDRAWN = {"0.5.300", "0.7.1"}
BLOCKED_DIGESTS = {
    "sha256:f48e1d49474ea11a904820186f3e59e38e65ed78d96831c203ada84295e5ec69",
    "sha256:948a8d89b36cde1408ee82dd71ac012d9e58d1d87ac1e484755b5691a52568b8"}
MAX_BYTES = 128 * 1024 * 1024
INTERVAL = 6 * 3600


def installed(app):
    root = os.environ.get("LOCALAPPDATA")
    return bool(root and app == Path(root)/"OfferPathPilot"/PREFIX and
                (app/"host-build/AutoBidHost.exe").is_file() and not (app/".git").exists())


def version(value):
    if not re.fullmatch(r"(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}", value):
        raise ValueError("Invalid release version")
    parts = tuple(map(int, value.split(".")))
    if max(parts) > 65535:
        raise ValueError("Invalid version component")
    return parts


def candidate(release, current):
    tag = release["tag_name"]
    if release["draft"] or release["prerelease"] or not tag.startswith("v"):
        return None
    if tag[1:] in WITHDRAWN or version(tag[1:]) <= version(current):
        return None
    asset, = [a for a in release["assets"] if a["name"] == ASSET]
    url = f"https://github.com/lunahaze-ai/kal/releases/download/{tag}/{ASSET}"
    if (asset.get('digest') in BLOCKED_DIGESTS or asset["browser_download_url"] != url or not 0 < asset["size"] <= MAX_BYTES
            or not re.fullmatch(r"sha256:[0-9a-f]{64}", asset["digest"])):
        raise ValueError("Unexpected release asset")
    return dict(version=tag[1:], url=url, size=asset["size"], digest=asset["digest"])


class GitHubRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urlsplit(newurl)
        if parsed.scheme != "https" or parsed.netloc not in {
                "github.com", "api.github.com", "release-assets.githubusercontent.com",
                "objects.githubusercontent.com"}:
            raise ValueError("Unexpected release redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def download(url, limit):
    req = Request(url, headers={"User-Agent":"OfferPath-Pilot-Updater"})
    with build_opener(GitHubRedirect()).open(req, timeout=30) as response:
        content = response.read(limit+1)
        if len(content) > limit:
            raise ValueError("Oversized download")
        return content


def verify(content, meta):
    if meta.get("version") in WITHDRAWN or meta["digest"] in BLOCKED_DIGESTS:
        raise ValueError("Withdrawn release")
    if len(content) != meta["size"] or "sha256:"+sha256(content).hexdigest() != meta["digest"]:
        raise ValueError("Installer checksum mismatch")


def payload(content):
    # Read the embedded program files without launching the downloaded installer.
    end = content.rindex(b"PK\x05\x06")+22
    files = {}
    total = 0
    with ZipFile(io.BytesIO(content[:end])) as archive:
        for item in archive.infolist():
            if not item.filename.startswith(PREFIX):
                continue
            name = item.filename[len(PREFIX):]
            if name in {"host-build/AutoBidHost.exe", "configure.py"}:
                continue
            if (not re.fullmatch(r"(?:[a-z_]+\.py|dashboard\.(?:css|js)|requirements\.txt|extension/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_.-]+)",name)
                    or any(os.path.isreserved(p) for p in name.split("/")) or name in files):
                raise ValueError("Unexpected program path")
            total += item.file_size
            if total > 32*1024*1024:
                raise ValueError("Oversized program")
            files[name] = archive.read(item)
    return files


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        stream.write(data)
    try:
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def apply(app, files, expected, *, manual=False):
    old = json.loads((app/MANIFEST).read_bytes())
    new = json.loads(files[MANIFEST])
    if expected in WITHDRAWN:
        raise ValueError("Withdrawn release")
    if version(expected) <= version(old["version"]):
        return False
    if new["version"] != expected or not old.get("key") or any(
        old.get(k) != new.get(k) for k in ("key","manifest_version","minimum_chrome_version")):
        raise ValueError("Extension identity changed")
    for key in ("permissions","optional_permissions","host_permissions","optional_host_permissions"):
        before, after = set(old.get(key, [])), set(new.get(key, []))
        if manual and key == "host_permissions":
            before.add("https://app.offerpath.bid/*")
        if after - before:
            raise ValueError("Permission upgrade required")
    if files["requirements.txt"] != (app/"requirements.txt").read_bytes():
        raise ValueError("Runtime upgrade required")
    for required in ["host.py","pilot_update.py","extension/background.js","extension/update.mjs",
                     "extension/preview.html","extension/scrape.html","extension/applicants.html"]:
        if not files.get(required):
            raise ValueError("Incomplete program")
    changes = {}
    for name in sorted(files, key=lambda path:path == MANIFEST):
        path = app/name
        if path.resolve() != path or path.is_symlink():
            raise ValueError("Redirected program path")
        if name.endswith(".py"):
            compile(files[name], name, "exec")
        previous = path.read_bytes() if path.exists() else None
        if previous != files[name]:
            changes[path] = (previous, files[name])
    # Publish the extension version last. Preserve all operator data and launcher files.
    done = []
    try:
        for path, (_, data) in changes.items():
            write(path,data)
            done.append(path)
    except Exception:
        for path in reversed(done):
            previous = changes[path][0]
            if previous is None:
                path.unlink(missing_ok=True)
            else:
                write(path,previous)
        raise
    return True


@contextmanager
def exclusive(folder):
    import msvcrt
    folder.mkdir(parents=True,exist_ok=True)
    with (folder/"update.lock").open("a+b") as f:
        msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        yield


def fetch(app, folder):
    current = json.loads((app/MANIFEST).read_bytes())["version"]
    meta = candidate(json.loads(download(API, 2*1024*1024)), current)
    if meta:
        content = download(meta["url"],meta["size"])
        verify(content,meta)
        write(folder/"package.bin",content)
        write(folder/"ready.json",json.dumps(meta).encode())


def status(app=APP):
    if not installed(app):
        return "development"
    folder = app/"data/updates"
    try:
        if (folder/"ready.json").exists():
            return "staged"
        if (folder/"checking").exists():
            return "checking"
        if (folder/"error.txt").exists():
            return "manual" if (folder/"error.txt").read_text().strip() in (
                "Permission upgrade required","Runtime upgrade required","Extension identity changed") else "retry"
        return "current" if (folder/"checked").exists() else "pending"
    except OSError:
        return "pending"


def check_release(app=APP, *, manual=False):
    """Run in a dedicated native messaging process, independent of application work."""
    if not installed(app):
        return
    folder = app/"data/updates"
    try:
        with exclusive(folder):
            if (folder/"ready.json").exists():
                return
            if manual:
                # Explicit checks skip the schedule only. Installation still goes through idle().
                (folder/"checking").touch()
            elif not (folder/"checking").exists():
                return
            try:
                fetch(app,folder)
                (folder/"checked").touch()
                (folder/"error.txt").unlink(missing_ok=True)
            except Exception as exc:
                write(folder/"error.txt",type(exc).__name__.encode())
            finally:
                (folder/"checking").unlink(missing_ok=True)
    except OSError:
        return


def idle(app=APP, *, busy=False):
    if not installed(app):
        return
    folder = app/"data/updates"
    try:
        folder.mkdir(parents=True, exist_ok=True)
        active = folder/"last-busy"
        if busy:
            active.touch()
        with exclusive(folder):
            ready = folder/"ready.json"
            if ready.exists() and (busy or any(p.exists() and 0 <= time.time()-p.stat().st_mtime < 150
                                      for p in (ready, active))):
                return
            if ready.exists():
                try:
                    meta = json.loads(ready.read_bytes())
                    content = (folder/"package.bin").read_bytes()
                    verify(content,meta)
                    # A release can be withdrawn while the browser is busy.
                    current = json.loads((app/MANIFEST).read_bytes())["version"]
                    if candidate(json.loads(download(API, 2*1024*1024)), current) != meta:
                        raise ValueError("Staged release no longer current")
                    apply(app,payload(content),meta["version"])
                    (folder/"error.txt").unlink(missing_ok=True)
                except Exception as exc:
                    write(folder/"error.txt",str(exc).encode())
                finally:
                    ready.unlink(missing_ok=True)
                    (folder/"package.bin").unlink(missing_ok=True)
                return
            checking = folder/"checking"
            error = folder/"error.txt"
            marker = error if error.exists() else folder/"checked"
            delay = 900 if marker == error and status(app) != "manual" else INTERVAL
            for path, seconds in ((checking, 900), (marker, delay)):
                if path.exists() and 0 <= time.time()-path.stat().st_mtime < seconds:
                    return
            checking.touch()
            return True
    except OSError:
        return


if __name__ == "__main__":
    if sys.argv[1:] == ["--fetch"] and installed(APP):
        folder = APP/"data/updates"
        with exclusive(folder):
            try:
                fetch(APP,folder)
            except Exception as exc:
                write(folder/"error.txt",type(exc).__name__.encode())
    elif sys.argv[1:] == ["--upgrade"]:
        target = Path(os.environ["LOCALAPPDATA"])/"OfferPathPilot"/PREFIX
        if not installed(target):
            raise ValueError("Unknown installation")
        with exclusive(target/"data/updates"):
            files = {p.relative_to(APP).as_posix():p.read_bytes() for p in APP.rglob("*")
                     if p.is_file() and (p.parent==APP or APP/"extension" in p.parents) and p.name!="configure.py"}
            apply(target,files,json.loads(files[MANIFEST])["version"],manual=True)
