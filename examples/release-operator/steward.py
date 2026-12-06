"""Observe the authorized release ledger and save one local audit proposal."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

LEDGER = "refs/heads/mission/release-receipts"
ORIGIN = "https://github.com/ruvnet/rvm.git"
HERE = Path(__file__).resolve().parent


def tick(remote, destination, run_probe, clock=time.time):
    with tempfile.TemporaryDirectory() as temp:
        repo = Path(temp)
        def git(*args):
            return subprocess.check_output(["git", "-C", str(repo), *args]).decode().strip()
        git("init", "-q", "--template=")
        git("fetch", "-q", "--no-tags", "--depth=1", remote, LEDGER)
        base = git("rev-parse", "FETCH_HEAD")
        git("checkout", "-q", "--detach", base)
        checkpoint = repo / "checkpoint.json"
        if checkpoint.is_symlink() or not checkpoint.is_file():
            raise ValueError("Expected a regular checkpoint file")
        prior = json.loads(checkpoint.read_bytes())
        slot = int(clock()) // 21600
        if (prior.get("schema") != 1 or type(prior.get("paused")) is not bool or
                type(prior.get("lastSlot")) is not int or type(prior.get("generation")) is not int):
            raise ValueError("Invalid checkpoint")
        history = prior.get("receipts")
        if (prior["generation"] < 0 or not isinstance(history, list) or
                len(history) != min(prior["generation"], 64) or
                (not history and prior["lastSlot"] != -1) or
                (history and history[-1].get("id") != f"audit-{prior['lastSlot']}")):
            raise ValueError("Invalid checkpoint history")
        if prior["paused"] or prior["lastSlot"] >= slot:
            return "paused" if prior["paused"] else "already recorded"
        output = repo / "proposal.json"
        run_probe(checkpoint, output)
        proposal = json.loads(output.read_bytes())
        if proposal["generation"] != prior["generation"] + 1 or proposal["lastSlot"] != slot:
            raise ValueError("Unexpected proposal, retry on next wake")
        receipt = proposal["receipts"][-1]
        expected_purpose = hashlib.sha256((HERE / "PURPOSE.md").read_bytes()).hexdigest()
        if proposal["receipts"] != history[-63:] + [receipt]:
            raise ValueError("Proposal changed prior evidence")
        if (proposal["paused"] is not False or receipt["id"] != f"audit-{slot}" or
                receipt["mode"] != "audit" or receipt["actualMoneyMovedCents"] != 0 or
                not receipt["evidence"].get("review") or receipt.get("purposeSha256") != expected_purpose):
            raise ValueError("Incomplete reviewed audit")
        current = git("ls-remote", "--refs", remote, LEDGER).split()
        if current != [base, LEDGER]:
            return "checkpoint changed"
        # The observer produces a local file only. The canonical ledger is read only.
        result = json.dumps({"baseCommit":base, "proposal":proposal}, separators=(",", ":"))
        with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as local:
            stage = Path(local.name)
            try:
                local.write(result.encode() + b"\n")
                local.flush()
                os.fsync(local.fileno())
                os.link(stage, destination)
            finally:
                stage.unlink(missing_ok=True)
        return "local proposal saved"



if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rgi_policy", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    def probe(prior, output):
        subprocess.run(["node", str(HERE / "scheduled.mjs"), str(prior), str(output),
                        str(args.rgi_policy.resolve())], check=True, timeout=300)
    print(tick(ORIGIN, args.output, probe))
