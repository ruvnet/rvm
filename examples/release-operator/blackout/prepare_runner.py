"""Restore the public release on a fresh runner before disconnecting its network."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile

from blackout import assets, prepare

ORIGIN = "https://rvm-mcpfs-preview.ruv.workers.dev"
CHUNK = 16 * 1024 * 1024


def retrieve(workbench, route, row):
    digest, size, source = row
    name = Path(route).name
    is_disk = route.startswith("images/")
    url = (f"{ORIGIN}/images/{digest}/{name}" if is_disk else f"{ORIGIN}/{route}")
    target = workbench / source
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        with target.open("rb") as existing:
            if target.stat().st_size == size and hashlib.file_digest(existing, "sha256").hexdigest() == digest:
                return
        raise ValueError(f"Existing input differs from pinned {name}")
    with tempfile.TemporaryDirectory(dir=target.parent) as staging:
        tmp = Path(staging) / "download"
        with tmp.open("xb") as output:
            output.truncate(size)

            def fetch(offset):
                count = min(CHUNK, size - offset)
                part = Path(staging) / str(offset)
                flags = ["--range", f"{offset}-{offset + count - 1}"] if is_disk else []
                subprocess.run(["curl", "--proto", "=https", "--fail", "--silent", "--show-error",
                                "--retry", "3", "--retry-all-errors", "--max-time", "120",
                                "--max-filesize", str(count), *flags, "--output", str(part), url], check=True)
                data = part.read_bytes()
                if len(data) != count or os.pwrite(output.fileno(), data, offset) != count:
                    raise ValueError(f"Incomplete chunk at {offset} for {name}")
                part.unlink()
            with ThreadPoolExecutor(max_workers=4) as workers:
                list(workers.map(fetch, range(0, size, CHUNK)))
        with tmp.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise ValueError(f"Digest mismatch for {name}")
        os.link(tmp, target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workbench", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    rows = assets()
    for route, row in rows.items():
        if route.startswith(("images/", "mcpfs/")):
            retrieve(args.workbench, route, row)
    prepare(args.workbench, args.destination, rows)
