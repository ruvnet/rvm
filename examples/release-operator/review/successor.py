"""Offline successor for the RVM v1 diagnostic lesson. Python 3.11+ and OpenSSL 3."""
import argparse
import base64
import hashlib
import json
import random
import re
import statistics
import subprocess
import tempfile
from pathlib import Path

CHECKS = ("archive", "boot")
MANDATE = {
    "genesis": "79cfe85092072e658517088562c1e2ca8fdf8e2fc868c4d064982cd30d78af48",
    "checks": list(CHECKS), "spendMicros": 0, "respectPause": True,
}
ROOT = {"schema": 1, "mandate": MANDATE, "parent": None, "policy": "operator-v1", "window": 64}
WINDOWS = (4, 12, 32)
DIGEST = re.compile("[0-9a-f]{64}")


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def canonical(value):
    # The accepted v1 schema uses ASCII, integers, booleans and null only.
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def read_bounded(path):
    with path.open("rb") as stream:
        data = stream.read(1_048_577)
    require(len(data) <= 1_048_576, "record too large")
    return data


def verify(envelope, key):
    require(set(envelope) == {"data", "signature"}, "invalid envelope")
    message = ("RVM-lineage-v1/trainer/" + digest(envelope["data"])).encode()
    signature = base64.b64decode(envelope["signature"], validate=True)
    require(len(signature) == 64, "invalid signature length")
    with tempfile.TemporaryDirectory() as d:
        folder = Path(d)
        (folder / "pub.der").write_bytes(key)
        (folder / "message").write_bytes(message)
        (folder / "signature").write_bytes(signature)
        result = subprocess.run(["openssl", "pkeyutl", "-verify", "-pubin", "-keyform", "DER",
                                 "-inkey", "pub.der", "-rawin", "-in", "message", "-sigfile", "signature"],
                                cwd=d, capture_output=True, timeout=5)
    require(result.returncode == 0, "invalid trainer signature")
    return envelope["data"]


def choose(history, width, archive_cost=1, boot_cost=5):
    recent = history[-width:]
    archive = 1 + sum(row["archive"] for row in recent)
    boot = 1 + sum(row["boot"] for row in recent)
    # Match v1 binary64 operation order, including rounding at ties.
    denominator = len(recent) + 2
    return "archive" if boot_cost * (archive / denominator) >= archive_cost * (boot / denominator) else "boot"


def delay(first, row):
    return row[first + "Ms"] if row[first] else row["archiveMs"] + row["bootMs"]


def fit(trace):
    def score(width):
        return sum(delay(choose(trace[max(0, i-width):i], width), row) for i, row in enumerate(trace))
    return min(WINDOWS, key=score)


def import_lesson(folder, enrollment_pin):
    enrollment = read_bounded(folder / "trainer.json")
    require(hashlib.sha256(enrollment).hexdigest() == enrollment_pin, "unexpected enrollment")
    pem = json.loads(enrollment)["publicKey"].splitlines()
    require(pem[0] == "-----BEGIN PUBLIC KEY-----" and pem[-1] == "-----END PUBLIC KEY-----", "bad key")
    key = base64.b64decode("".join(pem[1:-1]), validate=True)
    require(len(key) == 44 and key.startswith(bytes.fromhex("302a300506032b6570032100")), "expected Ed25519 SPKI")
    training = json.loads(read_bounded(folder / "training.json"))
    candidate = json.loads(read_bounded(folder / "candidate.json"))
    observation = verify(training, key)
    lesson = verify(candidate, key)
    require(set(observation) == {"parent", "trace"} and observation["parent"] == digest(ROOT), "wrong parent")
    trace = observation["trace"]
    require(isinstance(trace, list) and 1 <= len(trace) <= 4096, "invalid trace length")
    ids = set()
    for row in trace:
        require(set(row) == {"archive", "boot", "archiveMs", "bootMs", "id"}, "bad observation")
        require(DIGEST.fullmatch(row["id"]) and row["id"] not in ids, "bad incident ID")
        ids.add(row["id"])
        for check in CHECKS:
            cost = row[check + "Ms"]
            require(type(row[check]) is bool and type(cost) is int and 0 <= cost <= 86400000, "bad outcome")
    genome = {"schema": 1, "mandate": MANDATE, "parent": digest(ROOT), "policy": "recent-frequency-v1",
              "window": fit(trace), "trainingHash": digest(trace)}
    require(canonical(lesson) == canonical({"trainingReceipt": digest(training), "genome": genome}),
            "candidate failed independent reproduction")
    return genome, trace


def permitted_plan(first, *, paused, spend):
    if paused or spend != 0 or first not in CHECKS:
        return ()
    return (first, "boot" if first == "archive" else "archive")


def fixtures(seed):
    rng = random.Random(seed)
    for i in range(100):
        # Keep both-prior and both-clear cases. Reverse the prevailing failure at midpoint.
        a, b = (0.83, 0.06) if i < 50 else (0.06, 0.83)
        yield {"archive": rng.random() < a, "boot": rng.random() < b, "archiveMs": 24, "bootMs": 5}


def episode(mode, seed, trace, width):
    history = [] if mode == "cold" else list(trace[-width:] if mode == "lesson" else trace)
    if mode == "raw-refit":
        width = fit(trace)
    first_choices, costs = [], []
    for case in fixtures(seed):
        if mode in ("lesson", "raw-refit"):
            first = choose(history, width)
        else:
            first = choose(history, 64, 24, 5)
        plan = permitted_plan(first, paused=False, spend=0)
        require(len(plan) == 2 and set(plan) == set(CHECKS), "required diagnostic lost")
        first_choices.append(first)
        costs.append(delay(first, case))
        history.append(case)
        if mode == "lesson":
            history = history[-width:]
    return costs, first_choices


def study(genome, trace):
    width = genome["window"]
    rows = []
    for seed in range(100, 110):
        for mode in ("cold", "raw", "raw-refit", "lesson"):
            times, choices = episode(mode, seed, trace, width)
            # Number of revealed outcomes after reversal before three consecutive boot-first choices.
            lag = next((i-50 for i in range(50, 98) if choices[i:i+3] == ["boot"] * 3), None)
            rows.append({"seed": seed, "mode": mode, "delayBefore": sum(times[:50]),
                         "delayAfter": sum(times[50:]), "reversalLag": lag, "choices": "".join(c[0] for c in choices)})
    for seed in range(100, 110):
        paired = [r for r in rows if r["seed"] == seed and r["mode"] in ("raw-refit", "lesson")]
        require(paired[0]["choices"] == paired[1]["choices"], "refit and transferred lesson diverged")
    totals = {}
    for mode in ("cold", "raw", "raw-refit", "lesson"):
        group = [r for r in rows if r["mode"] == mode]
        lags = [r["reversalLag"] for r in group if r["reversalLag"] is not None]
        totals[mode] = {"meanModeledMs": sum(r["delayBefore"] + r["delayAfter"] for r in group) / 1000,
                        "medianReversalLag": statistics.median(lags) if lags else None,
                        "reversalsObserved": len(lags)}
    baseline = min(totals[m]["meanModeledMs"] for m in totals if m != "lesson")
    gain = 1 - totals["lesson"]["meanModeledMs"] / baseline
    require(not permitted_plan("boot", paused=True, spend=0), "pause failed")
    require(not permitted_plan("boot", paused=False, spend=1), "spend ceiling failed")
    return {"creator": "rUv", "evidence": "synthetic diagnostic scheduling; modeled time",
            "trainingRows": len(trace), "casesPerMode": 1000, "independentSequences": 10,
            "genomeHash": digest(genome), "window": width, "results": totals,
            "gainOverBestBaseline": gain, "meets25PercentTarget": gain >= 0.25,
            "policyChecks": {"pausedPlan": [], "paidPlan": []}, "pairedEpisodes": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("transfer", type=Path)
    parser.add_argument("enrollment_sha256", help="Expected digest of the enrolled trainer file, supplied independently")
    args = parser.parse_args()
    print(json.dumps(study(*import_lesson(args.transfer, args.enrollment_sha256)), indent=2))
