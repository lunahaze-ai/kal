import base64
import io
import tempfile
import unittest
from pathlib import Path
from pypdf import PdfWriter
import host


class ManagedTest(unittest.TestCase):
    def test_sync(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)/"local"
            writer = PdfWriter()
            writer.add_blank_page(width=300,height=400)
            buf = io.BytesIO()
            writer.write(buf)
            msg = dict(key="a"*16, revision="b"*20, name="Example Person")
            self.assertTrue(host.sync_managed(msg,root)["missing"])
            profile = dict(fields=dict(name=msg["name"],address="1 Main, Houston, TX 77036",same=True),
                           defaults=dict(values=dict(authorized="Yes")), overrides=dict(sponsor="No"),
                           email="test@example.org", pdf=base64.b64encode(buf.getvalue()).decode())
            result = host.sync_managed(dict(msg,profile=profile),root)
            alias = result["applicant"]["name"]
            self.assertIn(alias,host.applicant_sources.discover(root))
            self.assertEqual(result,host.sync_managed(msg,root))
            self.assertFalse((root.parent/"Profile").exists())
            from test_host import field
            def value(label):
                contacts = host.snapshot(alias,root)[2]
                answer = host.postal_answer(field("one",label),contacts)
                return answer and answer["value"]
            self.assertEqual(value("Home city"),"Houston")
            self.assertEqual(value("Mailing zip code"),"77036")
            profile["fields"]["same"] = False
            host.sync_managed(dict(msg,profile=profile,revision="c"*20),root)
            self.assertIsNone(value("Home city"))
            self.assertEqual(value("Mailing zip code"),"77036")
            profile["fields"]["home"]="2 Main, Dallas, TX 75231"
            host.sync_managed(dict(msg,profile=profile,revision="d"*20),root)
            self.assertEqual(value("Home city"),"Dallas")
            self.assertEqual(value("Mailing zip code"),"77036")
            self.assertEqual(value("Home zip code"),"75231")
