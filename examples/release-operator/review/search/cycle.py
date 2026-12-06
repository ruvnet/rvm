"""Produce one proposed hourly research checkpoint. Git compare-and-swap is external."""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
SENTINEL, SMALL, LARGE = 1_000, 25_000, 1_250_000
EMPTY = dict(schema=1, paused=False, generation=0, lastSlot=-1, parent=0, offset=0,
             totalEpisodes=0, totalEvaluations=0, lastLargeSlot=-1, last=None)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def utc_hour():
    return int(time.time()) // 3600


def outcome(state, slot):
    require(type(state) is dict and set(state) == set(EMPTY), "invalid checkpoint fields")
    integer_fields = ("schema","generation","lastSlot","parent","offset","totalEpisodes","totalEvaluations","lastLargeSlot")
    require(all(type(state[k]) is int for k in integer_fields) and state["schema"] == 1
            and type(state["paused"]) is bool, "bad checkpoint types")
    gen, last = state["generation"], state["lastSlot"]
    require(0 <= state["parent"] < 20 and 0 <= state["offset"] < 20 and gen >= 0
            and -1 <= state["lastLargeSlot"] <= last and state["totalEpisodes"] >= 0
            and state["totalEvaluations"] == state["totalEpisodes"] * 800, "invalid checkpoint counters")
    if gen == 0:
        require({**state, "paused": False} == EMPTY, "invalid initial checkpoint")
    else:
        record = state["last"]["result"]
        require(last >= 0 and record["slot"] == last and record["candidate_id"] == state["parent"]
                and (record["grid_offset"] + 4) % 20 == state["offset"]
                and record["episodes"] in (SENTINEL, SMALL, LARGE) and state["totalEpisodes"] >= record["episodes"]
                and type(record["screen_pass"]) is bool, "invalid preceding receipt")
    if state["paused"] or last >= slot:
        return "paused" if state["paused"] else "duplicate"
    if gen == 0:
        return "pilot"
    if state["last"]["result"]["screen_pass"] and slot - state["lastLargeSlot"] >= 24:
        return "confirmation"
    if state["last"]["result"]["max_gain_fraction_on_validation"] < 0.25:
        return "sentinel"
    return "search"


def execute(state, slot, mode):
    rust = shutil.which("rustc")
    require(rust is not None, "rustc required")
    source = HERE / "batch.rs"
    env = {**os.environ, "LC_ALL": "C"}
    episodes = {"search": SMALL, "sentinel": SENTINEL, "pilot": LARGE, "confirmation": LARGE}[mode]
    with tempfile.TemporaryDirectory(prefix="rvm-hour-") as tmp:
        exe = Path(tmp) / "batch"
        test = Path(tmp) / "test"
        for options in (["--test", "-o", test], ["-C", "opt-level=3", "-C", "target-cpu=native", "-o", exe]):
            subprocess.run([rust, "--edition=2021", source, *options], check=True, timeout=30, env=env)
        subprocess.run([test], check=True, timeout=15, stdout=subprocess.DEVNULL, env=env)
        cmd = [exe, str(slot), str(episodes), str(state["parent"]), str(state["offset"])]
        if mode == "confirmation":
            cmd.append("confirm")
        result = json.loads(subprocess.check_output(cmd, timeout=90, env=env))
    require(result["slot"] == slot and result["episodes"] == episodes and result["arms"] == 8
            and result["steps_per_episode"] == 100 and result["policy_evaluations"] == episodes * 800
            and result["train_episodes"] + result["validation_episodes"] == episodes
            and result["candidate_id"] in result["candidate_ids"]
            and result["parent_id"] == state["parent"] and result["grid_offset"] == state["offset"]
            and result["confirm_parent"] == (mode == "confirmation")
            and (mode != "confirmation" or result["candidate_id"] == state["parent"]), "invalid batch result")
    receipt = {"mode": mode, "sourceSha256": hashlib.sha256(source.read_bytes()).hexdigest(),
               "driverSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
               "rustc": subprocess.check_output([rust, "--version"], text=True, timeout=5).strip(),
               "result": result}
    return {**state, "last": receipt, "generation": state["generation"] + 1, "lastSlot": slot,
            "parent": result["candidate_id"], "offset": (state["offset"] + 4) % 20,
            "totalEpisodes": state["totalEpisodes"] + episodes,
            "totalEvaluations": state["totalEvaluations"] + result["policy_evaluations"],
            "lastLargeSlot": slot if episodes == LARGE else state["lastLargeSlot"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("prior", type=Path)
    parser.add_argument("proposal", type=Path)
    args = parser.parse_args()
    require(args.prior.stat().st_size <= 32768, "checkpoint too large")
    state = json.loads(args.prior.read_text())
    slot = utc_hour()
    mode = outcome(state, slot)
    if mode in ("duplicate", "paused"):
        print(mode)
        return
    next_state = execute(state, slot, mode)
    require(slot == utc_hour(), "slot expired")
    with args.proposal.open("x") as f:
        json.dump(next_state, f, indent=2, allow_nan=False)
        f.write("\n")
    print("proposal", slot, mode)


if __name__ == "__main__":
    main()
