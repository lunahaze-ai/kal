import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import pilot_update as u


class Updates(unittest.TestCase):
    def setUp(self):
        self.root=Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ,LOCALAPPDATA=str(self.root)))
        self.app=self.root/"OfferPathPilot"/u.PREFIX
        self.folder=self.app/"data/updates"
        self.folder.mkdir(parents=True)
        self.old={"version":"0.5.295","key":"example"}
        self.files={name:b"# example" for name in ("host.py","pilot_update.py","extension/background.js",
            "extension/update.mjs","extension/preview.html","extension/scrape.html","extension/applicants.html","requirements.txt")}
        self.files[u.MANIFEST]=json.dumps(dict(self.old,version="0.5.296")).encode()
        for key,value in self.files.items():
            u.write(self.app/key,value)
        u.write(self.app/u.MANIFEST,json.dumps(self.old).encode())
        u.write(self.app/"host-build/AutoBidHost.exe",b"test")
        self.files["host.py"]=b"# replacement"
        self.release=dict(tag_name="v0.5.296",draft=False,prerelease=False,assets=[dict(
            name=u.ASSET,size=4,digest="sha256:"+u.sha256(b"data").hexdigest(),
            browser_download_url="https://github.com/lunahaze-ai/kal/releases/download/v0.5.296/"+u.ASSET)])

    def test_withdrawn_release(self):
        self.assertIsNone(u.candidate(dict(self.release, tag_name="v0.5.300"), "0.5.299"))
        meta = u.candidate(self.release, "0.5.295")
        with self.assertRaisesRegex(ValueError, "Withdrawn"):
            u.verify(b"data", dict(meta, version="0.5.300"))
        with self.assertRaisesRegex(ValueError, "Withdrawn"):
            u.verify(b"data", dict(meta, digest=next(iter(u.BLOCKED_DIGESTS))))
        with self.assertRaisesRegex(ValueError, "Withdrawn"):
            u.apply(self.app, self.files, "0.5.300", manual=True)

    def test_recheck_before_install(self):
        self.assertIsNone(u.candidate(dict(self.release, tag_name="v0.7.1"), "0.7.0"))
        for response in (OSError(), json.dumps(dict(self.release,draft=True)),
                         json.dumps(self.release).replace(self.release["assets"][0]["digest"],"sha256:"+"0"*64)):
            with patch.object(u,"download",side_effect=[json.dumps(self.release),b"data",response]), patch.object(u,"apply") as install:
                u.fetch(self.app,self.folder)
                os.utime(self.folder/"ready.json",(1000,1000))
                u.idle(self.app)
                install.assert_not_called()
                self.assertFalse((self.folder/"package.bin").exists())
                self.assertEqual(u.status(self.app),"retry")

    def test_stable_only(self):
        self.assertIsNone(u.candidate(self.release,"0.5.296"))
        self.assertIsNone(u.candidate(self.release,"0.5.300"))
        self.assertIsNone(u.candidate(dict(self.release,prerelease=True),"0.5.295"))
        with self.assertRaises(ValueError):
            u.verify(b"fake",u.candidate(self.release,"0.5.295"))
        self.release["assets"][0]["browser_download_url"]="https://example.org/other"
        with self.assertRaises(ValueError):
            u.candidate(self.release,"0.5.295")

    def test_stage_wait_for_idle_and_preserve_data(self):
        with patch.object(u,"download",side_effect=[json.dumps(self.release),b"data"]):
            u.fetch(self.app,self.folder)
        sentinel=self.app/"data/queue.db"
        sentinel.write_bytes(b"jobs")
        os.utime(self.folder/"ready.json",(1000,1000))
        u.idle(self.app,busy=True)
        with patch.object(u,"download",return_value=json.dumps(self.release)), patch.object(u,"payload",return_value=self.files) as read:
            u.idle(self.app)
            read.assert_not_called()
            os.utime(self.folder/"last-busy",(1000,1000))
            u.idle(self.app)
            read.assert_called_once()
        self.assertEqual((self.app/u.MANIFEST).read_bytes(),self.files[u.MANIFEST])
        self.assertEqual(sentinel.read_bytes(),b"jobs")

    def test_rollback_and_identity(self):
        with self.assertRaises(ValueError):
            u.apply(self.app,{**self.files,u.MANIFEST:b'{"version":"0.5.296","key":"other"}'},"0.5.296")
        write=u.write
        def fail(path,data):
            if path.name=="manifest.json": raise PermissionError()
            write(path,data)
        with patch.object(u,"write",fail), self.assertRaises(PermissionError):
            u.apply(self.app,self.files,"0.5.296")
        self.assertEqual((self.app/"host.py").read_bytes(),b"# example")

    def test_throttle_and_ignore_checkout(self):
        self.assertFalse(u.idle(self.root))
        self.assertTrue(u.idle(self.app,busy=True))
        self.assertFalse(u.idle(self.app))
        self.assertEqual(u.status(self.app),"checking")
        with patch.object(u,"download",side_effect=OSError()):
            u.check_release(self.app)
        self.assertEqual(u.status(self.app),"retry")
        self.assertFalse(u.idle(self.app))
        os.utime(self.folder/"error.txt",(1000,1000))
        self.assertTrue(u.idle(self.app,busy=True))
        with patch.object(u,"download",return_value=json.dumps(dict(self.release,prerelease=True))):
            u.check_release(self.app)
        self.assertEqual(u.status(self.app),"current")
        self.assertFalse(u.idle(self.app))

    def test_new_site_requires_explicit_installer(self):
        manifest = dict(self.old,version="0.5.296",host_permissions=["https://app.offerpath.bid/*"])
        self.files[u.MANIFEST]=json.dumps(manifest).encode()
        with self.assertRaisesRegex(ValueError,"Permission"):
            u.apply(self.app,self.files,"0.5.296")
        self.assertTrue(u.apply(self.app,self.files,"0.5.296",manual=True))
        manifest.update(version="0.5.297",host_permissions=["https://other.example/*"])
        self.files[u.MANIFEST]=json.dumps(manifest).encode()
        with self.assertRaisesRegex(ValueError,"Permission"):
            u.apply(self.app,self.files,"0.5.297",manual=True)

    def test_update_now_checks_immediately_but_never_installs_while_busy(self):
        (self.folder/"checked").touch()
        self.assertFalse(u.idle(self.app))
        with patch.object(u,"download",side_effect=[json.dumps(self.release),b"data"]) as fetch:
            u.check_release(self.app,manual=True)
            self.assertEqual(u.status(self.app),"staged")
            u.check_release(self.app,manual=True)
            self.assertEqual(fetch.call_count,2)
        self.assertFalse(u.idle(self.app,busy=True))
        self.assertEqual(json.loads((self.app/u.MANIFEST).read_bytes()),self.old)

    def test_manual_rejects_checksum_failure(self):
        with patch.object(u,"download",side_effect=[json.dumps(self.release),b"fake"]):
            u.check_release(self.app,manual=True)
        self.assertEqual(u.status(self.app),"retry")
        self.assertFalse((self.folder/"ready.json").exists())
