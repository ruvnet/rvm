import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from continuity import archive, git, verify


class ContinuityTests(unittest.TestCase):
    def test_offline_restore_and_negative_controls(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repo = root / "source"
            repo.mkdir()
            git(repo, "init", "-q", "-b", "operator", "--template=")
            git(repo, "config", "user.name", "Fixture")
            git(repo, "config", "user.email", "fixture@example.invalid")
            charter = repo / "examples/release-operator/PURPOSE.md"
            charter.parent.mkdir(parents=True)
            charter.write_text("Public good\n")
            git(repo, "add", ".")
            git(repo, "commit", "-qm", "fixture charter")
            git(repo, "switch", "-q", "--orphan", "receipts")
            (repo / "checkpoint.json").write_text(json.dumps(dict(schema=1, generation=0,
                                                                    lastSlot=-1, paused=True, receipts=[])))
            git(repo, "add", ".")
            git(repo, "commit", "-qm", "fixture paused")
            bundle = root / "life.bundle"
            saved = archive(repo, bundle)
            repo.rename(root / "unavailable")
            self.assertTrue(verify(bundle, saved["operator"], saved["receipts"])["paused"])
            with self.assertRaises(ValueError):
                verify(bundle, "a" * 40, saved["receipts"])
            with self.assertRaises(FileExistsError):
                archive(root / "unavailable", bundle)
            bundle.write_bytes(bundle.read_bytes()[:-64])
            with self.assertRaises(subprocess.CalledProcessError):
                verify(bundle, saved["operator"], saved["receipts"])


if __name__ == "__main__":
    unittest.main()
