"""Offline continuity drill for a two-ref RVM Git bundle. Requires Python 3 and Git."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile


REFS = ("refs/heads/operator", "refs/heads/receipts")


def git(repo, *args):
    return subprocess.check_output(
        ["git", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always",
         "--no-replace-objects", "-C", str(repo), *map(str, args)]
    )


def verify(bundle, operator, receipts):
    for oid in (operator, receipts):
        if not re.fullmatch(r"[0-9a-f]{40}", oid):
            raise ValueError("Supply both full, independently recorded Git commit IDs")
    with tempfile.TemporaryDirectory() as tmp:
        git(tmp, "init", "-q", "--bare", "--template=")
        heads = git(tmp, "bundle", "list-heads", bundle).decode().splitlines()
        if sorted(heads) != sorted(f"{oid} {ref}" for oid, ref in zip((operator, receipts), REFS)):
            raise ValueError("Archive references differ from trusted commits")
        git(tmp, "bundle", "verify", bundle)
        git(tmp, "fetch", "-q", "--no-tags", str(bundle), *(ref + ":" + ref for ref in REFS))
        git(tmp, "fsck", "--full", "--strict", "--no-dangling", operator, receipts)
        raw = git(tmp, "show", receipts + ":checkpoint.json")
        checkpoint = json.loads(raw)
        if checkpoint.get("schema") != 1 or type(checkpoint.get("paused")) is not bool:
            raise ValueError("Unknown checkpoint format")
        purpose = git(tmp, "show", operator + ":examples/release-operator/PURPOSE.md")
        return dict(operator=operator, receipts=receipts, generation=checkpoint["generation"],
                    lastSlot=checkpoint["lastSlot"], paused=checkpoint["paused"],
                    checkpointSha256=hashlib.sha256(raw).hexdigest(),
                    purposeSha256=hashlib.sha256(purpose).hexdigest())


def archive(repo, destination):
    if git(repo, "rev-parse", "--is-shallow-repository").strip() != b"false":
        raise ValueError("Complete ancestry required")
    commits = [git(repo, "rev-parse", "--verify", ref + "^{commit}").decode().strip() for ref in REFS]
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        candidate = Path(tmp) / "rvm.bundle"
        git(repo, "bundle", "create", candidate, *REFS)
        report = verify(candidate, *commits)
        # Publish exclusively after the offline drill succeeds.
        destination.hardlink_to(candidate)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="action", required=True)
    pack = subs.add_parser("pack")
    pack.add_argument("repo", type=Path)
    pack.add_argument("bundle", type=Path)
    check = subs.add_parser("verify")
    check.add_argument("bundle", type=Path)
    check.add_argument("operator")
    check.add_argument("receipts")
    args = parser.parse_args()
    bundle = args.bundle.resolve()
    report = archive(args.repo, bundle) if args.action == "pack" else verify(bundle, args.operator, args.receipts)
    print(json.dumps(report, sort_keys=True))
