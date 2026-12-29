"""Build and register the Auto Bid Windows Native Messaging companion."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import NamedTemporaryFile


HERE = Path(__file__).resolve().parent
HOST_NAME = "com.offerpath.pilot"
ORIGIN_PREFIX = "chrome-extension://"
EXTENSION_ID = re.compile(r"[a-p]{32}")


def write_registration_file(path, content):
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as temporary:
        scratch_path = Path(temporary.name)
        try:
            temporary.write(content)
            temporary.close()
            scratch_path.replace(path)
        finally:
            scratch_path.unlink(missing_ok=True)


def install(extension_ids, python_exe, codex_exe, build_only):
    if isinstance(extension_ids, str):
        extension_ids = [extension_ids]
    if not extension_ids or any(not EXTENSION_ID.fullmatch(identity) for identity in extension_ids):
        raise ValueError("Supply one or more 32-character Chrome extension IDs.")
    if not python_exe.is_file() or not codex_exe or not codex_exe.is_file():
        raise ValueError("Supply the local Python and Codex executables.")
    compiler = Path(os.environ["SystemRoot"]) / "Microsoft.NET" / "Framework64" / "v4.0.30319" / "csc.exe"
    if not compiler.is_file():
        raise ValueError("The Windows .NET Framework C# compiler is unavailable.")
    build = HERE / "host-build"
    build.mkdir(exist_ok=True)
    launcher = HERE / "NativeHostLauncher.cs"
    icon = HERE / "setup" / "BidPilot.ico"
    revision = hashlib.sha256(launcher.read_bytes() + icon.read_bytes()).hexdigest()[:16]
    executable = build / f"AutoBidHost-{revision}.exe"
    manifest = build / "manifest.json"
    registered = []
    if manifest.is_file():
        existing = json.loads(manifest.read_text(encoding="utf-8"))
        if existing.get("name") == HOST_NAME:
            for origin in existing.get("allowed_origins", []):
                match = re.fullmatch(r"chrome-extension://([a-p]{32})/", origin)
                if match:
                    registered.append(match[1])
    identities = list(dict.fromkeys([*registered, *extension_ids]))
    if not executable.is_file():
        subprocess.run([str(compiler), "/nologo", "/target:exe", f"/out:{executable}", f"/win32icon:{icon}", str(launcher)], check=True)
    configuration = [python_exe.resolve(), HERE / "host.py", codex_exe.resolve(), *identities]
    write_registration_file(executable.with_suffix(".txt"), "\n".join(map(str, configuration)) + "\n")
    write_registration_file(manifest, json.dumps({
        "name": HOST_NAME, "description": "OfferPath Bid local companion", "path": str(executable), "type": "stdio",
        "allowed_origins": [f"{ORIGIN_PREFIX}{identity}/" for identity in identities],
    }, indent=2))
    if not build_only:
        import winreg
        key_path = rf"Software\Google\Chrome\NativeMessagingHosts\{HOST_NAME}"
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key_path) as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(manifest))
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("extension_ids", nargs="+", metavar="extension_id")
    parser.add_argument("--python-exe", type=Path, default=Path(sys.executable))
    codex_path = shutil.which("codex.exe")
    parser.add_argument("--codex-exe", type=Path, default=Path(codex_path) if codex_path else None)
    parser.add_argument("--build-only", action="store_true")
    args = parser.parse_args()
    if os.name != "nt":
        parser.exit(2, "The companion installer requires Windows.\n")
    try:
        print(install(args.extension_ids, args.python_exe, args.codex_exe, args.build_only))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    main()
