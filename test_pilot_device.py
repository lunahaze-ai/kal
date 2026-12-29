import hashlib
import json
import os
import tempfile
import subprocess
import sys
import unittest
from unittest.mock import patch
import pilot_device as device


@unittest.skipUnless(os.name=="nt","Windows account protection")
class Pairing(unittest.TestCase):
    def test_cross_process_storage_and_restrictions(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ,LOCALAPPDATA=folder), patch.object(device,"fetch") as fetch:
            def call(command,**kwargs):
                return device.handle(dict(command=command,**kwargs),lambda data: {"saved":True})
            fetch.return_value={"accounts":[]}
            self.assertEqual(call("status")["state"],"unpaired")
            start=call("start")
            self.assertEqual(start["state"],"pending")
            result=call("finish",workspace="w",user=3,id="abc",digest=start["digest"])
            self.assertEqual(result["state"],"paired")
            other=subprocess.check_output([sys.executable,"-B","-c",
                "import pilot_device as d; print(d.handle(dict(command='status'),None)['id'])"])
            self.assertEqual(other.strip(),b"abc")
            secret=fetch.call_args.args[0]["secret"]
            self.assertEqual(hashlib.sha256(secret.encode()).hexdigest(),start["digest"])
            self.assertNotIn(secret,json.dumps(result))
            for file in device.Path(folder).rglob("*.db"):
                self.assertNotIn(secret.encode(),file.read_bytes())
            self.assertEqual(call("fetch",path="directory")["scope"],'["w",3]')
            self.assertEqual(call("fetch",path="directory",expected="other")["state"],"changed")
            self.assertEqual(call("fetch",path="profiles/2",body={})["state"],"denied")
            self.assertEqual(call("fetch",path="waits/abc/message/1")["state"],"denied")
            fetch.return_value={"revision":"r","defaults":{"version":"v"},"pdf":"x"*2000000}
            self.assertEqual(call("fetch",path="profiles/2",revision="r",version="v",args={})["data"],{"saved":True})
            fetch.side_effect=device.HTTPError("https://app.offerpath.bid",401,"Revoked",{},None)
            self.assertEqual(call("fetch",path="directory")["state"],"revoked")
            call("forget")
            self.assertEqual(call("status")["state"],"unpaired")

    def test_companion_identity_and_edge_error(self):
        import io
        with patch.object(device,"build_opener") as opener:
            open_request=opener.return_value.open
            open_request.return_value.__enter__.return_value.read.return_value=b'{}'
            device.fetch(dict(workspace="w",secret="example"),"directory")
            self.assertTrue(open_request.call_args.args[0].get_header("User-agent").startswith("OfferPathBidCompanion/"))
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ,LOCALAPPDATA=folder):
            for body,state in [(b"error code: 1010","edge-blocked"),(b"Forbidden","device-forbidden")]:
                err=device.HTTPError("https://app.offerpath.bid",403,"Denied",{},io.BytesIO(body))
                with patch.object(device,"dispatch",side_effect=err):
                    self.assertEqual(device.handle({"command":"start"},None)["state"],state)
