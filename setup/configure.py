"""Offline first-run check. Registration is performed by Setup only after this succeeds."""
import base64
import hashlib
import json
from pathlib import Path
import sys
import pypdf, fastembed, tzdata
import host

here = Path(__file__).resolve().parent
for folder in ("Profile", "Job Applications", "Resumes/Attachments", "OfferPath-bid/ref"):
    (here.parents[1] / folder).mkdir(parents=True, exist_ok=True)
manifest = json.loads((here / "extension/manifest.json").read_text(encoding="utf-8"))
digest = hashlib.sha256(base64.b64decode(manifest["key"])).hexdigest()[:32]
identity = "".join(chr(97 + int(n,16)) for n in digest)
launcher = here / "host-build/AutoBidHost.exe"
if not launcher.is_file():
    raise RuntimeError("Missing companion launcher")
launcher.with_suffix(".txt").write_text("\n".join([sys.executable, str(here / "host.py"), "", identity, ""]), encoding="utf-8")
(launcher.parent / "manifest.json").write_text(json.dumps({
    "name":"com.offerpath.pilot", "description":"OfferPath Bid", "path":str(launcher),
    "type":"stdio", "allowed_origins":["chrome-extension://" + identity + "/"]
}), encoding="utf-8")
