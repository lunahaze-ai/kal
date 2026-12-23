from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import applicant_sources
import onboarding


class OnboardingTests(unittest.TestCase):
    def test_creating_second_applicant_is_repeatable_and_keeps_existing_notes(self):
        with TemporaryDirectory() as directory:
            vault = Path(directory).resolve()
            project = vault / "OfferPath-bid"
            for path in (vault / "Profile", vault / "Job Applications", vault / "Resumes" / "Attachments", project / "ref"):
                path.mkdir(parents=True)
            for name in ("Applicant One", "Applicant Two"):
                resume = f"{name}.pdf"
                (vault / "Resumes" / "Attachments" / resume).write_bytes(b"%PDF-1.5\n%%EOF\n")
                draft = onboarding.preview(project, {"mode": "create", "name": name, "resume": resume})
                onboarding.commit(project, draft)
                profile = vault / "Profile" / f"{name}.md"
                original = profile.read_text(encoding="utf-8").replace("| Full name | |", f"| Full name | {name} |")
                profile.write_text(original, encoding="utf-8")
                onboarding.commit(project, draft)
                self.assertEqual(profile.read_text(encoding="utf-8"), original)
                with patch.object(applicant_sources, "WORKSPACE", project):
                    links = applicant_sources.resolve(name, project)
                    self.assertEqual(Path(links["resume"]).name, resume)
                    self.assertEqual(Path(links["profile"]), profile)

    def test_invalid_name_and_unapproved_path_are_rejected(self):
        with TemporaryDirectory() as directory:
            project = Path(directory)
            with self.assertRaises(ValueError):
                onboarding.preview(project, {"mode": "create", "name": "../Applicant"})
            with self.assertRaises(ValueError):
                onboarding.preview(project, {"mode": "create", "name": "Applicant",
                                             "resume": "../Approved.pdf"})
