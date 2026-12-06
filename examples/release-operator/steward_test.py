import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from steward import HERE, LEDGER, tick


class StewardTests(unittest.TestCase):
    def test_read_only_proposal_replay_and_concurrent_pause(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            def git(*args):
                return subprocess.check_output(["git", "-C", str(repo), *args])
            git("init", "-q", "-b", LEDGER.removeprefix("refs/heads/"), "--template=")
            git("config", "user.name", "Fixture")
            git("config", "user.email", "fixture@example.invalid")
            git("config", "receive.denyCurrentBranch", "updateInstead")
            file = repo / "checkpoint.json"
            def commit(value):
                file.write_text(json.dumps(value))
                git("add", "checkpoint.json")
                git("commit", "-qm", "fixture")
            commit(dict(schema=1, generation=0, paused=False, lastSlot=-1, receipts=[]))
            def proposal(prior, output, slot):
                state = json.loads(prior.read_bytes())
                state.update(generation=state["generation"]+1,lastSlot=slot)
                state["receipts"].append(dict(id=f"audit-{slot}",mode="audit",actualMoneyMovedCents=0,
                                              evidence={"review":{"version":1}},purposeSha256=hashlib.sha256((HERE/"PURPOSE.md").read_bytes()).hexdigest()))
                output.write_text(json.dumps(state))
            def unexpected(*args): self.fail("unnecessary probe")
            output = repo / "observer-result.json"
            original = git("rev-parse","HEAD")
            self.assertEqual(tick(str(repo), output, lambda a,b:proposal(a,b,1), lambda:21600), "local proposal saved")
            self.assertEqual(git("rev-parse","HEAD"),original)
            commit(json.loads(output.read_text())["proposal"])
            output.unlink()
            self.assertEqual(tick(str(repo), output, unexpected, lambda:21600), "already recorded")
            def pause_during_probe(prior, output):
                state = json.loads(file.read_bytes())
                state["paused"] = True
                commit(state)
                proposal(prior, output, 2)
            self.assertEqual(tick(str(repo),output,pause_during_probe,lambda:43200),"checkpoint changed")
            self.assertFalse(output.exists())
            self.assertEqual(tick(str(repo),output,unexpected,lambda:43200),"paused")
            self.assertEqual(json.loads(file.read_bytes())["generation"],1)


if __name__ == "__main__":
    unittest.main()
