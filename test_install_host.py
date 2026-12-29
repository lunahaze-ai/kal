import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import install_host


class InstallerTests(unittest.TestCase):
    def test_registering_a_second_id_preserves_both_companion_origins(self):
        with tempfile.TemporaryDirectory() as temporary:
            home = Path(temporary)
            python = home / "python.exe"
            codex = home / "codex.exe"
            compiler = home / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
            compiler.parent.mkdir(parents=True)
            for executable in (python, codex, compiler):
                executable.touch()
            (home / "NativeHostLauncher.cs").write_text("launcher", encoding="utf-8")
            (home / "setup").mkdir()
            (home / "setup/BidPilot.ico").write_bytes(b"icon")
            (home / "host.py").touch()

            def compile_fixture(command, *, check):
                self.assertIn("/win32icon:" + str(home / "setup/BidPilot.ico"), command)
                Path(command[3].removeprefix("/out:")).touch()

            with patch.object(install_host, "HERE", home), patch.dict(install_host.os.environ, {"SystemRoot": str(home)}), \
                    patch.object(install_host.subprocess, "run", side_effect=compile_fixture):
                install_host.install("a" * 32, python, codex, build_only=True)
                path = install_host.install(["b" * 32, "b" * 32], python, codex, build_only=True)

            manifest = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(manifest["allowed_origins"], ["chrome-extension://" + char * 32 + "/" for char in "ab"])
            configuration = Path(manifest["path"]).with_suffix(".txt").read_text(encoding="utf-8").splitlines()
            self.assertEqual(configuration, [str(python.resolve()), str(home / "host.py"), str(codex.resolve()), "a" * 32, "b" * 32])


if __name__ == "__main__":
    unittest.main()
