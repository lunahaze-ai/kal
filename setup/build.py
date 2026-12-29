"""Build an offline Windows distribution from the dedicated CPython runtime and locked environment."""
from pathlib import Path
import os, json, subprocess, zipfile, sys, tempfile
here = Path(__file__).resolve().parents[1]
setup = here / "setup"
out = here / "dist"
out.mkdir(exist_ok=True)
icon = "/win32icon:" + str(setup / "BidPilot.ico")
compiler = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
base = Path(sys.base_prefix)
site = Path(sys.prefix)/"Lib/site-packages"
app = "OfferPath-bid/auto_bid/"
if site.resolve() != (here/"data/venv/Lib/site-packages").resolve() or not base.is_relative_to(here/"data/python"):
    raise RuntimeError("Run with data/venv/Scripts/python.exe")
public_key="MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAraWN7O7Aw3u6Y42qE6ZySldW/rBP7P8iuLILcHdxYcQdaz5P5EaTMIJBcqw2JdbmGlsGlmFQ6K22IgLwaPs70KEnuckAOmBvqYNkkhTNePxTnfCH+UVTVp8udAOuKb/KgR3vW+eR9F1TgYpWE2dOsK47DpzCVdcTIPcrQvYR2UFIFZ63BOH4X0e7floRtyDlipTE77D1jyv4uVyH7ZGrgG9QPb9pcB9ebw5t5FKPis/xg6VtCaJkzNqwqVNOisyFYjNjl4wqDzwet5ejA9Rd9zkvYK4aCub6fWzeRz4X6qy4ha9JlKAy6VhgZq2SyI92Fqu5C6zwJWn0ruDfv8SA7wIDAQAB"
with tempfile.TemporaryDirectory(dir=out) as tmp:
    temp=Path(tmp)
    launcher=temp/"AutoBidHost.exe"
    subprocess.run([compiler,"/nologo","/target:exe",icon,f"/out:{launcher}",here/"NativeHostLauncher.cs"],check=True)
    archive=temp/"pilot.zip"
    with zipfile.ZipFile(archive,"w",zipfile.ZIP_DEFLATED,compresslevel=3) as z:
        def directory(src, prefix, skip=()):
            print("Packing",prefix,flush=True)
            for p in src.rglob("*"):
                rel=p.relative_to(src)
                if not p.is_file() or set(rel.parts).intersection(("__pycache__", ".git", *skip)) or p.suffix in (".pyc",".pdb"):
                    continue
                if p.is_symlink() or p.is_junction():
                    raise ValueError(p)
                z.write(p,prefix+rel.as_posix())
        for name in ("answer_memory applicant_sources application_decisions cafe_store classification dashboard draft_rules "
                     "host onboarding pilot_store platform_client question_topics retrieval screening trace_view applicant_editor pilot_update sheet_sync pilot_device").split():
            z.write(here/(name+".py"),app+name+".py")
        for name in ("dashboard.css","dashboard.js","requirements.txt"):
            z.write(here/name,app+name)
        z.write(launcher,app+"host-build/AutoBidHost.exe")
        z.write(setup/"configure.py",app+"configure.py")
        directory(here/"extension",app+"extension/",("manifest.json",))
        m=json.loads((here/"extension/manifest.json").read_text(encoding="utf-8"))
        m["key"]=public_key
        z.writestr(app+"extension/manifest.json",json.dumps(m,indent=2))
        for p in base.iterdir():
            if p.suffix.lower() in (".dll",".exe",".txt"): z.write(p,"runtime/"+p.name)
        directory(base/"Lib","runtime/Lib/",("site-packages","test","idlelib","tkinter","ensurepip"))
        directory(base/"DLLs","runtime/DLLs/")
        directory(site,"runtime/Lib/site-packages/",("direct_url.json","tests","__editable__"))
    subprocess.run([compiler,"/nologo","/target:winexe",icon,"/platform:x64","/r:System.IO.Compression.dll",
                    "/r:System.IO.Compression.FileSystem.dll",f"/resource:{archive},pilot.zip",
                    f"/out:{out/'OfferPathPilotSetup.exe'}",setup/"Setup.cs"],check=True)
    if "--audit" in sys.argv:
        # Verify the compiler embedded exactly the locally built archive before scanning.
        if (out/"OfferPathPilotSetup.exe").read_bytes().count(archive.read_bytes()) != 1:
            raise ValueError("Installer payload mismatch")
        audit = out/"audit"
        audit.mkdir()
        with zipfile.ZipFile(archive) as z:
            seen = set()
            for item in z.infolist():
                path = Path(item.filename)
                if (path.anchor or ".." in path.parts or ":" in item.filename or path in seen
                        or not item.filename.startswith((app, "runtime/"))):
                    raise ValueError(item.filename)
                seen.add(path)
            z.extractall(audit)
        print("Verified embedded archive:",len(seen),"files")
