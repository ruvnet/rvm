"""Offline analytic limits for the twenty frozen v1 candidate rules.

A full window of failures exclusive to one diagnostic is followed by failures
exclusive to the other. Lag counts newly observed outcomes before the next
decision selects the new failing check first. Zero means already selected.
None means unreachable even after replacing the whole window. These synthetic
step responses do not estimate field latency or change a policy score.
"""
import argparse
import errno
import hashlib
import json
import re
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from functools import lru_cache
from itertools import accumulate, combinations
from math import ceil, comb, floor, gcd
from pathlib import Path

PROBE_ARCHIVE_SHA256 = "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382"
BASELINE_SHA256 = "3bbeb813e1d42da5f2a11c59e1f580e20611621133e1a6b4fafbc7b7fd0ddd4e"
V1_MS = {"archive": 24, "boot": 5}
RETAINED_AUDITS = 64
BASELINE_WIDTHS = {"cold64": 64, "raw64": 64, "legacy4": 4}
WIDTHS = (2, 4, 8, 16, 32)
PRIORS = (1, 2, 4, 8)
REVIEW_POLICY_V1 = "b00a48aafd1b1d70ed968085b57eaa171cb2294cd69925143a665d269b33a5a5"
# SHA256 of PURPOSE.md at the ADR 162 operator pin.
AUDIT_PURPOSE_V1 = "45d7822c8b37f08ee4bce080347bef2a58321980a28385f51d5616f8217d9cec"


def shared_burst_cost(width, prior, length):
    """Excess modeled delay during a joint failure burst and one recovery window."""
    if not 1 <= length <= width:
        raise ValueError("burst length must be between one and the window width")
    limit = (5 * width - 19 * prior) // 24
    # If the burst crosses the threshold, its oldest failures remain in the
    # window until width - length recovery observations have displaced the padding.
    recovery_lag = 0 if length <= limit else min(width, width - limit)
    return {"during": 19 * min(length, max(0, limit + 1)), "recovery": 5 * recovery_lag}


def recovery_lag_bounds(width, prior, shared_count):
    """Archive fails throughout. Bound recovery after boot stops failing."""
    if not 0 <= shared_count <= width:
        raise ValueError("shared count must fit the window")
    limit = (5 * width - 19 * prior) // 24
    if limit < 0:
        return None  # Even a fully archive-only history cannot select archive.
    if shared_count <= limit:
        return {"earliest": 0, "latest": 0}
    # The (shared_count - limit)th oldest shared failure must leave.
    # Oldest-packed and newest-packed histories attain the two bounds.
    return {"earliest": shared_count - limit, "latest": width - limit}


def periodic_archive_failures(width, prior, period=25, failures=5):
    """Count archive-first decisions on failing phases. Boot always passes."""
    if width < 1 or prior < 1 or not 1 <= failures <= period:
        raise ValueError("expected positive window, prior and valid failure count")
    cycles, remainder = divmod(width, period)
    # Fix the current phase as a failure. Each complete past cycle contributes
    # all failures. The remaining history excludes the current phase.
    outside = period - 1 - remainder
    caught = 0
    for recent in range(max(0, failures - 1 - outside), min(remainder, failures - 1) + 1):
        if 5 * (prior + cycles * failures + recent) >= 24 * prior:
            caught += comb(remainder, recent) * comb(outside, failures - 1 - recent)
    placements = comb(period, failures)
    return {"placements": placements, "failures": failures * placements,
            "archive_first_on_failure": period * caught}


def periodic_placement_totals(width, prior, period=32, shared=4):
    """Sum excess delay over every placement in one repeating synthetic cycle."""
    if width < 1 or period < 1 or not 0 <= shared <= period:
        raise ValueError("expected a positive window and period with valid joint failure count")
    # Full cycles contribute a fixed count. The trailing partial cycle
    # samples distinct earlier phases and excludes the current phase.
    cycles, distinct_past = divmod(width, period)
    outside = period - 1 - distinct_past
    saved = lost = 0
    for joint_now in (0, 1):
        for recent in range(distinct_past + 1):
            other = shared - joint_now - recent
            if not 0 <= other <= outside:
                continue
            history_count = cycles * shared + recent
            archive_first = 5 * (width + prior) >= 24 * (prior + history_count)
            if archive_first:
                continue
            decisions = period * comb(distinct_past, recent) * comb(outside, other)
            if joint_now:
                saved += 19 * decisions
            else:
                lost += 5 * decisions
    placements = comb(period, shared)
    # Fixed archive first loses 19 ms to the oracle on each joint failure.
    return {"total_excess_ms": 19 * shared * placements + lost - saved,
            "placements": placements,
            "saved_on_joint_vs_archive_ms": saved,
            "lost_on_archive_only_vs_archive_ms": lost}


def periodic_32_excess_ms(width, prior):
    """One steady-state cycle: archive always fails, boot joins four times."""
    excess = {}
    for name, shared in (("spaced", {0, 8, 16, 24}), ("clustered", {0, 1, 2, 3})):
        delay = 0
        for phase in range(32):
            # Wrap into the previous cycle so the first decision has a full history.
            count = sum((phase - age) % 32 in shared for age in range(1, width + 1))
            archive_first = 5 * (prior + width) >= 24 * (prior + count)
            if phase in shared and archive_first:
                delay += 19
            elif phase not in shared and not archive_first:
                delay += 5
        excess[name] = delay
    return excess


def first_cycle_excess_bounds(width, prior, joint):
    """Extremes over placements in width + 1 phases, starting at the v1 fixture."""
    period = width + 1
    bounds = {0: (0, 0)}
    for phase in range(period):
        # No new observation has aged out yet. The low 23 archive bits of
        # the fixture were set; its boot bits are outside every frozen window.
        archive = prior + phase + min(23, width - phase)
        following = {}
        for count, (low, high) in bounds.items():
            archive_first = 5 * archive >= 24 * (prior + count)
            for boot_fails in (False, True):
                after = count + boot_fails
                if not after <= joint <= after + period - phase - 1:
                    continue
                loss = (19 if archive_first else 0) if boot_fails else (0 if archive_first else 5)
                lower, upper = low + loss, high + loss
                if after in following:
                    lower = min(lower, following[after][0])
                    upper = max(upper, following[after][1])
                following[after] = lower, upper
        bounds = following
    return {"minimum_ms": bounds[joint][0], "maximum_ms": bounds[joint][1]}


def distinguishing_history(width, prior, peer_width, peer_prior):
    """From clear history, give a burst and quiet tail that separate two frozen rules."""
    # Boot always passes in the witness. Even with arbitrary boot failures,
    # an archive-first choice requires at least ceil(19*prior/5) archive failures.
    need = (19 * prior + 4) // 5
    peer_need = (19 * peer_prior + 4) // 5
    reachable = [n for n, w in ((need, width), (peer_need, peer_width)) if n <= w]
    if not reachable:
        return None  # Both always select boot on every possible history.
    burst = min(reachable)
    if need != peer_need or len(reachable) == 1:
        return {"archive_only": burst, "quiet": 0}
    if width == peer_width:
        return None  # The frozen priors have distinct thresholds.
    # Evict the oldest failure from the shorter window only.
    return {"archive_only": burst, "quiet": min(width, peer_width) - burst + 1}


def limits(width, prior):
    # For k archive-only outcomes following a boot-only window, v1 chooses
    # archive when 5*(prior+k) >= 24*(prior+width-k). Ties favor archive.
    archive_lag = (24 * width + 19 * prior + 28) // 29
    # In the reverse direction boot needs a strict inequality.
    boot_lag = max(0, (5 * width - 19 * prior) // 29 + 1)
    # Every observation contains an archive failure. If k also contain boot
    # failures, archive remains first while 5*(prior+width) >= 24*(prior+k).
    shared_limit = (5 * width - 19 * prior) // 24
    # A cycle one observation longer than the window omits only today's
    # phase. At limit + 1 joint failures, archive is first on every joint
    # phase (one fewer in history), and boot first on every archive-only phase.
    period = width + 1
    joint = shared_limit + 1
    single_flip = None
    shortest_wrong_cycle = None
    every_phase_wrong = None
    if 0 < joint < period:
        every_phase_wrong = {"period": period, "joint_failures": joint,
                             "excess_ms": 19 * joint + 5 * (period - joint)}
        # If an earlier phase besides today's is omitted, swapping its outcome
        # with today's keeps the history count fixed and flips the correct choice.
        # Thus a guarantee for every placement needs a window of whole periods
        # minus one phase. Reduce the joint fraction to get the shortest period.
        # Flip one boot outcome, then resume the cycle. Today's prediction
        # becomes correct. During the next width decisions the history has
        # one extra (or one fewer) joint failure. Only phases on the other
        # side of the inclusive threshold change their choice.
        single_flip = {
            "decisions": period,
            "correct_if_boot_failure_added": 1 + joint,
            "correct_if_boot_failure_removed": 1 + period - joint,
        }
        repeats = gcd(period, joint)
        shortest_wrong_cycle = {"period": period // repeats,
                                "joint_failures": joint // repeats,
                                "excess_ms": every_phase_wrong["excess_ms"] // repeats}
    # With no boot failures, archive is first once 5 * archive_count >= 19 * prior.
    # A clear observation evicts an archive failure from a full archive-only window.
    archive_threshold = (19 * prior + 4) // 5
    # In steady state one archive failure recurs every P observations, with
    # boot always healthy. Just before each failure, floor(width/P) earlier
    # failures are visible. Find the first spacing that misses the failure.
    missed_period = width // archive_threshold + 1
    low_count, extra_phases = divmod(width, missed_period)
    # Only the remainder phases have one extra failure in their history.
    archive_phases = extra_phases if low_count + 1 >= archive_threshold else 0
    # A boot-only pulse replaces archive-only failures, then archive alone fails
    # for one recovery window. Below the switch length the two rules tie.
    # Once switched, padding leaves first, so recovery costs the same as
    # recovery from a full boot-only window. Fixed archive loses 24 ms per pulse step.
    exclusive_excess = 24 * boot_lag + 5 * min(width, archive_lag)
    exclusive_first_win = exclusive_excess // 24 + 1
    full_burst = shared_burst_cost(width, prior, width)
    # Keeping archive first costs 19 extra ms per joint failure and zero on
    # recovery. Before a switch the rules tie. Once switched, the adaptive
    # rule's total excess is constant through bursts up to one full window.
    first_win = (full_burst["during"] + full_burst["recovery"]) // 19 + 1
    return {
        "distinguishing_history_from_clear_by_peer": {
            f"cost{w}p{p}": distinguishing_history(width, prior, w, p)
            for w in WIDTHS for p in PRIORS if (w, p) != (width, prior)
        },
        "width": width,
        "prior": prior,
        "shortest_exclusive_boot_reversal_beating_fixed_archive_first": (
            exclusive_first_win if exclusive_first_win <= width else None
        ),
        # Starting boot first, fixed boot loses 5 ms per archive-only failure.
        # Once the archive switch is reachable, onset and recovery together
        # cost exclusive_excess even for pulses longer than the window.
        "shortest_exclusive_archive_reversal_beating_fixed_boot_first": (
            exclusive_excess // 5 + 1 if archive_lag <= width else None
        ),
        "archive_after_boot": archive_lag if archive_lag <= width else None,
        "boot_after_archive": boot_lag,
        "five_archive_failures_in_25_observations": periodic_archive_failures(width, prior),
        "first_period_missing_archive_failure": {
            "period": missed_period,
            "archive_first_phases": archive_phases,
        },
        "quiet_gap_response": {
            "clear_until_boot_first": max(0, width - archive_threshold + 1),
            # Starting from a completely clear window, then recurring archive failures.
            "archive_failures_until_archive_first": archive_threshold if archive_threshold <= width else None,
        },
        # Excess time until the first failure report over the first width
        # incidents after reversal. An incorrect first check adds its full
        # modeled duration. An unreachable switch loses on every incident.
        "first_window_excess_ms": {
            "archive_after_boot": 5 * min(width, archive_lag),
            "boot_after_archive": 24 * boot_lag,
        },
        # Archive fails throughout. After an archive-only window, boot also
        # fails for one window, then recovers for one window. Decisions use
        # the history before the current incident.
        "shared_burst_excess_ms": full_burst,
        "shortest_every_placement_wrong_cycle": shortest_wrong_cycle,
        "first_cycle_excess_from_v1_fixture": (
            first_cycle_excess_bounds(width, prior, joint) if every_phase_wrong else None
        ),
        "single_flip_in_every_phase_wrong_cycle": single_flip,
        "every_phase_wrong_cycle": every_phase_wrong,
        "periodic_32_excess_ms": periodic_32_excess_ms(width, prior),
        "periodic_8_one_joint_all_placements": periodic_placement_totals(width, prior, period=8, shared=1),
        "periodic_32_all_placements": periodic_placement_totals(width, prior),
        "shortest_burst_beating_fixed_archive_first": first_win if first_win <= width else None,
        # None means boot was already first before the burst.
        "shortest_shared_burst_switching_to_boot": shared_limit + 1 if shared_limit >= 0 else None,
        # At the minimum count that switches the rule, placement alone
        # determines how long archive-only recovery takes.
        "recovery_lag_at_first_shared_switch": (
            recovery_lag_bounds(width, prior, shared_limit + 1) if shared_limit >= 0 else None
        ),
        # The oldest shared failure is evicted at observation lag. The other
        # shared failures occupy any shared_limit of the remaining newer slots.
        "recovery_placements_by_lag_at_first_switch": ([
            {"observations": lag, "placements": comb(width - lag, shared_limit)}
            for lag in range(1, width - shared_limit + 1)
        ] if shared_limit >= 0 else None),
        # At the first switching count, evicting even one shared failure
        # restores archive first. Count placements surviving half a window
        # of archive-only observations; these counts are not field odds.
        "half_window_recovery_tail_at_first_switch": ({
            "still_boot_first": comb(width - width // 2, shared_limit + 1),
            "placements": comb(width, shared_limit + 1),
        } if shared_limit >= 0 else None),
        "max_shared_failures_for_archive_first": shared_limit if shared_limit >= 0 else None,
    }


def exclusive_failure_runs(archive_only, boot_only, correct_slots, outcomes_by_slot, last_slot, *, after_joint=False, after_both_passed=False):
    """Measure lag into an exclusive failure from the specified adjacent outcome."""
    if after_joint and after_both_passed:
        raise ValueError("Select a single preceding outcome")
    runs = []
    for check, current, opposite in (("archive", archive_only, boot_only),
                                     ("boot", boot_only, archive_only)):
        predecessor = (False, False) if after_joint else (check == "archive", check == "boot")
        if after_both_passed:
            predecessor = (True, True)
        for start in current:
            if outcomes_by_slot.get(start - 1) != predecessor:
                continue
            end = start + 1
            while end in current:
                end += 1
            # Decisions precede the current outcome. A match at onset has lag zero.
            if end > last_slot:
                end_reason = "checkpoint_end"
            elif end not in outcomes_by_slot:
                end_reason = "missing_slot"
            elif end in opposite:
                end_reason = "opposite_failure"
            else:
                end_reason = "both_passed" if all(outcomes_by_slot[end]) else "both_failed"
            lag = next((slot - start for slot in range(start, end) if slot in correct_slots), None)
            run = {"start_slot": start, "failed_check": check, "observations": end - start,
                   "observations_before_first_match": lag, "end_reason": end_reason}
            if after_joint:
                first_joint = start - 1
                while outcomes_by_slot.get(first_joint - 1) == (False, False):
                    first_joint -= 1
                # Without an adjacent nonjoint receipt the count is a lower bound.
                run["prior_joint_observations"] = start - first_joint
                before_joint = outcomes_by_slot.get(first_joint - 1)
                run["joint_onset_observed"] = before_joint is not None
                # Compare the exclusive outcomes on either side of the burst.
                # The lag clock still starts at the first exclusive outcome.
                if before_joint is None:
                    transition = "unknown"
                elif all(before_joint):
                    transition = "both_passed_before_joint"
                elif before_joint == outcomes_by_slot[start]:
                    transition = "same_failure"
                else:
                    transition = "reversal"
                run["joint_transition"] = transition
            runs.append(run)
    return sorted(runs, key=lambda run: run["start_slot"])


class InvalidAuditRecord(ValueError):
    """Structural error with source coordinates safe to show in the CLI."""


def unique_checkpoint_members(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise InvalidAuditRecord("Duplicate checkpoint member")
    return result


def parse_replay_json(raw, *, source="checkpoint"):
    """Identify a rejected input by its original bytes, never by a local path."""
    def reject_constant(_):
        raise InvalidAuditRecord("Nonfinite JSON number")

    try:
        return json.loads(raw.decode("utf-8"), object_pairs_hook=unique_checkpoint_members,
                          parse_float=Decimal, parse_constant=reject_constant)
    except InvalidAuditRecord as exc:
        # Only the fixed messages from the two hooks are safe to display.
        reason = str(exc)
    except UnicodeDecodeError as exc:
        reason = f"Invalid UTF-8 at byte {exc.start}"
    except json.JSONDecodeError as exc:
        reason = f"Invalid JSON at line {exc.lineno}, column {exc.colno}"
    except (InvalidOperation, ValueError):
        # Decimal exponent overflow or Python's integer digit limit.
        reason = "Unrepresentable JSON number"
    except RecursionError:
        reason = "JSON nesting too deep"
    raise InvalidAuditRecord(f"{reason} in {source} SHA256 {hashlib.sha256(raw).hexdigest()}")


def replay_timing_file(checkpoint_bytes, timing_bytes):
    """Replay one companion file, preserving the original single file API."""
    return replay_timing_files(checkpoint_bytes, (timing_bytes,))


def same_receipt(left, right, path=()):
    """Keep identity fields type strict. Compare measurements without rounding."""
    if type(left) is not type(right):
        # JSON 1 and 1.0 parse as int and Decimal. Both snapshots already
        # passed their own review checks. Match the exact numeric value
        # only at measurement paths, never for a candidate ID or verdict.
        duration = path in (("evidence", "archive", "elapsedMs"), ("evidence", "boot", "elapsedMs"))
        review_number = (len(path) == 5 and path[:3] == ("evidence", "review", "steps")
                         and type(path[3]) is int and path[4] in ("latencyMs", "costUsd"))
        return ((duration or review_number) and type(left) in (int, Decimal)
                and type(right) in (int, Decimal) and left == right)
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(
            same_receipt(left[k], right[k], path + (k,)) for k in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(
            same_receipt(a, b, path + (i,)) for i, (a, b) in enumerate(zip(left, right)))
    return left == right

def timing_windows(checkpoint, earlier):
    """Map each earlier digest to its retained rows and shift into the target.

    The ledger advances one generation per receipt, even across slot gaps.
    Check every shared generation before merging any measured durations.
    This establishes content consistency only, not Git ancestry or trust.
    """
    windows = {}
    known = {}
    for digest, state in earlier:
        if not windows:
            validate_grid_history(checkpoint)
            current = checkpoint["generation"]
            start = current - len(checkpoint["receipts"])
            known.update(enumerate(checkpoint["receipts"], start))
        if digest in windows:
            continue
        if not isinstance(state, dict) or type(state.get("generation")) is not int:
            raise ValueError("Invalid earlier checkpoint")
        generation = state["generation"]
        if not start < generation < current:
            raise ValueError("Expected an overlapping earlier generation")
        # Earlier receipts constrain decisions and elapsed time even when
        # unscored. Require the same explicit zero amount as the target.
        # Duration completeness is checked separately for scored rows.
        rows, *_ = validate_grid_history(state, paired_costs=True)
        first = generation - len(rows)
        for position, row in enumerate(rows, first):
            if not same_receipt(known.setdefault(position, row), row):
                raise ValueError(f"Checkpoint receipt mismatch at generation {position + 1}")
        windows[digest] = (rows, start - first)
    history = [known[i] for i in sorted(known)]
    if len(history) > len(checkpoint["receipts"]):
        # A later decision can depend on outcomes that were unknown in
        # its own snapshot but visible in an earlier overlapping window.
        outcomes = [(r["evidence"]["archive"]["ok"], r["evidence"]["boot"]["ok"])
                    for r in history]
        validate_field_orders(history, outcomes, current - len(history))
    return windows, history


def _split_pairs(receipts, digest, first_sources, witnesses):
    """List complete target pairs with no single input containing both durations."""
    pairs = []
    for i, row in enumerate(receipts):
        evidence = row["evidence"]
        checks = ("archive", "boot")
        if any("elapsedMs" not in evidence[c] for c in checks):
            continue
        files = witnesses.get(row["id"], {})
        if "both" in files or not any((i, c) in first_sources for c in checks):
            continue
        # Prefer embedded values. For identical companion claims use one
        # stable witness per field, independent of the order of file input.
        sources = [files[c] if (i, c) in first_sources else digest for c in checks]
        pairs.append(dict(id=row["id"], archiveSourceSha256=sources[0], bootSourceSha256=sources[1]))
    return pairs


def replay_timing_files(checkpoint_bytes, sources, *, earlier_checkpoints=(), recover_warmup=False,
                        baseline_context_only=False,
                        failure_pairs=False, request_failures=False, request_pairs=False,
                        comparison_scope=None, bounds_only=False, request_deltas=False,
                        request_baseline_deltas=False, request_best_baseline_deltas=False):
    """Join full-check-elapsed-ms-v1 files to one exact checkpoint snapshot.

    Earlier files require their original checkpoint and unchanged overlap.
    Every source receipt must record zero actualMoneyMovedCents, including
    untimed history used only to reconstruct an earlier decision.
    Only receipts retained by the target can contribute timing claims.
    timing_source.splitPairs lists retained pairs assembled only across
    files, including warmup. The hashes identify one source per duration,
    not independent observations or proof of measurement authenticity.
    Use recover_warmup to expand scoring, or baseline_context_only
    to restore longer baseline histories while keeping the target's
    original scored slots. Both modes retain all clock constraints.
    All newly scored receipts must have complete pairs and a recorded order.
    In failure_pairs mode, passing outcomes supply context only.
    joint_after_both_passed separates delay during a joint failure run
    from the following exclusive failures when both checks passed in
    the slot immediately before the burst. This is neither a reversal
    nor a return to a preceding exclusive failure. Require a scored joint
    failure and a scored recovery. Never bridge missing slots. The combined
    delta is part of the existing total and must not be added to it.
    A rejected companion schema, binding or duration identifies the
    original timing argument position and SHA256 of the supplied bytes.
    Missing measurements are attributed to the audit, not to a partial file.
    Timing requests include archiveOk and bootOk and preserve verifiedAt,
    order, bootMs and the recorded delivery identity when present.
    Preserve archiveSha256 and debianVersion for successful probes only.
    Match them against the measurement's audit attempt before filling
    in elapsed times. Guest startup is never a full boot duration.
    request_failures lists missing measurements on scored failures only.
    request_pairs includes passing receipts needed for full replay totals.
    request_deltas lists only missing terms of the fixed duration delay
    differences between every grid setting and the recorded order.
    request_baseline_deltas instead compares every setting with all three
    frozen baselines. Their orders depend only on prior outcomes, so no
    recorded order is needed. Ambiguous baseline history blocks the request.
    request_best_baseline_deltas drops baselines that can never strictly
    beat a retained one under nonnegative fixed durations. covered_unresolved
    lists ambiguous baselines and the resolved peers that cover even their
    best single failure choices and any joint choices justified by pairs.
    Only the minimum cost is preserved. Individual orders can remain unknown.
    In baseline_context_only mode, best_baseline_context_depth reports the
    shortest supplied outcome suffix accepted by this coverage rule and
    its witnesses. All timing and clock evidence stays fixed. This does
    not authorize dropping source files or claiming a measured total.
    Pairwise delay bounds narrow the next request after a partial
    reply. excluded_by_timing maps each discarded baseline to
    a comparator with equal or lower cost. This preserves the minimum
    cost but may omit ties. Use bounds_only for best_baseline_delta_bounds.
    best_baseline_deltas shows the maximum over retained comparisons.
    For each, add constant_ms to the sum of coefficient times field
    duration in ms. fixed_delta_ms is an exact rational string once
    resolved, otherwise null. Positive means slower than the minimum.
    lower_bound gives a rational floor on the maximum difference using
    the strongest subset mean under shared deadlines. An exclusive zero
    proves a strict loss. A negative floor cannot establish a win. A null
    bound means every subset lacks a deadline for some potential saving.
    required_to_match_or_beat lists necessary lower bounds on individual
    missing durations. A value below minimum_ms (or equal if exclusive)
    proves a loss against the named baseline. maximum_to_match_or_beat
    gives the corresponding upper limits for added work. Exceeding
    maximum_ms (or reaching an exclusive limit) proves a loss. Meeting
    every condition does not prove a win. Empty lists give no limits.
    Filling a request need not determine totals or percentage savings.
    comparison_scope narrows a failure request to the smallest set of
    missing durations that would cover another order disagreement.
    All request modes join partial inputs and return no scores.
    When retained failures are excluded from grid comparison, warmup_failures
    gives the inclusive generation range of earlier checkpoints that can
    restore each failure via recover_warmup. Overlap must still match.
    For request_pairs, warmup_pair_recovery gives the range for restoring
    the entire retained grid window, including passes, and counts evidence
    still missing there. Context alone cannot provide measurements or orders.
    A longer baseline window can require additional context.
    In bounds mode reversal_recovery_horizon compares all recent failures
    of each check with a control where that check always passed. Only
    settings whose opposite reversal lag changes are listed. The first
    affected and permanently unaffected offsets count extra paired passes.
    No forecast supplies timing observations or changes the scored history.
    In bounds mode, strict_saving_vs_recorded_if_positive lists alternative
    missing timings. Any one valid positive reading would prove that every
    grid setting strictly reduces total delay to first failure compared with
    the recorded order, holding durations fixed. This conservative test
    omits the field if already settled or no shared witness is found.
    It establishes neither a percentage nor a gain against a baseline.
    strict_saving_after_any_run_omission tests whether this direction
    survives dropping any one consecutive failure run from scores only.
    For settings with only avoided passing checks, it counts the smallest
    sets of up to two missing readings that would suffice if positive,
    and gives the earliest such set. Zero additional readings means the
    existing evidence already suffices. Absence makes no claim. Adjacent
    failures share one run, without assuming a common cause.
    In bounds mode, baseline_tie_conditions.excess_delay_bounds gives
    each possible rival's upper bound on total extra delay relative to
    the guaranteed fastest traces. maximum_ms is an exact rational string.
    An exclusive bound cannot be reached. A null entry means at least one
    term lacks a completion deadline. These bounds are not measurements.
    baseline_tie_conditions.possible_fastest_sets lists complete groups
    of winners consistent with the shared zero or positive timing terms.
    Every group includes the guaranteed winners. These alternatives carry
    no probabilities and supply no measurements.
    In bounds mode, baseline_tie_conditions.next_timing_request asks for
    one missing measurement from existing records. A positive value rules
    out the most remaining rivals, with earliest slot breaking ties.
    Supply prior replies together to advance after a zero. Resolving ties
    does not establish complete pairs or an observed percentage gain.
    bounds_only uses partial evidence for fixed duration bounds, never
    for paired totals, even when all measurements become available.
    Its delay_direction compares each setting with recorded order before
    rounding. A zero bound can exclude equality if the completion
    interval ends exactly there. versus_cold64, versus_raw64 and
    versus_legacy4 use the same history. Each returns None if missing
    history could change its failure order. Only strict opposite directions count as a v1 reversal.
    For unresolved cold64 or raw64 orders, shared_history_delta bounds
    group minus baseline over one common missing prefix. Each metric
    reports [lower, upper]. Fixed durations require both measurements on
    every potentially reordered failure and round outward to microseconds.
    For incomplete pairs, delta_only.missing names the elapsed fields
    needed for the difference alone. When all such terms are measured,
    delta_only.bounds_us reports the same outward rounded range over
    possible histories. Absolute costs still require complete pairs.
    shared_history_best bounds candidate minus fastest baseline across
    common missing histories. trace_count counts distinct combinations
    of failure orders, without probability weights. delta_only_us needs
    all noncancelling durations for baselines that can still improve
    the minimum in each history. If unresolved, missing lists their
    outstanding fields across histories. partial_bounds_ms then
    reports conservative outer bounds as rational strings. A null
    endpoint has no common bound. An exclusive endpoint excludes
    equality in every feasible history. Above 64 combinations
    the joint report is null and individual bounds remain available.
    These bounds never replace a missing order or establish eligibility.
    single_timing_tie gives the exact tie in ms as a rational string
    when just one missing duration affects the difference. Check
    fits_timing_bounds before interpreting the faster side of the tie.
    With one missing added and one missing avoided duration,
    opposing_timing_tie gives the exact added minus avoided threshold
    and the smallest pair satisfying the equation and startup floors.
    upper_at_tie_ms gives the simultaneous upper endpoints under the
    shared clock (None for no feasible tie). Both durations rise by
    the same amount. An exclusive endpoint cannot be attained.
    A smaller difference favors the candidate. These are conditional
    thresholds, never measured elapsed times.
    Each resolved baseline comparison includes joint_failure_runs.
    A hidden_loss is a strict delay increase on a contiguous run of
    double failures despite a strict overall saving against that same
    baseline. An unresolved comparison reports None. Runs describe
    outcomes, not independent incidents or proven shared causes.
    In bounds mode each grid trace lists matching_failure_orders for
    baselines whose entire order is known and agrees on all failures.
    An empty changed_pass_slots means identical orders throughout.
    Otherwise preserved_startup_25pct bounds the peak saving required on
    changed passes alone, assuming logged durations apply to the baseline.
    This sensitivity calculation does not change fixed duration scores.
    In complete paired replay, minimum_target_omissions_vs_best reports
    the fewest consecutive failure runs whose removal from scoring loses
    the 25% saving against the fastest frozen baseline. The fastest rule
    can change after removal. History and all passing cases stay fixed.
    Elapsed and v1 each use their own ranking and exact target test.
    Missing baseline orders leave this comparison null. A zero denominator
    leaves the corresponding percentage verdict null. Failure pairs alone
    cannot establish a percentage. This is a sensitivity test only.
    In target_25pct_vs_best_baseline, witnesses lists individual rules
    excluding the target. If none does, joint_witness can still exclude
    it using a subset mean under shared deadlines. Its gap_ms bounds
    candidate time minus 75% of the fastest baseline from below.
    With missing baseline history, shared_history counts distinct
    order combinations that exclude the target and reports the lowest
    gap bound across all combinations. Counts are not probabilities.
    With partial exclusions, required_prefix gives necessary bounds
    on failures among the newest missing receipts before the visible
    history. Margin is five times archive failures minus 24 times boot
    failures. Suffixes overlap. passes_to_exclude, when present, is the
    shortest run of passes immediately before the retained window that
    eliminates every surviving baseline order trace. Count receipts,
    not UTC slots. This is conditional, not evidence of actual passes.
    required_durations lists minimum
    elapsed times needed in every remaining history, in rational
    milliseconds. An exclusive minimum requires strictly more time.
    Meeting the bounds cannot prove a gain.
    An exclusive zero rules out equality. Missing evidence never proves
    the target was met.
    bounded_best_baselines lists all proven winners per metric or None
    when the winning set is uncertain. With missing order history, a
    winner must beat alternatives even at its worst placement against
    their best. After 64 predecessors, cold64 and raw64 necessarily
    agree even if their common order is unknown. This cancels only
    in their mutual comparison, including when a run is omitted.
    An ambiguous joint failure needs both durations for
    the fixed ranking. v1 uses its own costs. baseline_run_omissions repeats
    the comparison excluding one contiguous run of failed audits from
    scores at a time, retaining history and timing constraints. Neither
    supplies elapsed totals.
    baseline_context_recovery lists ambiguous decisions and the inclusive
    range of earlier checkpoints covering their full history. Each must
    match the target overlap and be supplied as context. None means
    full coverage is impossible. Shorter histories can still prove order
    by margin. Resolving order alone need not settle the timing ranking.
    In baseline_context_only mode, baseline_context_depth gives the fewest
    immediately preceding receipts needed to fix all scored failure orders
    per baseline. None means the supplied context is insufficient. Zero
    means the target alone suffices. critical_failed_slots become ambiguous
    when the oldest necessary receipt is hidden. This calculation concerns
    ordering only and never drops clock constraints or timing evidence.
    Rows identify a receipt by id. archiveElapsedMs and bootElapsedMs are
    full diagnostic durations. Only missing elapsedMs fields are filled in
    the freshly parsed checkpoint. The digests identify inputs, not signers.
    """
    if request_best_baseline_deltas:
        if request_baseline_deltas:
            raise ValueError("Choose one timing request scope")
        request_baseline_deltas = True
    if request_deltas or request_baseline_deltas:
        if request_failures or comparison_scope is not None or (request_deltas and request_baseline_deltas):
            raise ValueError("Choose one timing request scope")
        request_failures = True
    if comparison_scope is not None:
        if comparison_scope not in ("within_grid", "versus_recorded"):
            raise ValueError("Unknown comparison scope")
        request_failures = True
    if request_pairs and request_failures:
        raise ValueError("Choose one timing request scope")
    requesting = request_pairs or request_failures
    if bounds_only and (requesting or failure_pairs):
        raise ValueError("Compute bounds separately from requests and scoring")
    if requesting and failure_pairs:
        raise ValueError("Request missing timings separately from scoring")
    digest = hashlib.sha256(checkpoint_bytes).hexdigest()
    checkpoint = parse_replay_json(checkpoint_bytes)
    receipts = checkpoint.get("receipts") if isinstance(checkpoint, dict) else None
    if not isinstance(receipts, list) or not 1 <= len(receipts) <= 64:
        raise ValueError("Invalid checkpoint receipt count")

    def snapshots():
        for index, raw in enumerate(earlier_checkpoints, 1):
            state = parse_replay_json(raw, source=f"earlier checkpoint {index}")
            yield hashlib.sha256(raw).hexdigest(), state

    windows, history = timing_windows(checkpoint, snapshots())
    if recover_warmup and baseline_context_only:
        raise ValueError("Warmup recovery and baseline context only are mutually exclusive")
    use_context = recover_warmup or baseline_context_only
    prefix = history[:-len(receipts)] if use_context else []
    if baseline_context_only and not prefix:
        raise ValueError("Baseline context requires earlier outcomes outside the target window")
    if recover_warmup and not prefix:
        raise ValueError("Warmup recovery requires earlier outcomes outside the target window")
    # A source extending the known history can supply context without
    # timing claims. Otherwise keep the original unused source check.
    unused = {key for key, (_, shift) in windows.items() if not use_context or not shift}
    hashes = set()
    # Remember only the first file that supplied each missing measurement.
    # A later agreement must not overwrite its provenance.
    first_sources = {}
    witnesses = {}
    for index, raw in enumerate(sources, 1):
        file_hash = hashlib.sha256(raw).hexdigest()
        if file_hash not in hashes:
            timing = parse_replay_json(raw, source=f"timing file {index}")
            origin = timing.get("checkpointSha256") if isinstance(timing, dict) else None
            if isinstance(origin, str) and origin in windows:
                rows, shift = windows[origin]
                merge_timing_rows(rows, origin, timing, target=receipts, shift=shift,
                                  first_sources=first_sources, target_hash=digest, file_hash=file_hash,
                                  file_index=index)
                if timing["rows"]:
                    unused.discard(origin)
            else:
                merge_timing_rows(receipts, digest, timing, first_sources=first_sources,
                                  target_hash=digest, file_hash=file_hash, file_index=index)
            # All claims now match their snapshot and target. A later
            # complete file can remove the need to join two partial ones.
            for row in timing["rows"]:
                files = witnesses.setdefault(row["id"], {})
                if "archiveElapsedMs" in row and "bootElapsedMs" in row:
                    files["both"] = True
                for check in ("archive", "boot"):
                    if check + "ElapsedMs" in row:
                        files[check] = min(file_hash, files.get(check, file_hash))
            hashes.add(file_hash)
    if not (hashes or use_context or requesting or bounds_only):
        raise ValueError("Missing timing file")

    if unused:
        raise ValueError("Unused earlier checkpoint")

    # Even without warmup recovery, evicted work can delay the first
    # scored audit. Carry its clock without extending policy history.
    clock_prefix = [] if prefix else history[:-len(receipts)]

    # Every file mode requires explicit zero spend, including unscored bounds.
    full = not (failure_pairs or request_failures or bounds_only)
    # Clock validation can prepend earlier rows. Bind the original file
    # coordinates by receipt ID so warmup cannot shift the attribution.
    timing_sources = {
        (receipts[i]["id"], check): f"{source}, target index {i} in checkpoint {digest}"
        for (i, check), source in first_sources.items()
    }
    report = _replay_grid_orders(checkpoint, paired_costs=full, require_amount=True,
                                 timing_sources=timing_sources,
                                 prefix=prefix, clock_prefix=clock_prefix, failure_pairs=failure_pairs,
                                 baseline_context_only=baseline_context_only,
                                 request_digest=digest if requesting else None,
                                 comparison_scope=comparison_scope, request_deltas=request_deltas,
                                 request_best_baseline_deltas=request_best_baseline_deltas,
                                 request_baseline_deltas=request_baseline_deltas, include_direction=bounds_only)
    if bounds_only and "baseline_tie_conditions" in report:
        ties = report["baseline_tie_conditions"]
        ties["next_timing_request"] = _next_tie_request(ties, receipts, digest)
    source = {"checkpointSha256": digest}
    if first_sources:
        pairs = _split_pairs(receipts, digest, first_sources, witnesses)
        if pairs:
            source["splitPairs"] = pairs
    if prefix:
        source["contextReceipts"] = len(prefix)
        if baseline_context_only:
            source["baselineContextOnly"] = True
        if failure_pairs or request_failures:
            warmup_ids = {row["id"] for row in receipts[:max(WIDTHS)]}
            source["recoveredCases"] = sum(f"audit-{slot}" in warmup_ids for slot in report["failed_slots"])
        else:
            source["recoveredCases"] = max(WIDTHS) - report["warmup_receipts"]
    if len(hashes) == 1:
        source["timingsSha256"] = next(iter(hashes))
    elif hashes:
        source["timingFileSha256s"] = sorted(hashes)
    if windows:
        source["earlierCheckpointSha256s"] = sorted(windows)
    report["timing_source"] = source
    return report


def _timing_request_row(receipt, index, digest, fields):
    """Bind the requested measurements to the target, never a context index."""
    row = dict(id=receipt["id"], receiptIndex=index, checkpointSha256=digest, fields=fields)
    for field, source, key in timing_bindings(receipt):
        if key in source:
            row[field] = source[key]
    return row


def _next_tie_request(ties, receipts, digest):
    """Prefer a positive observation that excludes the most possible ties."""
    counts = {}
    for terms in ties["also_fastest_if_all_zero"].values():
        for term in terms:
            key = (term["slot"], term["check"])
            counts[key] = counts.get(key, 0) + 1
    slot, check = min(counts, key=lambda key: (-counts[key], key))
    for index, receipt in enumerate(receipts):
        if receipt["id"] == f"audit-{slot}":
            row = _timing_request_row(receipt, index, digest, [check + "ElapsedMs"])
            return dict(model="full-check-elapsed-ms-v1", checkpointSha256=digest, rows=[row])
    raise ValueError("Baseline tie outside target window")


def timing_bindings(receipt):
    """Use the same optional attempt identifiers on requests and replies."""
    evidence = receipt["evidence"]
    # A partial timing reply still describes one entire audit. A failed
    # probe or a legacy outcome without artifact evidence cannot back a
    # supplied identity, even when the duration is for the other probe.
    archive, boot = evidence["archive"], evidence["boot"]
    return (("verifiedAt", receipt, "verifiedAt"), ("order", evidence, "order"),
            ("archiveSha256", archive if archive.get("ok") is True else {}, "sha256"),
            ("debianVersion", boot if boot.get("ok") is True else {}, "debianVersion"),
            ("delivery", evidence, "delivery"), ("bootMs", evidence["boot"], "bootMs"),
            ("archiveOk", evidence["archive"], "ok"), ("bootOk", evidence["boot"], "ok"))


class TimingConflict(ValueError):
    """Measured work contradicts another claim or the recorded audit clock."""


def valid_elapsed_ms(value):
    """Apply the same range and underflow checks before merging or scoring."""
    return (type(value) in (int, float, Decimal) and 0 <= value <= 86_400_000
            and (value == 0 or float(value) != 0))


def merge_timing_rows(receipts, digest, timing, *, target=None, shift=0,
                      first_sources=None, target_hash=None, file_hash=None, file_index=None):
    """IDs must be unique within a file. Across files, shared values must agree."""
    def invalid(reason):
        # Use the argument position before deduplication and the digest
        # computed from original bytes. Never echo a claimed hash or ID.
        if file_index is not None:
            return InvalidAuditRecord(f"{reason} in timing file {file_index} SHA256 {file_hash}")
        return InvalidAuditRecord(reason)

    if not isinstance(timing, dict) or timing.get("model") != "full-check-elapsed-ms-v1":
        raise invalid("Unsupported timing model")
    if timing.get("checkpointSha256") != digest:
        raise invalid("Checkpoint digest mismatch")
    rows = timing.get("rows")
    if not isinstance(rows, list) or len(rows) > len(receipts):
        raise invalid("Invalid checkpoint or timing row count")

    by_id = {}
    for index, receipt in enumerate(receipts):
        receipt_id = receipt.get("id") if isinstance(receipt, dict) else None
        if not isinstance(receipt_id, str) or receipt_id in by_id:
            raise InvalidAuditRecord(f"Invalid or duplicate receipt ID in checkpoint SHA256 {digest}")
        by_id[receipt_id] = index

    fields = {"archiveElapsedMs": "archive", "bootElapsedMs": "boot"}
    for row_number, row in enumerate(rows):
        receipt_id = row.get("id") if isinstance(row, dict) else None
        if not isinstance(receipt_id, str) or receipt_id not in by_id:
            raise invalid(f"Unknown or duplicate receipt in timing row {row_number}")
        index = by_id.pop(receipt_id)
        position = row.get("receiptIndex", index)
        if (type(position) is not int or position != index
                or row.get("checkpointSha256", digest) != digest):
            raise invalid(f"Source mismatch in timing row {row_number}")
        supplied = fields.keys() & row.keys()
        requested = row.get("fields", list(fields))
        if (not supplied or not isinstance(requested, list)
                or not all(isinstance(key, str) and key in fields for key in requested)
                or len(set(requested)) != len(requested) or not supplied.issubset(requested)):
            raise invalid(f"Invalid diagnostic fields in timing row {row_number}")

        if index < shift:
            raise invalid(f"Timing row {row_number} refers to an evicted receipt")
        destination = receipts if target is None else target
        receipt = destination[index - shift]
        evidence = receipt.get("evidence")
        if not isinstance(evidence, dict) or not all(
                isinstance(evidence.get(check), dict) for check in fields.values()):
            raise InvalidAuditRecord(f"Missing diagnostic in timing row {row_number} "
                                     f"for checkpoint SHA256 {target_hash or digest}")

        # Legacy rows omit these bindings. If supplied, match the recorded
        # attempt before attaching even a partial or redundant measurement.
        # Python also equates true with 1 inside dictionaries. Compare
        # delivery recursively so candidate IDs cannot be booleans.
        for field, recorded, key in timing_bindings(receipt):
            if field not in row:
                continue
            if (key not in recorded or row[field] != recorded[key]
                    or (field == "delivery" and not same_receipt(row[field], recorded[key]))
                    or (key == "ok" and type(row[field]) is not bool)
                    or (field == "bootMs" and type(row[field]) not in (int, Decimal))):
                raise invalid(f"Source mismatch in timing row {row_number}")
        # Report simultaneous conflicts in a stable diagnostic order.
        for key, check in fields.items():
            if key not in supplied:
                continue
            result = evidence[check]
            value = row[key]
            if type(value) not in (int, Decimal) or not valid_elapsed_ms(value):
                raise invalid(f"Invalid {check} duration in timing row {row_number}")
            # The same receipt can move between indices in overlapping files.
            coordinate = (index - shift, check)
            if "elapsedMs" not in result:
                result["elapsedMs"] = value
                if first_sources is not None:
                    first_sources[coordinate] = (f"timing row {row_number} of {file_hash}, "
                                                 f"source index {index} in checkpoint {digest}")
            elif result["elapsedMs"] != value:
                message = f"Conflicting {check} duration in timing row {row_number}"
                if first_sources is not None:
                    prior = first_sources.get(coordinate, "embedded checkpoint duration")
                    message += (f" of {file_hash} at target index {index - shift} in checkpoint "
                                f"{target_hash}. First source was {prior}")
                raise TimingConflict(message)


def guest_startup_lower_ms(boot):
    """Bound only the nested startup interval timed by the workbench."""
    if "bootMs" not in boot:
        return None
    rounded = boot["bootMs"]
    if type(rounded) is not int or not 0 <= rounded <= 86_400_000:
        raise ValueError("Expected a rounded guest startup duration within one day")
    # headless.mjs rounds to the nearest millisecond. A full boot must
    # include this interval, but also includes setup and version checking.
    lower = max(0, rounded - 0.5)
    if "elapsedMs" in boot:
        elapsed = boot["elapsedMs"]
        if type(elapsed) not in (int, float, Decimal) or not lower <= elapsed <= 86_400_000:
            raise TimingConflict("Full boot duration conflicts with guest startup")
    return lower


def validated_durations(rows, slots, *, require_pairs_from=None, timeline=None,
                        boot_sources=None, timing_sources=None):
    """Validate sequential work against the recorded UTC completion intervals.

    Scoring stops at the first failure, but the operator always runs both
    checks. A completion recorded as t ms is in [t, t + 1). Carry the earliest
    possible finish forward, including through rows without timestamps.
    Partial replay and unscored warmup may lack full durations. Reserve
    known work but never return a startup floor as a measured duration.
    An optional timeline records idle time since the previous minimum
    finish and the remaining slack before this receipt's deadline.
    """
    if boot_sources:
        timing_sources = {(key, "boot"): value for key, value in boot_sources.items()} | (timing_sources or {})
    # Trace only external claims that still contribute to the earliest
    # finish. A slot boundary or recorded finish can absorb earlier work.
    contributors = []
    # Each boundary caps how much earlier the preceding work could
    # finish. Keep the prefix length so only earlier claims are capped.
    limits = []

    def constrain_prefix(boundary):
        if not contributors:
            return
        if earliest <= boundary:
            contributors.clear()
            limits.clear()
        else:
            limits.append((len(contributors), earliest - boundary))

    earliest = previous_finish = 0
    durations = {}
    for index, (slot, row) in enumerate(zip(slots, rows, strict=True)):
        evidence = row["evidence"]
        constrain_prefix(slot * 21_600_000)
        earliest = max(earliest, slot * 21_600_000)
        idle = earliest - previous_finish
        review = evidence.get("review")
        if isinstance(review, dict) and review.get("version") == 1:
            steps = review.get("steps")
            if not isinstance(steps, list) or not steps:
                raise ValueError(f"Missing review timings at audit-{slot}")
            for step in steps:
                latency = step.get("latencyMs") if isinstance(step, dict) else None
                if (type(latency) not in (int, float, Decimal)
                        or not 0 <= latency < float("inf")
                        or (isinstance(latency, Decimal) and latency and
                            not 0 < float(latency) < float("inf"))):
                    raise ValueError(f"Invalid review latency at audit-{slot}")
                earliest += Fraction(latency) if latency else 0

        try:
            startup = guest_startup_lower_ms(evidence["boot"])
        except TimingConflict as exc:
            source = timing_sources.get((row["id"], "boot")) if timing_sources else None
            detail = f", {source}" if source else ""
            raise TimingConflict(f"{exc} at audit-{slot}{detail}") from None
        for check in ("archive", "boot"):
            if (require_pairs_from is None or index < require_pairs_from) and "elapsedMs" not in evidence[check]:
                if check == "boot" and startup:
                    earliest += Fraction(startup)
                continue
            elapsed = evidence[check].get("elapsedMs")
            if not valid_elapsed_ms(elapsed):
                raise InvalidAuditRecord(f"Missing or invalid {check} elapsedMs at audit-{slot}")
            durations[slot, check] = Fraction(elapsed) if elapsed else Fraction(0)
            earliest += durations[slot, check]
            # A boot exactly at its startup floor adds no work beyond
            # what the checkpoint already requires without that claim.
            floor = (startup or 0) if check == "boot" else 0
            if timing_sources and durations[slot, check] > floor:
                source = timing_sources.get((row["id"], check))
                if source:
                    contributors.append((f"{check} at audit-{slot}", source,
                                         durations[slot, check] - Fraction(floor)))

        # Save the finish before waiting for the recorded timestamp.
        # Extra work can occupy that wait before it delays the next audit.
        previous_finish = earliest
        slack = None
        if "verifiedAt" in row:
            stamp = row["verifiedAt"]
            if not isinstance(stamp, str) or not re.fullmatch(
                    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", stamp):
                raise ValueError(f"Invalid completion timestamp at audit-{slot}")
            since_epoch = datetime.fromisoformat(stamp) - datetime(1970, 1, 1, tzinfo=UTC)
            completed = since_epoch // timedelta(milliseconds=1)
            if earliest >= completed + 1:
                message = f"Sequential work exceeds completion interval at audit-{slot}"
                if contributors:
                    message += ". Contributing measurements include " + " | ".join(
                        f"{label}, {source}" for label, source, _ in contributors)
                    # A single external duration could explain this conflict
                    # only if reducing it to its floor would move the finish
                    # strictly before the deadline, even after later waits.
                    excess = earliest - (completed + 1)
                    blocked = max((n for n, room in limits if room <= excess), default=0)
                    singles = [label for label, _, room in contributors[blocked:] if room > excess]
                    message += ". Single measurements that could explain this deadline: "
                    message += ", ".join(singles) or "none"
                raise TimingConflict(message)
            constrain_prefix(completed)
            slack = completed + 1 - earliest
            earliest = max(earliest, completed)
        if timeline is not None:
            timeline.append((slot, idle, slack))
    return durations


def peak_saving_lower_us(required, caps, *, uncapped=0):
    """Smallest P with sum(min(cap, P)) + uncapped * P >= required.

    For each k, the k shortest terms contribute at most their sum and
    each remaining term at most P. The tightest inequality is attained
    when k counts the caps below P. Round down only after solving.
    """
    remaining = Fraction(required)
    count = len(caps) + uncapped
    peak = Fraction(0)
    for cap in sorted(caps):
        peak = max(peak, remaining / count)
        remaining -= Fraction(cap)
        count -= 1
    if count:
        peak = max(peak, remaining / count)
    elif remaining > 0:
        return None
    return int(peak * 1000)


def preserved_startup_target(changed_passes, gap, durations, startup_bounds, timeline=(),
                             *, avoided_floors=None):
    """Necessary peak saving if reordering keeps each guest startup floor.

    Hold failure costs and unchanged orders fixed. This is a sensitivity
    bound, not a score. False means only that this bound cannot rule it out.
    """
    if not changed_passes or gap is None or gap <= 0:
        return None
    caps = []
    uncapped = 0
    excess_total = Fraction(0)
    missing_room = {}
    for slot in changed_passes:
        startup = Fraction(startup_bounds.get(slot) or 0)
        excess = durations.get((slot, "archive"), 0) + durations.get((slot, "boot"), startup) - startup
        excess_total += excess
        # For measured total D the saving cannot exceed D - startup.
        # For a partial total with floor F, saving s needs at least
        # max(0, s - (F - startup)) extra logged time. That increases
        # the target gap by a quarter of the extra time. At peak P the
        # most this pass closes of 4*gap is 3P + min(P, F - startup).
        if (slot, "archive") in durations and (slot, "boot") in durations:
            caps.extend([excess] * 4)
        else:
            caps.append(excess)
            uncapped += 3
            missing_room[slot] = sum(86_400_000 - floor_ms
                                     for check, floor_ms in (("archive", 0), ("boot", startup))
                                     if (slot, check) not in durations)
    # Missing work X can increase total savings by at most X, but also
    # raises the target by X/4. The gap already credits the maximum
    # avoided work on failures. Both kinds of work close 3/4 ms per ms,
    # so only the increase in their combined capacity can help further.
    if missing_room:
        credited = extra_duration_bound(avoided_floors or {}, timeline)
        for slot, lower in (avoided_floors or {}).items():
            missing_room[slot] = 86_400_000 - lower
        room = shared_duration_bound(missing_room, timeline)
        if room is not None and 4 * excess_total + 3 * (room - credited) < 4 * gap:
            return {"ruled_out": True, "peak_saving_lower_us": None}
    peak = peak_saving_lower_us(4 * gap, caps, uncapped=uncapped)
    return {"ruled_out": peak is None, "peak_saving_lower_us": peak}


def extra_duration_bound(missing, timeline):
    """Bound additional delay above the floors of one sign of the delta."""
    return _extra_duration_endpoint(missing, timeline)[0]


def _extra_duration_endpoint(missing, timeline):
    return _shared_duration_endpoint({s: 86_400_000 - lower for s, lower in missing.items()}, timeline)


def shared_duration_bound(capacities, timeline):
    """Upper bound on extra work across slots, with one capacity per slot."""
    return _shared_duration_endpoint(capacities, timeline)[0]


def _shared_duration_endpoint(capacities, timeline):
    """Return the upper bound and whether a strict deadline excludes it.

    Idle time before a slot can absorb prior extra work. Only the remainder
    competes with later work for the next completion deadline. A missing
    check beyond the last timestamp has no evidence-based upper endpoint.
    """
    if not capacities:
        return 0, False
    exclusive = False
    absorbed = pending = 0
    last_missing = max(capacities)
    last_deadline = -1
    for slot, idle, slack in timeline:
        used = min(pending, idle)
        absorbed += used
        pending -= used
        pending += capacities.get(slot, 0)
        if slack is not None:
            # A finish stamped t must precede t + 1 ms. Even equality
            # with the available slack excludes the endpoint. Idle time
            # only transfers work from pending to absorbed, preserving
            # a strict total. A later binding deadline is itself strict.
            if pending >= slack:
                pending = slack
                exclusive = True
            last_deadline = slot
    if last_deadline < last_missing:
        return None, False
    return absorbed + pending, exclusive


def recorded_delay_floor(slots, recorded_archive, outcomes, durations, startup_bounds):
    """Minimum logged reporting time and exact v1 total over scored rows."""
    elapsed = Fraction(0)
    modeled = 0
    for slot in slots:
        order = ("archive", "boot") if slot in recorded_archive else ("boot", "archive")
        archive_ok, boot_ok = outcomes[slot]
        for check in order:
            lower = startup_bounds.get(slot) if check == "boot" else 0
            elapsed += durations.get((slot, check), Fraction(lower or 0))
            modeled += V1_MS[check]
            if not (archive_ok if check == "archive" else boot_ok):
                break
    return elapsed, modeled


def failure_delta_bounds(reordered, candidate_archive, outcomes, durations, startup_bounds, timeline=()):
    """Return only the reporting delay comparison for existing callers."""
    bounds, _ = fixed_duration_bounds(reordered, candidate_archive, outcomes, durations,
                                      startup_bounds, timeline, recorded=None)
    return bounds


def fixed_duration_bounds(reordered, candidate_archive, outcomes, durations, startup_bounds,
                          timeline, recorded):
    return _duration_bounds_and_gap(reordered, candidate_archive, outcomes, durations, startup_bounds,
                                    timeline, recorded)[:2]


def delay_direction(modeled, delta, savings, penalty, *, savings_exclusive=False, penalty_exclusive=False):
    """Compare the candidate with recorded order using exact endpoints.

    Missing endpoints are open to either sign unless the other endpoint
    already proves a strict difference. A zero endpoint permits a tie
    only if the corresponding amount of extra work can be reached.
    """
    v1 = "faster" if modeled < 0 else "slower" if modeled > 0 else "tie"
    if savings is not None and (delta > savings or (savings_exclusive and delta == savings)):
        fixed = "slower"
    elif penalty is not None and (delta < -penalty or (penalty_exclusive and delta == -penalty)):
        fixed = "faster"
    elif savings == penalty == delta == 0:
        fixed = "tie"
    else:
        fixed = "unresolved"
    reversal = None if fixed == "unresolved" else {v1, fixed} == {"faster", "slower"}
    return {"v1": v1, "fixed_duration": fixed, "reverses_v1": reversal}


def _delay_terms(reordered, candidate_archive, outcomes):
    """Yield the noncancelling terms of candidate minus comparator delay."""
    for slot in reordered:
        archive_ok, boot_ok = outcomes[slot]
        sign = 1 if slot in candidate_archive else -1
        for check, coefficient in (("archive", 0 if boot_ok else sign),
                                   ("boot", 0 if archive_ok else -sign)):
            if coefficient:
                yield slot, check, coefficient


def _tie_room(extra, missing, values, timeline):
    """Maximum common increase from a minimum tie, or None if infeasible."""
    room = 86_400_000 - max(values.values())
    exclusive = False
    # For a pair, let x be the common increase. Pending work is the
    # maximum of lines k*x + b, with k in {0, 1, 2}. A single unknown
    # has a fixed solution, so only the constant line is needed.
    pending = {0: Fraction(0)}
    for slot, idle, slack in timeline:
        # Idle can absorb only earlier work. Restarting at zero adds
        # another line, keeping the larger intercept for equal slopes.
        pending = {k: b - idle for k, b in pending.items()}
        pending[0] = max(Fraction(0), pending.get(0, 0))
        if slot in extra:
            count = sum(s == slot for s, _, _ in missing.values()) if len(missing) == 2 else 0
            pending = {k + count: b + extra[slot] for k, b in pending.items()}
        if slack is None:
            continue
        for k, b in pending.items():
            if b >= slack:
                return None
            if k and (limit := (slack - b) / k) <= room:
                room, exclusive = limit, True
    return room, exclusive


def timing_ties(reordered, candidate_archive, outcomes, durations, startup_bounds, timeline):
    """Solve the fixed duration delay equation without imputing missing work."""
    known = Fraction(0)
    missing = {}
    result = {"single_timing_tie": None}
    for slot, check, sign in _delay_terms(reordered, candidate_archive, outcomes):
        if (slot, check) in durations:
            known += sign * durations[slot, check]
        elif sign in missing:
            return result  # More than one unknown on the same side.
        else:
            lower = (startup_bounds.get(slot) or 0) if check == "boot" else 0
            missing[sign] = (slot, check, Fraction(lower))
    if not missing:
        return result

    # known + added - avoided = 0. With both signs missing, all ties
    # raise both durations equally from the smallest pair meeting their
    # floors. If that pair misses a deadline, every larger pair does too.
    if len(missing) == 2:
        added = max(missing[1][2], missing[-1][2] - known)
        values = {1: added, -1: added + known}
    else:
        sign, = missing
        values = {sign: -sign * known}

    extra = {}
    fields = {}
    fits = True
    for sign, (slot, check, lower) in missing.items():
        value = values[sign]
        fields[sign] = {"id": f"audit-{slot}", "field": check + "ElapsedMs"}
        fits = fits and lower <= value <= 86_400_000
        extra[slot] = extra.get(slot, 0) + value - lower

    endpoint = _tie_room(extra, missing, values, timeline) if fits else None
    fits = endpoint is not None

    if len(missing) == 1:
        sign, = missing
        result["single_timing_tie"] = {
            **fields[sign], "tie_ms": str(values[sign]),
            "candidate_faster_when": "below" if sign > 0 else "above",
            "fits_timing_bounds": fits}
    else:
        upper = None
        if endpoint is not None:
            room, exclusive = endpoint
            upper = {"added": str(values[1] + room), "avoided": str(values[-1] + room),
                     "exclusive": exclusive}
        result["opposing_timing_tie"] = {
            "upper_at_tie_ms": upper,
            "added": {**fields[1], "minimum_at_tie_ms": str(values[1])},
            "avoided": {**fields[-1], "minimum_at_tie_ms": str(values[-1])},
            "added_minus_avoided_ms": str(-known), "candidate_faster_when": "below",
            "fits_timing_bounds": fits}
    return result


def single_timing_tie(reordered, candidate_archive, outcomes, durations, startup_bounds, timeline):
    """Preserve the one duration API for callers outside the replay report."""
    return timing_ties(reordered, candidate_archive, outcomes, durations,
                       startup_bounds, timeline)["single_timing_tie"]


def _duration_bounds_and_gap(reordered, candidate_archive, outcomes, durations, startup_bounds,
                             timeline, recorded):
    """Bound total candidate minus recorded delay with fixed durations.

    Only failures can change the sum. For archive first minus boot first,
    archive time counts only if boot fails, and boot time subtracts only
    if archive fails. Both terms survive a joint failure. Bound missing
    terms of each sign separately, holding the other sign at its floor.
    """
    delta = Fraction(0)
    modeled = 0
    added, avoided = {}, {}
    for slot, check, coefficient in _delay_terms(reordered, candidate_archive, outcomes):
        modeled += coefficient * V1_MS[check]
        duration = durations.get((slot, check))
        if duration is None:
            duration = startup_bounds.get(slot) if check == "boot" else 0
            missing = added if coefficient > 0 else avoided
            missing[slot] = Fraction(duration or 0)
        delta += coefficient * Fraction(duration or 0)
    savings, savings_exclusive = _extra_duration_endpoint(avoided, timeline)
    penalty, penalty_exclusive = _extra_duration_endpoint(added, timeline)
    bounds = {"lower_us": None if savings is None else floor((delta - savings) * 1000),
              "upper_us": None if penalty is None else ceil((delta + penalty) * 1000),
              "v1_delta_ms": modeled}

    # For candidate C and recorded B, the gap is C - 3B/4 = delta + B/4.
    # Extra avoided time increases B too, so each such ms closes only
    # 3/4 ms of the gap. Common and added work can only widen it. This
    # can rule out a target, never establish a gain from missing data.
    if recorded is None:
        return bounds, None, None, avoided, None
    logged_floor, logged_v1 = recorded
    gap = None if savings is None else delta + (logged_floor - 3 * savings) / 4
    # A zero infimum still rules out the target if it requires
    # reaching the excluded maximum savings. Measured equality stands.
    excluded = None if gap is None else gap > 0 or (gap == 0 and savings_exclusive)
    target = {"gap_lower_us": None if gap is None else floor(gap * 1000),
              "ruled_out": excluded,
              "v1_gap_us": 1000 * modeled + 250 * logged_v1}
    direction = delay_direction(modeled, delta, savings, penalty,
                                savings_exclusive=savings_exclusive, penalty_exclusive=penalty_exclusive)
    return bounds, target, gap, avoided, direction


def consecutive_runs(slots):
    """Group increasing UTC slots without bridging a pass or a missing audit."""
    runs = []
    for slot in slots:
        if not runs or slot != runs[-1][-1] + 1:
            runs.append([])
        runs[-1].append(slot)
    return runs


def minimum_target_omissions(base, cost, runs):
    """Fewest whole failure runs to lose support for a 25% saving.

    For a positive recorded total, equality qualifies. Removing the k
    largest contributions to 3*base - 4*cost minimizes the remaining
    margin for that k. Ignore empty runs so a zero denominator is reached
    without redundant omissions. A zero denominator is undefined, even
    when both totals vanish. Keep all passes and the decision history.
    """
    ranked = sorted(((start, b, c) for start, b, c in runs if b or c),
                    key=lambda item: (4 * item[2] - 3 * item[1], item[0]))
    omitted = []
    for start, b, c in ranked:
        if not base or 4 * cost > 3 * base:
            break
        omitted.append(start)
        base -= b
        cost -= c
    return {"omitted_starts": omitted, "remaining_meets_25pct": 4 * cost <= 3 * base if base else None}


def compare_paired_costs(rows, slots, groups, traces, *, start=0):
    durations = validated_durations(rows, slots, require_pairs_from=start)
    return _compare_paired_costs(rows, slots, groups, traces, durations, start)


def _compare_paired_costs(rows, slots, groups, traces, durations, start, *, failure_pairs=False,
                          baseline_orders=None):
    """Replay fixed durations. Main deltas remain relative to recorded order.

    When supplied, rank complete baseline traces separately for elapsed
    and v1 costs. Compare each group to the minimum total for each metric.
    """
    if not slots[start:]:
        raise ValueError("Paired replay requires scored receipts")
    rows, slots = rows[start:], slots[start:]
    v1 = V1_MS
    if failure_pairs:
        # Only filter after computing every policy decision on the full
        # history. With fixed durations a double pass contributes zero to
        # the difference, but still affects both totals and any percentage.
        failed = [(row, slot) for row, slot in zip(rows, slots, strict=True)
                  if not all(row["evidence"][check]["ok"] for check in v1)]
        if not failed:
            raise ValueError("Failure pair replay has no scored failures")
        rows, slots = zip(*failed)
        for slot in slots:
            for check in v1:
                if (slot, check) not in durations:
                    raise InvalidAuditRecord(f"Missing {check} elapsedMs at audit-{slot}")
    recorded_archive = set()
    for slot, row in zip(slots, rows, strict=True):
        evidence = row["evidence"]
        if "order" not in evidence:
            raise InvalidAuditRecord(f"Missing recorded order at audit-{slot}")
        if evidence["order"][0] == "archive":
            recorded_archive.add(slot)

    by_slot = dict(zip(slots, rows, strict=True))

    def terms(archive_first, interval=slots):
        measured = Fraction(0)
        modeled = 0
        for slot in interval:
            evidence = by_slot[slot]["evidence"]
            order = ("archive", "boot") if slot in archive_first else ("boot", "archive")
            for check in order:
                measured += durations[slot, check]
                modeled += v1[check]
                if not evidence[check]["ok"]:
                    break
        return measured, modeled

    def difference(measured, modeled, baseline, baseline_v1):
        # Subtract before conversion, including when two phases cancel.
        delta = measured - baseline
        if delta and float(delta) == 0:
            raise ValueError("Paired delay difference too small to represent")
        return {"elapsed_delta_ms": float(delta), "v1_delta_ms": modeled - baseline_v1}

    def interval_delta(archive_first, start, end):
        interval = range(start, end)
        return difference(*terms(archive_first, interval), *terms(recorded_archive, interval))

    def joint_transition_costs(group, archive_first, transition):
        """Score a joint burst and the next contiguous exclusive failure run.

        Recovery means one check passes again. For a reversal the recovery
        interval duplicates run_delta in reversal_delay, so do not add them.
        Include every observed recovery decision, even after a first match.
        Warmup may establish the transition but never contributes a duration.
        """
        results = []
        for run in group["after_joint_failure"]:
            if run["joint_transition"] != transition:
                continue
            recovery = run["start_slot"]
            count = run["prior_joint_observations"]
            if recovery == slots[0]:  # No scored joint receipt to compare.
                continue
            start = max(slots[0], recovery - count)
            end = recovery + run["observations"]
            results.append({
                "start_slot": recovery - count, "joint_observations": count,
                "scored_joint_observations": recovery - start, "recovery_slot": recovery,
                "failed_check": run["failed_check"], "observations": run["observations"],
                "end_reason": run["end_reason"],
                "joint": interval_delta(archive_first, start, recovery),
                "recovery": interval_delta(archive_first, recovery, end),
                "combined": interval_delta(archive_first, start, end),
            })
        return results

    def exclusive_delay(runs, archive_first):
        """Compare initial lag and total delay over each exclusive failure run.

        A null lag leaves no interval after a match. The full run still
        includes every observed miss. Exclude any preceding joint failures
        and stop at the first gap or change of outcome.
        """
        delays = []
        for run in sorted(runs, key=lambda item: item["start_slot"]):
            start, count = run["start_slot"], run["observations"]
            failed = run["failed_check"]
            passing = "boot" if failed == "archive" else "archive"
            recorded_lag = next((i for i in range(count)
                                 if (start + i in recorded_archive) == (failed == "archive")), None)

            candidate_lag = run["observations_before_first_match"]

            def later_misses(order, lag):
                if lag is None:
                    return None
                return sum((slot in order) != (failed == "archive")
                           for slot in range(start + lag + 1, start + count))

            def penalty(lag):
                misses = count if lag is None else lag
                elapsed = float(sum(durations[start + i, passing] for i in range(misses)))
                return {"first_match_lag": lag, "extra_elapsed_ms": elapsed,
                        "extra_v1_ms": misses * v1[passing]}

            delays.append({"start_slot": start, "failed_check": failed, "observations": count,
                           "prior_joint_observations": run.get("prior_joint_observations", 0),
                           "end_reason": run["end_reason"],
                           "candidate": penalty(candidate_lag),
                           "recorded": penalty(recorded_lag),
                           "misses_after_first_match": {
                               "candidate": later_misses(archive_first, candidate_lag),
                               "recorded": later_misses(recorded_archive, recorded_lag),
                           },
                           "run_delta": interval_delta(archive_first, start, start + count)})
        return delays

    logged, logged_v1 = terms(recorded_archive)
    baseline_report = {}
    best = None
    if baseline_orders:
        # Score the same slots as the grid, using history from before any
        # filtering. Taking per-row minima would create a hindsight oracle.
        totals = {name: None if orders["unresolved_failed_slots"] else
                  terms(set(orders["archive_first_failed_slots"]))
                  for name, orders in baseline_orders.items()}
        winners = None
        if None not in totals.values():
            best = tuple(min(values) for values in zip(*totals.values()))
            winners = {metric: [name for name, cost in totals.items() if cost[i] == best[i]]
                       for i, metric in enumerate(("elapsed", "v1"))}
        # Select every exact tie before rounding for display.
        baseline_report = {"best_baselines": winners, "baseline_totals": {
            name: None if cost is None else {"elapsed_ms": float(cost[0]), "v1_ms": cost[1]}
            for name, cost in totals.items()}}

    # Adjacent joint failures may share one cause. Use only scored
    # observations and never join bursts across an unobserved slot.
    bursts = consecutive_runs(slot for slot in slots
                              if not any(by_slot[slot]["evidence"][name]["ok"] for name in v1))
    logged_bursts = [(burst, terms(recorded_archive, burst)) for burst in bursts]

    # Include both joint and exclusive failures in each contiguous run.
    # Runs are sensitivity units only. A pass or slot gap separates them.
    failure_runs = consecutive_runs(s for s in slots
                                    if not all(by_slot[s]["evidence"][c]["ok"] for c in v1))
    logged_runs = [(run, terms(recorded_archive, run)) for run in failure_runs]

    baseline_runs = {}
    if best is not None and not failure_pairs:
        for name, orders in baseline_orders.items():
            first = set(orders["archive_first_failed_slots"])
            baseline_runs[name] = {run[0]: terms(first, run) for run in failure_runs}

    def target_vs_best(run_costs, cost, metric):
        # Beating the minimum by 25% requires beating every comparator.
        # A shortest counterexample for any one is therefore sufficient.
        # Search each fixed trace, then rank again on the same omitted set.
        parts = {start: pair[metric] for start, _, pair in run_costs}
        choices = []
        for name, runs in baseline_runs.items():
            witness = minimum_target_omissions(
                totals[name][metric], cost,
                ((s, pair[metric], parts[s]) for s, pair in runs.items()))
            choices.append(witness["omitted_starts"])
        omitted = min(choices, key=lambda starts: (len(starts), sorted(starts)))
        remaining = {name: totals[name][metric] - sum(runs[s][metric] for s in omitted)
                     for name, runs in baseline_runs.items()}
        fastest = min(remaining.values())
        reduced = cost - sum(parts[s] for s in omitted)
        return {"meets_25pct": meets_target(cost, best[metric]),
                "omitted_starts": sorted(omitted),
                "remaining_best_baselines": [n for n, t in remaining.items() if t == fastest],
                "remaining_meets_25pct": meets_target(reduced, fastest)}

    def minimum_run_omissions(run_costs):
        """Fewest whole runs whose score removal erases the strict preference.

        Keep all decisions fixed. For any k, the k largest contributions
        in the direction of the net delta remove the most support for it.
        Break equal contributions by earliest slot. Omitting every run
        leaves no failure evidence, even if the remaining delta is zero.
        """
        elapsed, modeled = [], []
        for first, (base, base_v1), (cost, score) in run_costs:
            elapsed.append((first, cost - base))
            modeled.append((first, score - base_v1))

        def witness(parts):
            remaining = sum(delta for _, delta in parts)
            direction = 1 if remaining > 0 else -1
            omitted = []
            for slot, delta in sorted(parts, key=lambda item: -direction * item[1]):
                if direction * remaining <= 0:
                    break
                omitted.append(slot)
                remaining -= delta
            if remaining and float(remaining) == 0:
                raise ValueError("Remaining delay difference too small to represent")
            return {"omitted_starts": omitted, "remaining_delta_ms": float(remaining)}

        return {"failure_runs": len(logged_runs), "elapsed": witness(elapsed), "v1": witness(modeled)}

    def joint_burst_omissions(archive_first, measured, modeled):
        """Omit each burst from both totals, keeping all later decisions fixed.

        This is arithmetic against the logged order, not release eligibility
        or a claim that distinct bursts represent independent incidents.
        """
        omissions = []
        for burst, (logged_part, v1_part) in logged_bursts:
            elapsed, score = terms(archive_first, burst)
            remaining, remaining_v1 = measured - elapsed, modeled - score
            base, base_v1 = logged - logged_part, logged_v1 - v1_part
            omission = {"first_slot": burst[0], "last_slot": burst[-1],
                        **difference(remaining, remaining_v1, base, base_v1)}
            # Untimed passes cancel in the difference, but their duration
            # still belongs in the denominator of any relative saving.
            if not failure_pairs:
                omission.update(elapsed_meets_25pct=meets_target(remaining, base),
                                v1_meets_25pct=meets_target(remaining_v1, base_v1))
            omissions.append(omission)
        return omissions

    def meets_target(cost, base):
        return 4 * cost <= 3 * base if base else None

    def pass_savings_capacity(trace):
        """Optimistic sensitivity bound, separate from fixed duration scores.

        Hold failures and unchanged orders fixed. A reordered double pass
        can save at most its entire recorded duration. The k largest such
        durations bound what any k passes can save. None means insufficient
        capacity or an undefined percentage when the recorded delay is zero.
        """
        archive_first = set(trace["archive_first_slots"])
        changed = archive_first ^ recorded_archive
        caps = sorted((durations[s, "archive"] + durations[s, "boot"]
                       for s in changed if all(by_slot[s]["evidence"][c]["ok"] for c in v1)),
                      reverse=True)
        required = minimum = None
        if logged:
            measured, _ = terms(archive_first)
            required = max(Fraction(0), measured - 3 * logged / 4)
            # Compare exact totals before rounding for display. Zero means
            # the fixed replay already meets this numerical target.
            totals = accumulate(caps, initial=Fraction(0))
            minimum = next((k for k, total in enumerate(totals) if total >= required), None)
        return {"settings": trace["settings"], "reordered_passes": len(caps),
                "reordered_pass_ms": float(sum(caps)),
                "required_for_25pct_ms": float(required) if required is not None else None,
                "target_25pct_peak_lower_us": peak_saving_lower_us(required, caps) if logged else None,
                "minimum_passes": minimum}

    comparisons = []
    # Order on a passing receipt cannot affect the sum. Each failure group
    # therefore shares one replay even if its settings differ on passes.
    for group in groups:
        archive_first = set(group["archive_first_failed_slots"])
        measured, modeled = terms(archive_first)
        run_costs = [(run[0], base, terms(archive_first, run)) for run, base in logged_runs]
        # These intervals contain only failed audits. Their boundaries were
        # determined before filtering, so untimed passes still end runs.
        reversals = group["exclusive_failure_reversals"] + [
            run for run in group["after_joint_failure"] if run["joint_transition"] == "reversal"
        ]
        comparison = {
            "settings": group["settings"], "elapsed_ms": float(measured), "v1_ms": modeled,
            "minimum_run_omissions": minimum_run_omissions(run_costs),
            "reversal_delay": exclusive_delay(reversals, archive_first),
            "after_both_passed_delay": exclusive_delay(group["after_both_passed"], archive_first),
            "joint_recovery": joint_transition_costs(group, archive_first, "same_failure"),
            "joint_reversal": joint_transition_costs(group, archive_first, "reversal"),
            "joint_after_both_passed": joint_transition_costs(
                group, archive_first, "both_passed_before_joint"),
        }
        omissions = joint_burst_omissions(archive_first, measured, modeled)
        if failure_pairs:
            comparison["joint_burst_omissions"] = omissions
        else:
            comparison["minimum_target_omissions"] = {
                "elapsed": minimum_target_omissions(
                    logged, measured, ((slot, b, c) for slot, (b, _), (c, _) in run_costs)),
                "v1": minimum_target_omissions(
                    logged_v1, modeled, ((slot, b, c) for slot, (_, b), (_, c) in run_costs)),
            }
            comparison["minimum_target_omissions_vs_best"] = {
                "elapsed": target_vs_best(run_costs, measured, 0),
                "v1": target_vs_best(run_costs, modeled, 1),
            } if best is not None else None
            comparison["joint_burst_sensitivity"] = {
                "elapsed_meets_25pct": meets_target(measured, logged),
                "v1_meets_25pct": meets_target(modeled, logged_v1),
                "omissions": omissions,
            }
        if baseline_orders:
            comparison["versus_best_baselines"] = (
                difference(measured, modeled, *best) if best is not None else None)
        comparison.update(difference(measured, modeled, logged, logged_v1))
        comparisons.append(comparison)
    recorded = {"elapsed_ms": float(logged), "v1_ms": logged_v1}
    if failure_pairs:
        # Failure totals cannot supply a full replay percentage or pass capacity.
        return {"slots": list(slots), "recorded": recorded, "groups": comparisons, **baseline_report}
    return {"cases": len(slots), "recorded": recorded, **baseline_report,
            "groups": comparisons,
            "pass_savings_capacity": [pass_savings_capacity(trace) for trace in traces]}


def review_latency_json(value, audit_id):
    """Reproduce the pinned JS number spelling for the review hash."""
    if type(value) not in (int, float, Decimal) or not 0 <= value < float("inf"):
        raise ValueError(f"Invalid review latency at {audit_id}")
    if not value:
        return "0"
    try:
        number = float(value)
    except OverflowError:
        raise ValueError(f"Invalid review latency at {audit_id}") from None
    # Never let two decimal timings use the same binary64 hash while
    # reserving different amounts of work on the exact replay timeline.
    shortest = Decimal(repr(number))
    if not 0 < number < float("inf") or (type(value) is not float and shortest != value):
        raise ValueError(f"Unrepresentable review latency at {audit_id}")
    if 1e-6 <= number < 1e21:
        return format(shortest, "f").removesuffix(".0")
    mantissa, exponent = repr(number).split("e")
    return f"{mantissa}e{int(exponent):+d}"


def _review_digest(payload):
    """Canonical JSON for the fixed ASCII review payloads in review/index.mjs."""
    return hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


# Pin the request to its diagnostic even if all links were recomputed.
_REVIEW_INPUTS = {
    name: _review_digest({
        "capability": "release." + name,
        "allowedCapabilities": ["release.archive", "release.boot"],
        "spentMicros": 0, "reservedMicros": 0, "requestedMicros": 0, "budgetMicros": 0,
        "confidence": 1, "minConfidence": 1, "stopped": False,
    })
    for name in ("archive", "boot")
}
_ALLOWED = _review_digest({"allowed": True, "reason": "allowed"})
_ADMITTED = _review_digest({"admissible": True})


def validate_review_links(steps, audit_id):
    """Check the flat v1 review bodies and links, not signer identity."""
    previous = "0" * 64
    fields = {"runId", "step", "agent", "model", "verdict", "costUsd", "latencyMs",
              "inputHash", "outputHash", "prevHash", "thisHash"}
    for step in steps:
        if (step.keys() != fields or step["prevHash"] != previous
                or any(not isinstance(step[k], str) or not re.fullmatch("[0-9a-f]{64}", step[k])
                       for k in ("inputHash", "outputHash"))):
            raise ValueError(f"Invalid review link at {audit_id}")
        # The reorder input includes an expiry based on an unrecorded
        # review start time. Only its approval has a fixed digest.
        name = step["step"]
        expected = _ADMITTED if name == "admit-reorder" else _ALLOWED
        if (step["outputHash"] != expected
                or (name in _REVIEW_INPUTS and step["inputHash"] != _REVIEW_INPUTS[name])):
            raise ValueError(f"Unexpected {name} review payload at {audit_id}")
        # All other fields are validated ASCII strings. The reviewer
        # emits numeric zero for cost and sorts the keys before hashing.
        latency = review_latency_json(step["latencyMs"], audit_id)
        parts = {key: json.dumps(step[key]) for key in fields - {"latencyMs", "costUsd", "thisHash"}}
        parts.update(costUsd="0", latencyMs=latency)
        encoded = "{" + ",".join(f'"{key}":{parts[key]}' for key in sorted(parts)) + "}"
        previous = hashlib.sha256(encoded.encode()).hexdigest()
        if previous != step["thisHash"]:
            raise ValueError(f"Review digest mismatch at {audit_id}")


def validate_reviewed_order(row):
    """Check consistency with review/index.mjs, without authenticating the log."""
    evidence = row["evidence"]
    review = evidence.get("review")
    order = evidence.get("order")
    if (not order or not isinstance(review, dict)
            or type(review.get("version")) is not int or review["version"] != 1
            or review.get("policyDigest") != REVIEW_POLICY_V1):
        raise ValueError(f"Missing or unsupported plan review at {row['id']}")
    # The caller already restricts order to the two legal string arrays.
    plan = json.dumps(order, separators=(",", ":")).encode()
    if review.get("planHash") != hashlib.sha256(plan).hexdigest():
        raise ValueError(f"Review disagrees with recorded order at {row['id']}")
    expected = [(name, "rGi") for name in order]
    if order[0] == "boot":
        expected.append(("admit-reorder", "autogenous-wasm"))
    steps = review.get("steps")
    if not isinstance(steps, list) or len(steps) != len(expected):
        raise ValueError(f"Unexpected review step count at {row['id']}")
    for step, (name, agent) in zip(steps, expected, strict=True):
        if (not isinstance(step, dict) or step.get("runId") != row["id"]
                or step.get("step") != name or step.get("agent") != agent
                or step.get("verdict") != "pass" or step.get("model") != "deterministic"
                or type(step.get("costUsd")) not in (int, float, Decimal) or step["costUsd"] != 0):
            raise ValueError(f"Invalid review for {name} at {row['id']}")
    validate_review_links(steps, row["id"])


def validate_probe_evidence(evidence, slot):
    """Match probe.mjs at 8ac319344820, allowing separate full timings for replay."""
    for name, error in (("archive", "Archive verification failed"),
                        ("boot", "Guest boot verification failed")):
        result = evidence[name]
        fields = result.keys() - {"ok", "elapsedMs"}
        if not result["ok"]:
            valid = fields == {"error"} and result["error"] == error
        elif name == "archive":
            valid = (fields == {"bytes", "runtime", "sha256"}
                     and type(result["bytes"]) is int and result["bytes"] == 4459466
                     and result["runtime"] == "rust-wasmi-wasip1"
                     and result["sha256"] == PROBE_ARCHIVE_SHA256)
        else:
            # validated_durations checks startup type, range and full interval.
            valid = (fields == {"debianVersion", "bootMs"}
                     and isinstance(result["debianVersion"], str)
                     and re.fullmatch(r"13(?:\.[0-9]+)*", result["debianVersion"]))
        if not valid:
            raise ValueError(f"Inconsistent {name} probe evidence at audit-{slot}")


def validate_history_row(row, slot, pair, *, paired_costs):
    """Check evidence before even an unscored outcome enters a policy window."""
    evidence = row["evidence"]
    if "version" in row and (type(row["version"]) is not int or row["version"] != 1):
        raise ValueError(f"Unsupported receipt version at audit-{slot}")
    if "provider" in row and row["provider"] != "internal":
        raise ValueError(f"Unexpected audit provider at audit-{slot}")
    # Legacy receipts can predate the charter. Check every explicit
    # claim, including unscored context used by subsequent decisions.
    if "purposeSha256" in row and row["purposeSha256"] != AUDIT_PURPOSE_V1:
        raise ValueError(f"Unexpected audit charter at audit-{slot}")
    # Either identifier distinguishes an audit from a bare outcome fixture.
    # Omitting one must not relax the probe, review, verdict or amount checks.
    internal = "version" in row or "provider" in row
    # Minimal outcome fixtures carry no probe details. Stripping the receipt
    # envelope must not hide an explicit error or contradictory release data.
    if (internal or "purposeSha256" in row
            or any({"error", "sha256", "bytes", "runtime", "debianVersion"} & evidence[name].keys()
                   for name in ("archive", "boot"))):
        validate_probe_evidence(evidence, slot)
    # Even minimal fixtures can carry a startup bound. The pinned probe
    # returns bootMs only on boot success. A failed check can still have
    # an independently measured full elapsedMs.
    elif "bootMs" in evidence["archive"] or ("bootMs" in evidence["boot"] and not pair[1]):
        raise ValueError(f"Inconsistent guest startup evidence at audit-{slot}")
    # Legacy audits can omit review. Only a bare latency fixture may
    # supply timings without a full plan and linked decisions.
    if "delivery" in evidence or "review" in evidence:
        review = evidence.get("review")
        latency_only = (
            not internal and "delivery" not in evidence
            and isinstance(review, dict) and review.keys() == {"version", "steps"}
            and type(review["version"]) is int and review["version"] == 1
            and isinstance(review["steps"], list) and len(review["steps"]) > 0
            and all(isinstance(step, dict) and step.keys() == {"latencyMs"}
                    for step in review["steps"])
        )
        if not latency_only:
            validate_reviewed_order(row)
    # Minimal outcome fixtures can omit the summary. The pinned probe
    # records an actual boolean, so 0 and 1 must not compare as verdicts.
    if (internal or "passed" in evidence) and evidence.get("passed") is not all(pair):
        raise ValueError(f"Inconsistent audit verdict at audit-{slot}")
    if (internal or paired_costs) and "actualMoneyMovedCents" not in row:
        raise ValueError(f"Missing audit amount at audit-{slot}")
    for field in ("actualMoneyMovedCents", "simulatedCostCents", "simulatedNetCents"):
        if field in row and (type(row[field]) is not int or row[field] != 0):
            raise ValueError(f"Expected zero audit amounts at audit-{slot}")


def grid_archive_first(recent, width, prior):
    """Frozen v1 decision on at most width prior outcomes."""
    a = prior + min(23, width - len(recent)) + sum(not x for x, _ in recent)
    b = prior + sum(not y for _, y in recent)
    return 5 * a >= 24 * b


def validate_incumbent_order(rows, outcomes, i, evicted, pass_floor=None, *, boot_claims=(),
                             field_boot_floor=None):
    """Check ledger.mjs checkOrder and policy.rs boot_first at the ADR 162 pin.

    With evictions, reject only orders ruled out by the visible suffix.
    Bounds allow either cohort for each unknown row, not inferred audit IDs.
    """
    start = max(0, i - 64)
    hidden = min(evicted, 64 - (i - start))
    # A successful predecessor for an active digest cannot also supply
    # a cohort failure or contribute to the recent archive veto.
    possible_failures = hidden - (pass_floor[hidden] if pass_floor is not None else 0)
    # Each cohort needs a minimum boot-only count and a strictly positive
    # boot - 5*archive - 4*joint margin. The current row is never history.
    boots = [0, 0]
    margin = [0, 0]
    for j in range(start, i):
        archive_ok, boot_ok = outcomes[j]
        if archive_ok and boot_ok:
            continue
        holdout = hashlib.sha256(rows[j]["id"].encode()).digest()[0] % 4 == 0
        if archive_ok:
            boots[holdout] += 1
            margin[holdout] += 1
        else:
            margin[holdout] -= 5 if boot_ok else 4

    recent = outcomes[max(0, i - 3):i]
    reversions = recent.count((False, True))
    # Each boot-first claim gives lower bounds on the hidden contribution
    # to both cohorts. Keep negative bounds: visible surplus can absorb loss.
    required = [(minimum - count, 1 - score)
                for minimum, count, score in zip((3, 2), boots, margin, strict=True)]
    if rows[i]["evidence"]["order"][0] == "boot":
        needed = sum(max(0, count, score) for count, score in required)
        if reversions >= 2 or needed > possible_failures:
            raise ValueError(f"Inconsistent incumbent order at {rows[i]['id']}")
        return hidden, required

    # A required failed boot cannot be an archive-only veto. Even a joint
    # failure costs at most four margin points instead of five.
    failed_boots = field_boot_floor[hidden] if field_boot_floor is not None else 0
    if reversions + min(possible_failures - failed_boots, 3 - len(recent)) >= 2:
        return  # A possible recent archive veto suffices for this bound.
    for cohort, (count, score) in enumerate(required):
        min_count, min_score = 0, -5 * possible_failures + failed_boots
        for size, bounds in boot_claims:
            # The two unknown histories are nested suffixes. Dropping a
            # row costs at most one boot and one margin point. Restoring
            # a row cannot remove a boot, but can cost five margin points.
            dropped = max(0, size - hidden)
            restored = max(0, hidden - size)
            boots_needed, margin_needed = bounds[cohort]
            min_count = max(min_count, boots_needed - dropped)
            min_score = max(min_score, margin_needed - dropped - 5 * restored)
        if min_count < count or min_score < score:
            return  # Cannot rule out archive first.
    raise ValueError(f"Inconsistent incumbent order at {rows[i]['id']}")


def validate_field_orders(rows, outcomes, evicted):
    """Require one common predecessor history for all recorded field orders.

    Each window sees a suffix of the same evicted receipts, even across
    gaps in UTC slots. This checks selector and admission consistency only. It does not
    authenticate a manifest or reconstruct individual missing outcomes.
    """
    constraints = {}
    candidates = {}
    last_use = {}
    fenced = {}
    required_passes = {}
    incumbents = []
    for i, row in enumerate(rows):
        evidence = row["evidence"]
        # Legacy receipts omit delivery. An explicit record must match a
        # final selector outcome, never an intermediate result like "eligible".
        if "delivery" not in evidence:
            continue
        delivery = evidence["delivery"]
        if delivery == {"status": "rejected"} or delivery == {"status": "baseline", "digest": BASELINE_SHA256}:
            incumbents.append(i)
            continue
        status = delivery.get("status") if isinstance(delivery, dict) else None
        if status not in ("canary", "active", "rollback"):
            raise ValueError(f"Invalid delivery status or evidence at {row['id']}")
        expected = {"status", "digest"} if status == "rollback" else {"status", "digest", "candidate"}
        if delivery.keys() != expected:
            raise ValueError(f"Invalid delivery fields at {row['id']}")
        digest = delivery["digest"]
        if digest == BASELINE_SHA256 or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ValueError(f"Invalid field digest at {row['id']}")
        if status == "rollback":
            incumbents.append(i)
            fenced[digest] = i
            continue
        candidate = delivery.get("candidate")
        if type(candidate) is not int or not 0 <= candidate < len(WIDTHS) * len(PRIORS):
            raise ValueError(f"Invalid field candidate at {row['id']}")
        # Joined windows may span more than 64 receipts. Match the
        # history visible to select() at this decision, not the whole join.
        if digest in fenced and i - fenced[digest] <= 64:
            raise ValueError(f"Fenced field order at {row['id']}")
        seen = digest in last_use and i - last_use[digest] <= 64
        active = status == "active"
        if candidates.setdefault(digest, candidate) != candidate or (seen and not active):
            raise ValueError(f"Conflicting field order identity at {row['id']}")
        if active and not seen:
            # An active digest needs a distinct success among the still
            # visible unknown rows. After 64 known rows none can qualify.
            limit = min(evicted, max(0, 64 - i))
            required_passes[limit] = required_passes.get(limit, 0) + 1
        last_use[digest] = i
        if evidence.get("passed") is not True:
            fenced[digest] = i

        prior_index, width_index = divmod(candidate, len(WIDTHS))
        width, prior = WIDTHS[width_index], PRIORS[prior_index]
        recent = outcomes[max(0, i - width):i]
        hidden = min(evicted, width - len(recent))
        missing = width - len(recent) - hidden
        archive = prior + min(23, missing) + sum(not a for a, _ in recent)
        boot = prior + sum(not b for _, b in recent)
        threshold = 24 * boot - 5 * archive
        archive_first = evidence["order"][0] == "archive"
        constraints.setdefault(hidden, []).append((threshold, archive_first, row["id"]))

    check_field_suffixes(constraints, required_passes)
    if incumbents:
        # Later active orders can require passes in shorter suffixes.
        limit = min(64, evicted)
        pass_floor = minimum_suffix_passes(required_passes, limit)
        field_boot_floor = minimum_suffix_boot_failures(constraints, limit)
        # A later decision can constrain an earlier one. Collect all
        # necessary boot bounds before testing any archive-first claim.
        boot_claims = [validate_incumbent_order(rows, outcomes, i, evicted, pass_floor)
                       for i in incumbents if rows[i]["evidence"]["order"][0] == "boot"]
        for i in incumbents:
            if rows[i]["evidence"]["order"][0] == "archive":
                validate_incumbent_order(rows, outcomes, i, evicted, pass_floor,
                                         boot_claims=boot_claims, field_boot_floor=field_boot_floor)


def minimum_suffix_boot_failures(constraints, limit):
    """Lower bound failed boots in each hidden suffix from field choices."""
    floors = [0] * (limit + 1)
    for size, claims in constraints.items():
        for threshold, archive_first, _ in claims:
            if archive_first:
                continue
            # Boot requires 5*A - 24*B < threshold, even when A is zero.
            # Equality chooses archive. A joint failure counts toward B.
            needed = 1 + (-threshold) // 24
            if needed <= floors[size]:
                continue
            # All windows end at the same missing receipt. A shorter suffix
            # can lose at most one failed boot per removed observation.
            for k in range(limit + 1):
                floors[k] = max(floors[k], needed - max(0, size - k))
    return floors


def minimum_suffix_passes(required_passes, limit):
    """Minimum passes in each hidden suffix given feasible admission deadlines."""
    floor_by_size = list(accumulate(required_passes.get(k, 0) for k in range(limit + 1)))
    # Dropping the oldest row removes at most one mandatory pass.
    # This is a necessary bound, not a reconstruction of unknown rows.
    for k in range(limit, 0, -1):
        floor_by_size[k - 1] = max(floor_by_size[k - 1], floor_by_size[k] - 1)
    return floor_by_size


def check_field_suffixes(constraints, required_passes):
    """Check order and prior success claims against one shared suffix."""
    # Extend from newest to oldest. A suffix of length k has at most
    # 29*k + 1 scores (5*archive failures - 24*boot failures). For each
    # score more successes can only help satisfy future requirements.
    scores = {0: 0}
    needed = 0
    max_window = max(constraints, default=0)
    for length in range(max(max_window, max(required_passes, default=0)) + 1):
        if length:
            # Beyond the largest selector window all older outcomes can
            # be passes. No remaining decision depends on their scores.
            if length > max_window:
                scores = {0: max(scores.values()) + 1}
            else:
                extended = {}
                for score, passes in scores.items():
                    for change in (0, 5, -24, -19):
                        total = score + change
                        extended[total] = max(extended.get(total, 0), passes + (change == 0))
                scores = extended
        # The admissible suffixes are nested. By each deadline we need
        # one distinct paired pass for every digest due so far.
        needed += required_passes.get(length, 0)
        scores = {s: n for s, n in scores.items() if n >= needed}
        if not scores:
            raise ValueError("Active field orders lack distinct successful predecessors")
        for threshold, archive_first, audit_id in constraints.get(length, ()):
            scores = {s: n for s, n in scores.items() if (s >= threshold) == archive_first}
            if not scores:
                raise ValueError(f"Inconsistent field order history at {audit_id}")


def _persistent_lags(history, pair):
    """Count exclusive failures before the first matching decision."""
    archive_failed = not pair[0]
    lags = {}
    for width in WIDTHS:
        for prior in PRIORS:
            recent = history[-width:]
            lag = None
            for j in range(width + 1):
                if grid_archive_first(recent, width, prior) == archive_failed:
                    lag = j
                    break
                recent = (recent + [pair])[-width:]
            lags[f"cost{width}p{prior}"] = lag
    return lags


def next_reversal_sensitivity(slots, outcomes):
    """Project an opposite exclusive failure starting with the next observation.

    For each failed check on the last receipt, compare the recorded history
    with a control where only that check passed. Both projections count new
    observations before a match, never elapsed time. None means unreachable.
    These scenarios do not relabel receipts or contribute to replay totals.
    """
    return _reversal_sensitivity_at(slots, outcomes, len(outcomes) - 1) if outcomes else []


def recovery_reversal_sensitivity(slots, outcomes):
    """Measure the last failure's remaining effect after paired passes.

    Keep the observed suffix in both histories. Count receipts, not UTC
    slots. Once the failure leaves the widest window no rule can see it.
    """
    if not outcomes or not all(outcomes[-1]):
        return []
    oldest = max(0, len(outcomes) - max(WIDTHS))
    for index in reversed(range(oldest, len(outcomes) - 1)):
        if not all(outcomes[index]):
            cases = _reversal_sensitivity_at(slots, outcomes, index)
            for case in cases:
                case["subsequent_passes"] = len(outcomes) - index - 1
                case["changed_settings"] = [name for name, lag in case["as_recorded"].items()
                                            if lag != case["if_check_passed"][name]]
            return cases
    return []


def reversal_recovery_horizon(slots, outcomes):
    """Project the combined effect of retained failures on opposite reversal lag.

    For each check separately, replace all its failures with passes in
    the control. Preserve the other outcome, even on joint failures.
    At each offset append that many paired passes to both histories,
    then project the same persistent opposite failure. Count additional
    observations only. This is a sensitivity calculation, never a score.
    """
    width = max(WIDTHS)
    history = outcomes[-width:]
    cases = []
    for i, check in enumerate(("archive", "boot")):
        sources = [slot for slot, pair in zip(slots[-width:], history) if not pair[i]]
        if not sources:
            continue
        control = [(True, b) if i == 0 else (a, True) for a, b in history]
        future = (i == 0, i == 1)
        effects = {}
        # A tie can break when a different outcome expires first. Only
        # after width passes are both windows guaranteed identical.
        for passes in range(width):
            suffix = [(True, True)] * passes
            actual = _persistent_lags(history + suffix, future)
            alternate = _persistent_lags(control + suffix, future)
            if not passes:
                initial, initial_control = actual, alternate
            for name, lag in actual.items():
                if lag == alternate[name]:
                    continue
                if name not in effects:
                    effects[name] = dict(lag_now=initial[name], control_lag_now=initial_control[name],
                                         first_affected_after_passes=passes)
                effects[name]["unaffected_after_passes"] = passes + 1
        # Index k is the earliest lag attainable now by changing exactly
        # k failures of this check to passes. The first index matching
        # control_lag_now is the minimum count. The newest k source slots
        # witness that bound: every future window retains a suffix, so
        # these substitutions remove at least as many opposing failures
        # at every decision as any other k. Cold padding is unchanged.
        curves = {name: [initial[name]] for name in effects}
        partial = list(history)
        for j in reversed(range(len(history))):
            if history[j][i]:
                continue
            partial[j] = control[j]
            lags = _persistent_lags(partial, future)
            for name, curve in curves.items():
                curve.append(lags[name])
        cases.append(dict(failed_check=check, source_slots=sources,
                          persistent_failure="boot" if i == 0 else "archive", effects=effects,
                          best_lag_by_substitution_count=curves))
    return cases


def _reversal_sensitivity_at(slots, outcomes, index):
    cases = []
    for i, check in enumerate(("archive", "boot")):
        if outcomes[index][i]:
            continue
        control = list(outcomes[index])
        control[i] = True
        alternate = outcomes[:index] + [tuple(control)] + outcomes[index + 1:]
        future = (i == 0, i == 1)
        cases.append({"source_slot": slots[index], "failed_check": check,
                      "persistent_failure": "boot" if i == 0 else "archive",
                      "as_recorded": _persistent_lags(outcomes, future),
                      "if_check_passed": _persistent_lags(alternate, future)})
    return cases


def persistence_scenarios(slots, outcomes, start):
    """Project first match if an observed exclusive failure were to persist.

    Require an adjacent, different predecessor to locate onset. Only the
    prefix before onset seeds the projection. Lag zero means an immediate
    match. After width identical outcomes the window cannot change again,
    so None means unreachable under this scenario, not a censored run.
    """
    scenarios = []
    for i in range(max(1, start), len(slots)):
        pair = outcomes[i]
        if (pair[0] == pair[1] or outcomes[i - 1] == pair or slots[i - 1] + 1 != slots[i]):
            continue
        archive_failed = not pair[0]
        lags = _persistent_lags(outcomes[:i], pair)
        scenarios.append({"start_slot": slots[i], "failed_check": "archive" if archive_failed else "boot",
                          "first_match_lag_if_persistent": lags})
    return scenarios


def validate_grid_history(checkpoint, *, paired_costs=False):
    """Validate the source receipt window independently of timing coverage."""
    if not isinstance(checkpoint, dict):
        raise InvalidAuditRecord("Expected an audit checkpoint object")
    rows = checkpoint.get("receipts")
    generation = checkpoint.get("generation")
    # Preserve the operator's safe integer range and distinguish booleans
    # from 0 and 1. Legacy offline fixtures may omit the pause flag.
    cursor = checkpoint.get("lastSlot")
    if (type(checkpoint.get("schema")) is not int or checkpoint["schema"] != 1
            or type(generation) is not int or not 0 <= generation < 2**53
            or type(cursor) is not int or not -1 <= cursor < 2**53
            or ("paused" in checkpoint and type(checkpoint["paused"]) is not bool)
            or not isinstance(rows, list) or len(rows) != min(RETAINED_AUDITS, generation)):
        raise ValueError("Expected a complete retained audit checkpoint")
    slots = []
    recorded_first = {}
    outcomes = []
    for index, row in enumerate(rows):
        source = f"checkpoint {generation}, index {index}"
        receipt_id = row.get("id") if isinstance(row, dict) else None
        if (not isinstance(receipt_id, str) or not re.fullmatch(r"audit-(0|[1-9][0-9]{0,15})", receipt_id)
                or row.get("mode") != "audit"):
            raise InvalidAuditRecord(f"Expected an audit receipt in {source}")
        slot = int(receipt_id[6:])
        evidence = row.get("evidence")
        if not isinstance(evidence, dict):
            raise InvalidAuditRecord(f"Invalid evidence at audit-{slot} in {source}")
        for name in ("archive", "boot"):
            probe = evidence.get(name)
            if not isinstance(probe, dict) or type(probe.get("ok")) is not bool:
                raise InvalidAuditRecord(f"Invalid {name} outcome at audit-{slot} in {source}")
        if slots and slot <= slots[-1]:
            raise ValueError("Expected increasing audit slots")
        slots.append(slot)
        if "order" in row["evidence"]:
            order = row["evidence"]["order"]
            if order not in (["archive", "boot"], ["boot", "archive"]):
                raise ValueError("Expected an ordered pair of distinct diagnostics")
            recorded_first[slot] = order[0]
        pair = evidence["archive"]["ok"], evidence["boot"]["ok"]
        validate_history_row(row, slot, pair, paired_costs=paired_costs)
        outcomes.append(pair)
    if cursor != (slots[-1] if slots else -1):
        raise ValueError("Checkpoint cursor differs from retained history")

    # Each evicted receipt needs a distinct nonnegative slot before
    # the oldest retained audit. Later gaps cannot count as predecessors.
    evicted = generation - len(rows)
    if slots and evicted > slots[0]:
        raise ValueError(f"Too many evicted receipts before audit-{slots[0]}")
    validate_field_orders(rows, outcomes, evicted)
    return rows, slots, recorded_first, outcomes


@lru_cache(maxsize=max(WIDTHS) + 1)
def _margin_costs(count):
    # Align failures as much as possible. A joint failure costs one
    # failed audit, so a pair of counts needs exactly max(a, b) failures.
    return sorted((max(a, b), 5 * a - 24 * b)
                  for a in range(count + 1) for b in range(count + 1))


@lru_cache(maxsize=8192)
def _minimum_failed_audits(shared, extra, left, right, *, left_archive=None):
    """Cheapest split for fixed retained thresholds and added history length."""
    best = None
    for failed, margin in _margin_costs(shared):
        if best is not None and failed >= best:
            break
        if left_archive is not None and (margin >= left) != left_archive:
            continue
        # Only the longer window sees the extra prefix. Use boot failures
        # there to put it strictly below threshold, or archive failures
        # to reach threshold. Fill unused positions with double passes.
        if margin >= left:
            needed = max(0, (margin - right) // 24 + 1)
        else:
            needed = max(0, (right - margin + 4) // 5)
        if needed <= extra and (best is None or failed + needed < best):
            best = failed + needed
    return best


def cold64_split_bounds(outcomes):
    """Bound each direction of disagreement after grid padding expires.

    Lag counts additional completed pairs before the decision. The two
    orders share one continuation. No hypothetical pair enters a score.
    """
    width = BASELINE_WIDTHS["cold64"]

    def retained_margin(size):
        history = outcomes[-size:] if size else ()
        return 5 * sum(not a for a, _ in history) - 24 * sum(not b for _, b in history)

    cold = [19 - retained_margin(width - lag) for lag in range(width + 1)]
    result = {}
    for window in WIDTHS:
        for prior in PRIORS:
            entry = result[f"cost{window}p{prior}"] = {}
            for archive, key in ((True, "grid_archive_first"), (False, "grid_boot_first")):
                # At lag 64 any suffix is reachable. Older failures
                # cannot lower the minimum cost of a split.
                choices = []
                for lag in range(max(0, window - len(outcomes)), width + 1):
                    shared = min(window, lag)
                    left = 19 * prior - retained_margin(window - shared)
                    failed = _minimum_failed_audits(shared, lag - shared, left, cold[lag],
                                                    left_archive=archive)
                    if failed is not None:
                        choices.append((failed, lag))
                        if failed == 0:
                            break
                entry[key] = None
                if choices:
                    minimum, lag = min(choices)
                    entry[key] = dict(earliest_lag=choices[0][1], at_earliest=choices[0][0],
                                      minimum=minimum, lag_at_minimum=lag)
    return result


def earliest_order_disagreement(outcomes):
    """Fewest observations before each pair can choose different orders."""
    return disagreement_bounds(outcomes)[0]


def disagreement_bounds(outcomes):
    """Return the earliest split and the failed audit counts for each pair.

    at_earliest minimizes failures among the fastest continuations. minimum
    permits waiting for history to expire. lag_at_minimum breaks ties by time.
    None means no split. Once the longer window fills, every possible suffix
    is reachable and any older failures can be omitted. These hypothetical
    continuations are pair specific and never contribute to replay scores.
    """
    def threshold(width, prior, lag):
        # Hold the surviving history and the v1 initial fixture fixed.
        # Archive comes first when the new margin reaches this threshold.
        remaining = max(0, width - lag)
        known = outcomes[-remaining:] if remaining else []
        archive = min(23, remaining - len(known)) + sum(not a for a, _ in known)
        boot = sum(not b for _, b in known)
        return 19 * prior - 5 * archive + 24 * boot

    rules = [(w, p) for w in WIDTHS for p in PRIORS]
    thresholds = {(w, p): [threshold(w, p, lag) for lag in range(w + 1)]
                  for w, p in rules}

    lags, counts = {}, {}
    for short, long in combinations(rules, 2):
        choices = []
        for lag in range(long[0] + 1):
            shared = min(lag, short[0])
            failed = _minimum_failed_audits(shared, lag - shared,
                                            thresholds[short][shared], thresholds[long][lag])
            if failed is not None:
                choices.append((failed, lag))
                if failed == 0:
                    break
        left = f"cost{short[0]}p{short[1]}"
        right = f"cost{long[0]}p{long[1]}"
        lags.setdefault(left, {})[right] = choices[0][1] if choices else None
        bounds = None
        if choices:
            minimum, lag = min(choices)
            bounds = {"at_earliest": choices[0][0], "minimum": minimum, "lag_at_minimum": lag}
        counts.setdefault(left, {})[right] = bounds
    return lags, counts


def failure_contrast_rank(contrasts):
    """Dimension of signed order differences, independent of measured values.

    Each column is one failed slot's archive-first minus boot-first delay.
    Reversing a comparison negates its entire row and preserves rank.
    Use exact elimination on the small grid, without a numeric tolerance.
    This measures linear dependence, not statistical independence of audits.
    """
    basis = {}
    for positive, negative in contrasts:
        row = dict.fromkeys(positive, Fraction(1))
        row.update(dict.fromkeys(negative, Fraction(-1)))
        while row:
            pivot = min(row)
            scale = row[pivot]
            if pivot not in basis:
                basis[pivot] = {slot: value / scale for slot, value in row.items()}
                break
            for slot, value in basis[pivot].items():
                residual = row.get(slot, 0) - scale * value
                if residual:
                    row[slot] = residual
                else:
                    del row[slot]
    return len(basis)


def minimum_timing_recovery(by_gaps, missing, paired, paired_rank):
    """Find the fewest missing durations to cover another disagreement.

    Any useful recovery must complete all gaps of at least one comparison.
    Each gap costs at least one measurement, so a cheapest recovery covers
    exactly the comparisons with that gap set. Prefer more new dimensions,
    then more comparisons, then earlier slots. This is a coverage forecast
    only, conditional on finding valid timings in existing evidence.
    """
    if not by_gaps:
        return None
    costs = {slots: sum(len(missing[s]["missing_checks"]) for s in slots)
             for slots in by_gaps}
    minimum = min(costs.values())
    candidates = []
    for slots, contrasts in by_gaps.items():
        if costs[slots] == minimum:
            gain = failure_contrast_rank(paired.union(contrasts)) - paired_rank
            candidates.append((-gain, -len(contrasts), slots))
    negative_rank, negative_count, slots = min(candidates)
    return {"slots": list(slots), "missing_durations": minimum,
            "additional_comparisons": -negative_count, "additional_rank": -negative_rank}


def failure_pair_coverage(groups, durations, recorded):
    """Count order comparisons on scored failures under fixed durations.

    Each trace lists archive-first failure slots. Common orders and double
    passes cancel in a delay difference. Count a disagreement as covered
    only with both full durations at every differing slot. This inventory
    never scores a partial window or replaces the strict replay checks.

    A contrast is a nonzero difference of order traces, up to overall
    sign. It can recur across many pairs of settings. Distinct contrasts
    can still share failure slots and need not be independent observations.
    """
    traces = [frozenset(key) for key, names in groups.items() for _ in names]

    def summarize(comparisons):
        same = covered = incomplete = 0
        missing = {}
        by_gaps = {}
        contrasts, paired, slots = set(), set(), set()
        for left, right in comparisons:
            different = left ^ right
            if not different:
                same += 1
                continue
            # Cancel common choices. Swapping sides negates the whole
            # delay difference, but swapping only one slot changes it.
            contrast = frozenset((different & left, different & right))
            contrasts.add(contrast)
            slots.update(different)
            gaps = [slot for slot in different
                    if (slot, "archive") not in durations or (slot, "boot") not in durations]
            if not gaps:
                paired.add(contrast)
                covered += 1
                continue
            incomplete += 1
            by_gaps.setdefault(tuple(sorted(gaps)), []).append(contrast)
            for slot in gaps:
                if slot not in missing:
                    checks = [check for check in ("archive", "boot") if (slot, check) not in durations]
                    missing[slot] = {"slot": slot, "missing_checks": checks,
                                     "affected": 0, "sole_missing_pair_for": 0}
                missing[slot]["affected"] += 1
                if len(gaps) == 1:
                    missing[slot]["sole_missing_pair_for"] += 1
        rank = failure_contrast_rank(contrasts)
        paired_rank = rank if paired == contrasts else failure_contrast_rank(paired)
        return {"same_failure_order": same, "fully_paired_disagreements": covered,
                "contrast_rank": rank, "fully_paired_rank": paired_rank,
                "minimum_timing_recovery": minimum_timing_recovery(by_gaps, missing, paired, paired_rank),
                "distinct_contrasts": len(contrasts), "fully_paired_contrasts": len(paired),
                "distinct_failure_slots_compared": len(slots),
                "comparisons_missing_timings": incomplete, "missing_by_slot": [missing[s] for s in sorted(missing)]}

    return {"within_grid": summarize(combinations(traces, 2)),
            "versus_recorded": None if recorded is None else summarize((t, recorded) for t in traces)}


def cold64_failure_orders(slots, outcomes, start, evicted):
    return baseline_failure_orders(slots, outcomes, start, evicted, "cold64")


def baseline_failure_orders(slots, outcomes, start, evicted, baseline):
    archive, boot, unresolved = _baseline_orders(slots, outcomes, start, evicted, baseline,
                                                  failures_only=True)
    return {"archive_first_failed_slots": archive, "boot_first_failed_slots": boot,
            "unresolved_failed_slots": unresolved}


def _baseline_orders(slots, outcomes, start, evicted, baseline, *, failures_only):
    """Replay one frozen batch.rs baseline using only prior outcomes.

    Hidden predecessors displace fixture rows even when their outcomes
    are unknown. Both comparisons are monotone in the failure counts, so
    the two opposite extremes suffice to determine order or ambiguity.
    """
    width = BASELINE_WIDTHS[baseline]

    def archive_first(a, b):
        if baseline == "legacy4":
            # Keep the pinned binary64 order of operations.
            return 5.0 * (a / 6.0) >= b / 6.0
        return 5 * a >= 24 * b

    archive, boot, unresolved = [], [], []
    for i in range(start, len(slots)):
        if failures_only and all(outcomes[i]):
            continue
        recent = outcomes[max(0, i - width):i]
        unknown = min(evicted, width - len(recent))
        # Newest to oldest, the fixture has 23 archive failures, 17
        # passes and 24 boot failures. Only cold64 starts empty.
        pad = 0 if baseline == "cold64" else width - len(recent) - unknown
        a = 1 + min(23, pad) + sum(not ok for ok, _ in recent)
        b = 1 + max(0, pad - 40) + sum(not ok for _, ok in recent)
        if archive_first(a, b + unknown):
            archive.append(slots[i])
        elif not archive_first(a + unknown, b):
            boot.append(slots[i])
        else:
            unresolved.append(slots[i])
    return archive, boot, unresolved


def _shared_extrema(decisions, weights):
    """Extrema of the archive-first contributions from one hidden prefix.

    Grow the missing suffix from newest to oldest. Every additional pair
    contributes 0, 5, -24 or -19 to the v1 decision margin. Once the margin
    is fixed, older decisions need only the two extreme accumulated costs.
    """
    states = {0: (0, 0)}
    for count in range(1, max(decisions) + 1):
        updated = {}
        for margin, (lo, hi) in states.items():
            for change in (0, 5, -24, -19):
                key = margin + change
                if key in updated:
                    low, high = updated[key]
                    updated[key] = min(lo, low), max(hi, high)
                else:
                    updated[key] = lo, hi
        for threshold, slot in decisions.get(count, ()):
            value = weights[slot]
            for margin, (lo, hi) in updated.items():
                if margin >= threshold:
                    updated[margin] = lo + value, hi + value
        states = updated
    return min(lo for lo, _ in states.values()), max(hi for _, hi in states.values())


def _hidden_decisions(slots, outcomes, evicted, name, unknown):
    """Group uncertain decisions by how many missing predecessors remain."""
    decisions = {}
    width = BASELINE_WIDTHS[name]
    for i, slot in enumerate(slots):
        if slot not in unknown:
            continue
        # Unresolved long-window failures always precede the 64th
        # visible predecessor. Passes still displace hidden outcomes.
        count = min(evicted, width - i)
        pad = width - i - count if name == "raw64" else 0
        archive = min(23, pad) + sum(not a for a, _ in outcomes[:i])
        boot = max(0, pad - 40) + sum(not b for _, b in outcomes[:i])
        decisions.setdefault(count, []).append((19 - 5 * archive + 24 * boot, slot))
    return decisions


def _joint_decisions(slots, outcomes, evicted, orders):
    decisions = {}
    for name, row in orders.items():
        unknown = set(row["unresolved_failed_slots"])
        for count, tests in _hidden_decisions(slots, outcomes, evicted, name, unknown).items():
            decisions.setdefault(count, []).extend((threshold, name, slot)
                                                   for threshold, slot in tests)

    return decisions


def _joint_baseline_traces(slots, outcomes, evicted, orders, *, limit=64, decisions=None):
    """Enumerate distinct failure orders, sharing one missing prefix across rules."""
    if decisions is None:
        decisions = _joint_decisions(slots, outcomes, evicted, orders)
    # Grow the suffix newest first as in _shared_extrema. Merge histories
    # only when both their margin and past decisions agree.
    states = {0: {frozenset()}}
    for count in range(1, max(decisions, default=0) + 1):
        updated = {}
        for margin, paths in states.items():
            for change in (0, 5, -24, -19):
                updated.setdefault(margin + change, set()).update(paths)
        states = updated
        if count in decisions:
            seen = set()
            for margin, paths in states.items():
                first = frozenset((name, slot) for threshold, name, slot in decisions[count]
                                  if margin >= threshold)
                states[margin] = {path | first for path in paths}
                seen.update(states[margin])
                if len(seen) > limit:
                    return None  # Never report extrema for a truncated set.

    traces = []
    for path in set().union(*states.values()):
        trace = {name: set(row["archive_first_failed_slots"]) for name, row in orders.items()}
        for name, slot in path:
            trace[name].add(slot)
        traces.append(trace)
    return traces


def _history_endpoint(bounds, choose):
    """Take the outer endpoint of a union of possible histories."""
    if any(bound is None for bound in bounds):
        return None
    values = [(Fraction(b["delta_ms"]), b["exclusive"]) for b in bounds]
    edge = choose(value for value, _ in values)
    return {"value": str(edge),
            "exclusive": all(strict for value, strict in values if value == edge)}


def _prefix_counts(decisions, trace):
    """Reachable counts for one trace, newest missing audit first.

    Row a stores a bit for each possible boot count b at archive count a.
    The two counts can increase together. Keep all layers so a later
    constraint on a longer suffix can also restrict a shorter one.
    """
    layers = [[1]]
    for n in range(1, max(decisions) + 1):
        previous = layers[-1]
        # The new audit may fail archive, boot, both or neither.
        row = [left | right for left, right in zip([0] + previous, previous + [0])]
        row = [bits | (bits << 1) for bits in row]
        for threshold, name, slot in decisions.get(n, ()):
            # Archive first iff 5a - 24b >= threshold, including equality.
            for a, bits in enumerate(row):
                cutoff = min(n, (5 * a - threshold) // 24)
                mask = (1 << max(0, cutoff + 1)) - 1
                row[a] = bits & (mask if slot in trace[name] else ~mask)
        layers.append(row)

    for n in range(len(layers) - 1, 0, -1):
        row = layers[n]
        # A run of passes may end between two decision windows.
        yield n, row
        # Retain a predecessor only if at least one legal successor
        # reaches the end of this same trace.
        for a in range(n):
            successors = row[a] | row[a + 1]
            layers[n - 1][a] &= successors | (successors >> 1)


def _prefix_requirements(decisions, surviving):
    """Report attainable extrema across complete surviving order traces."""
    counts = {n: [0] * (n + 1) for n in decisions}
    longest = 0
    for trace in surviving:
        for n, row in _prefix_counts(decisions, trace):
            # Zero archive and zero boot failures means all n passed.
            # Backward filtering already checked every older constraint.
            if row[0] & 1:
                longest = max(longest, n)
            if n not in counts:
                continue
            for a, bits in enumerate(row):
                counts[n][a] |= bits

    result = []
    for n, row in sorted(counts.items()):
        # For fixed a the margin decreases monotonically with b.
        edges = [(a, (bits & -bits).bit_length() - 1, bits.bit_length() - 1)
                 for a, bits in enumerate(row) if bits]
        if not edges:
            continue
        lower = min(5 * a - 24 * high for a, _, high in edges)
        upper = max(5 * a - 24 * low for a, low, _ in edges)
        if lower == -24 * n and upper == 5 * n:
            continue
        result.append(dict(newest_missing=n, margin_min=lower, margin_max=upper,
                           min_archive_failures=edges[0][0], max_archive_failures=edges[-1][0],
                           min_boot_failures=min(low for _, low, _ in edges),
                           max_boot_failures=max(high for _, _, high in edges)))
    bounds = {"required_prefix": result} if result else {}
    # If an all pass history survives, no run of passes can exclude it.
    if longest < max(decisions, default=0):
        bounds["passes_to_exclude"] = longest + 1
    return bounds


def _target_duration_bounds(histories, minimum, startup, timeline):
    """Necessary duration bounds shared by all surviving histories."""
    # C <= 3B/4 requires (C - B) + C/3 <= 0 for each baseline.
    # Each extra ms on an added check increases both C - B and C.
    # Charge its floor once in each term, then weight the excess by 4/3.
    offset = Fraction(minimum) / 3
    common = None
    for comparisons in histories:
        required = {}
        for name, (constant, unknown) in comparisons.items():
            for bound in _required_durations(name, constant + offset, unknown, startup,
                                             timeline, added_weight=Fraction(4, 3)):
                # Negate maxima so larger always means more restrictive.
                kind = "minimum_ms" if "minimum_ms" in bound else "maximum_ms"
                key = (bound["id"], bound["field"], kind)
                value = Fraction(bound[kind])
                edge = (value if kind == "minimum_ms" else -value, bound["exclusive"])
                # All baselines must be beaten. At equal endpoints
                # the stricter comparison controls this history.
                if key not in required or edge > required[key]:
                    required[key] = edge
        if common is None:
            common = required
        else:
            # Any history may be the real one. Retain only common
            # fields and let equality stand if one history allows it.
            common = {k: min(v, required[k]) for k, v in common.items() if k in required}
        if not common:
            return []
    return [{"id": audit, "field": field,
             kind: str(value if kind == "minimum_ms" else -value), "exclusive": strict}
            for (audit, field, kind), (value, strict) in sorted((common or {}).items())]


def _history_target(floors, minimum, *, traces=(), decisions=None,
                    histories=(), startup=None, timeline=()):
    """Bound C - 3/4 min(B) across possible baseline orders.

    For each history use (C + 3 max(C - B)) / 4. The candidate
    floor counts every scored row once, including unchanged passes.
    An unbounded history prevents a universal exclusion.
    """
    gaps, excluded = [], set()
    for index, bound in enumerate(floors):
        if bound is None:
            continue
        gap = (minimum + 3 * Fraction(bound["delta_ms"])) / 4
        strict = bound["exclusive"]
        gaps.append((gap, strict))
        if gap > 0 or (gap == 0 and strict):
            excluded.add(index)
    edge = min(gaps) if len(gaps) == len(floors) else None
    result = {"trace_count": len(floors), "excluded_count": len(excluded),
              "gap_lower_ms": str(edge[0]) if edge else None,
              "exclusive": edge[1] if edge else None}
    if decisions and 0 < len(excluded) < len(floors):
        surviving = [trace for i, (trace, _) in enumerate(traces) if i not in excluded]
        result.update(_prefix_requirements(decisions, surviving))
    if histories and len(excluded) < len(floors):
        remaining = (c for i, c in enumerate(histories) if i not in excluded)
        bounds = _target_duration_bounds(remaining, minimum, startup, timeline)
        if bounds:
            result["required_durations"] = bounds
    return result


def _shared_history_best(traces, candidate, outcomes, durations, startup, timeline, *,
                         scored=(), decisions=None):
    """Compare with the fastest complete trace separately in each history."""
    if traces is None:
        return None
    modeled, histories = [], []
    needed = set()
    for trace, excluded in traces:
        costs, comparisons = [], {}
        for name, first in trace.items():
            terms = list(_delay_terms(candidate ^ first, candidate, outcomes))
            costs.append(sum(sign * V1_MS[check] for _, check, sign in terms))
            if name in excluded:
                continue  # Fixed duration dominance does not imply v1 dominance.
            comparisons[name] = _delta_expression(terms, durations)
            needed.update((slot, check) for slot, check, _ in comparisons[name][1])
        modeled.append(max(costs))
        histories.append(comparisons)

    result = {"trace_count": len(traces), "v1_ms": [min(modeled), max(modeled)],
              "delta_only_us": None}
    floors = [_best_delta_floor(c, startup, timeline) for c in histories]
    if scored:
        minimum, _ = recorded_delay_floor(scored, candidate, outcomes, durations, startup)
        result["target"] = _history_target(
            floors, minimum, traces=traces, decisions=decisions,
            histories=histories if needed else (), startup=startup, timeline=timeline)
    if needed:
        result["missing"] = [{"id": f"audit-{slot}", "field": check + "ElapsedMs"}
                             for slot, check in sorted(needed)]
        # First bound the maximum against the baselines in one history.
        # Combining comparator bounds across histories first can mix
        # mutually impossible orders. Include fully measured histories too.
        result["partial_bounds_ms"] = {
            "lower": _history_endpoint(floors, min),
            "upper": _history_endpoint([_best_delta_ceiling(c, startup, timeline)
                                        for c in histories], max)}
    else:
        measured = [max(delta for delta, _ in c.values()) for c in histories]
        result["delta_only_us"] = [floor(1000 * min(measured)), ceil(1000 * max(measured))]
    return result


def shared_history_delta(slots, outcomes, evicted, name, orders, candidate, durations):
    """Bound candidate minus baseline over unconstrained missing outcomes.

    These are outer bounds. Other receipt metadata may restrict the possible
    histories further. Neither endpoint reconstructs a missing decision.
    """
    known = set(orders["archive_first_failed_slots"])
    unknown = set(orders["unresolved_failed_slots"])
    relevant = (known ^ candidate) | unknown
    pairs = dict(zip(slots, outcomes, strict=True))
    missing = sorted(s for s in relevant if any((s, c) not in durations for c in V1_MS))
    decisions = _hidden_decisions(slots, outcomes, evicted, name, unknown)

    terms = list(_delay_terms(sorted(relevant), relevant, pairs))

    def bounds(modeled):
        weights = dict.fromkeys(relevant, 0)
        for slot, check, sign in terms:
            weights[slot] += sign * (V1_MS[check] if modeled else durations[slot, check])
        fixed = sum(weights[s] if s in candidate else -weights[s] for s in known ^ candidate)
        low, high = _shared_extrema(decisions, weights)
        if modeled:
            return [fixed - high, fixed - low]
        return [floor(1000 * (fixed - high)), ceil(1000 * (fixed - low))]

    result = {"v1_ms": bounds(True), "fixed_duration_us": None if missing else bounds(False),
              "missing_pair_slots": missing}
    if missing:
        # A single failure charges its own check in both orders. Keep
        # the paired result unavailable, but bound the difference when
        # all terms that survive subtraction have measured durations.
        needed = [{"id": f"audit-{slot}", "field": check + "ElapsedMs"}
                  for slot, check, _ in terms if (slot, check) not in durations]
        result["delta_only"] = {"bounds_us": None if needed else bounds(False),
                                "missing": needed}
    return result


def shared_saving_witnesses(groups, recorded_first, durations):
    """Find single positive readings sufficient for all unresolved settings."""
    common = None
    for group in groups:
        direction = group["delay_direction"]
        if direction is None:
            return []  # Missing recorded failure order.
        if direction["fixed_duration"] == "faster":
            continue  # Already strict under every feasible completion.
        comparison = group["versus_recorded_failure_order"]
        if (comparison["passing_check_added_slots"] or
                comparison["joint_failure_reordered_slots"]):
            return []  # A positive reading alone might not cover the loss.
        # Only avoided passing checks remain. Each contributes a nonnegative
        # saving, so one strictly positive term suffices for this group.
        avoided = set(comparison["passing_check_avoided_slots"])
        common = avoided if common is None else common & avoided
        if not common:
            return []
    return [{"id": f"audit-{slot}", "field": recorded_first[slot] + "ElapsedMs"}
            for slot in sorted(common or ()) if (slot, recorded_first[slot]) not in durations]


def run_saving_witnesses(groups, runs, recorded_first, durations, startup_bounds):
    """Find up to two positive readings sufficient across all run omissions."""
    run_of = {slot: run[0] for run in runs for slot in run}
    if len(set(run_of.values())) < 2:
        return None

    # With no opposing terms a setting needs a strictly positive saving
    # in two distinct runs. Removing either leaves the other intact.
    constraints = []
    candidates = set()
    for group in groups:
        comparison = group["versus_recorded_failure_order"]
        if (comparison["unknown_order_slots"] or comparison["passing_check_added_slots"]
                or comparison["joint_failure_reordered_slots"]):
            return None
        positive = set()
        missing = set()
        for slot in comparison["passing_check_avoided_slots"]:
            check = recorded_first[slot]
            measured = durations.get((slot, check))
            floor_ms = startup_bounds.get(slot) if check == "boot" else None
            if (measured if measured is not None else floor_ms or 0) > 0:
                positive.add(run_of[slot])
            elif measured is None:
                missing.add(slot)
        if len(positive) < 2:
            missing = {s for s in missing if run_of[s] not in positive}
            if len(positive | {run_of[s] for s in missing}) < 2:
                return None
            constraints.append((positive, missing))
            candidates.update(missing)

    # At most 64 retained slots. Count alternatives without emitting
    # the quadratic list. All settings must share the same evidence.
    for size in range(3):
        count = 0
        for choice in combinations(sorted(candidates), size):
            if all(len(known | {run_of[s] for s in choice if s in missing}) >= 2
                   for known, missing in constraints):
                if not count:
                    example = [{"id": f"audit-{s}", "field": recorded_first[s] + "ElapsedMs"}
                               for s in choice]
                count += 1
        if count:
            return {"minimum_additional_positive_timings": size, "choices": count,
                    "example": example}
    return None


def baseline_tie_conditions(orders, failed, outcomes, durations, startup_bounds, timeline=()):
    """Explain unresolved ties when one trace minimizes work by inclusion.

    On exclusive failures every trace pays for the failed check. Only
    passing checks placed first add delay. Cancel common work and observed
    zeros. If a trace has no extra work, a rival ties exactly when all
    its remaining terms are zero. Never impute a missing measurement.
    """
    # On a joint failure only the first check contributes to delay.
    # A complete equal pair cancels even with unresolved order. Otherwise
    # all baselines must choose the same known first check for it to cancel.
    joint = {s for s in failed if not any(outcomes[s])}
    # When only one check fails, either order pays for that failure.
    # An observed zero for the passing check makes the order immaterial
    # even if older history is missing. Keep the actual decision unresolved.
    exclusive = {s for s in failed - joint
                 if durations.get((s, "archive" if outcomes[s][0] else "boot")) != 0}
    if not exclusive:
        return None
    order_sensitive = {s for s in joint if (s, "archive") not in durations
                       or durations[s, "archive"] != durations.get((s, "boot"))}
    joint_first = None
    penalties = {}
    for name, row in orders.items():
        if (exclusive | order_sensitive).intersection(row["unresolved_failed_slots"]):
            return None
        first = set(row["archive_first_failed_slots"])
        chosen = first & order_sensitive
        if joint_first is not None and chosen != joint_first:
            return None
        joint_first = chosen
        extra = set()
        for slot in exclusive:
            index = 0 if slot in first else 1
            key = (slot, ("archive", "boot")[index])
            if outcomes[slot][index]:
                extra.add(key)
        penalties[name] = extra

    common = set.intersection(*penalties.values())
    guaranteed = [name for name, terms in penalties.items() if terms == common]
    if not guaranteed:
        return None
    possible = {}
    for name, terms in penalties.items():
        remaining = terms - common
        if remaining and not any((s, check) in durations or
                                 (check == "boot" and startup_bounds.get(s))
                                 for s, check in remaining):
            possible[name] = remaining
    if not possible:
        return None

    def fields(keys):
        return [dict(slot=s, check=check) for s, check in sorted(keys)]

    # Remaining terms are unmeasured passing checks with zero floor,
    # at most one per slot. Bound their sum on the same timeline so two
    # checks cannot each claim the full slack before a shared deadline.
    bounds = {}
    for name, terms in possible.items():
        upper, exclusive = _extra_duration_endpoint({s: 0 for s, _ in terms}, timeline)
        bounds[name] = None if upper is None else dict(maximum_ms=str(upper), exclusive=exclusive)

    # With three baselines and at least one guaranteed winner there are
    # at most four subsets of rivals to check, regardless of history length.
    # A tie forces all its extra durations to zero. Any other rival whose
    # terms are covered must then tie too. All remaining terms can be
    # arbitrarily small and positive within the validated deadline slack.
    fastest_sets = []
    for size in range(len(possible) + 1):
        for tied in combinations(possible, size):
            zeros = set().union(*(possible[name] for name in tied))
            if any(terms <= zeros for name, terms in possible.items() if name not in tied):
                continue
            fastest_sets.append([name for name in orders if name in guaranteed or name in tied])

    # One strictly positive reading in every rival's expression settles
    # the winner set, which may already contain several guaranteed ties.
    return dict(guaranteed=guaranteed,
                possible_fastest_sets=fastest_sets,
                also_fastest_if_all_zero={name: fields(keys) for name, keys in possible.items()},
                excess_delay_bounds=bounds,
                single_positive_deciders=fields(set.intersection(*possible.values())))


def bounded_best_baselines(orders, compared, outcomes, durations, startup_bounds, timeline,
                           *, shared_64=frozenset()):
    """Identify the complete set of winners only when pairwise bounds prove it.

    Compare whole traces directly so common unknown costs cancel. Uncertainty
    between two losing baselines need not obscure a proven winner.
    """
    # Restrict both uncertainty and cost differences to the scored slots.
    # Orders still come from the complete original observation history.
    if not compared:
        return None
    first, unknown = {}, {}
    for name, row in orders.items():
        first[name] = frozenset(compared.intersection(row["archive_first_failed_slots"]))
        unknown[name] = compared.intersection(row["unresolved_failed_slots"])

    # On an exclusive failure, reporting the failing check first is
    # always at least as fast. On joint failures the shorter check wins,
    # and the two metrics can disagree about which check that is.
    ambiguous = set().union(*unknown.values())
    joint = {s for s in ambiguous if not any(outcomes[s])}
    archive_only = {s for s in ambiguous - joint if not outcomes[s][0]}

    @lru_cache(maxsize=None)  # Local to this ranking, shared across metrics.
    def compare(left, right):
        reference = recorded_delay_floor(compared, right, outcomes, durations, startup_bounds)
        return _duration_bounds_and_gap(
            left ^ right, left, outcomes, durations, startup_bounds, timeline, reference)[-1]

    def winners(metric, prefer_archive):
        # Independent extremes may be infeasible together. Use them
        # only to prove a ranking, never to reconstruct an order.
        best = {n: first[n] | (unknown[n] & prefer_archive) for n in orders}
        worst = {n: first[n] | (unknown[n] - prefer_archive) for n in orders}
        remaining = set(orders)
        for left, right in combinations(orders, 2):
            # A common unknown decision adds the same delay to both
            # rules. Keep its uncertainty against every other baseline.
            common = (shared_64 if {left, right} == {"cold64", "raw64"} else frozenset())
            upper = compare(worst[left] - common, best[right] - common)[metric]
            lower = compare(best[left] - common, worst[right] - common)[metric]
            # A possible tie changes the winning set. Only a tie at both
            # extremes establishes that the pair always ties.
            if lower == upper == "tie":
                continue
            if upper != "faster":
                remaining.discard(left)
            if lower != "slower":
                remaining.discard(right)
        return [name for name in orders if name in remaining] or None

    fixed = None
    if all((s, "archive") in durations and (s, "boot") in durations for s in joint):
        shorter = {s for s in joint if durations[s, "archive"] <= durations[s, "boot"]}
        fixed = winners("fixed_duration", archive_only | shorter)
    modeled = joint if V1_MS["archive"] <= V1_MS["boot"] else set()
    result = {"fixed_duration": fixed, "v1": winners("v1", archive_only | modeled)}
    return result if any(result.values()) else None


def replay_grid_orders(checkpoint, *, paired_costs=False, failure_pairs=False):
    """Group frozen settings by first check on recorded outcomes.

    failure_pairs scores every failed audit after warmup. Absolute deltas
    match full replay under fixed durations, including when a joint burst
    is omitted from the scores. Totals cover failures alone.
    """
    return _replay_grid_orders(checkpoint, paired_costs=paired_costs, prefix=[], failure_pairs=failure_pairs)


def _best_context_depth(slots, outcomes, start, target_start, evicted, coverage):
    """Find the shortest earlier history sufficient for the minimum cost request."""
    # A witness for an ambiguous baseline may change as orders resolve.
    # Scan bounded suffixes without assuming the proof is monotone.
    limit = min(target_start, max(BASELINE_WIDTHS.values()))
    for keep in range(limit + 1):
        cut = target_start - keep
        orders = {name: baseline_failure_orders(slots[cut:], outcomes[cut:], start - cut,
                                                evicted + cut, name)
                  for name in BASELINE_WIDTHS}
        covered = coverage(orders)
        if any(row["unresolved_failed_slots"] and name not in covered
               for name, row in orders.items()):
            continue
        depth = dict(receipts=keep, covered_unresolved=covered)
        if keep:
            depth.update(oldest_generation=evicted + cut + 1, oldest_slot=slots[cut])
        return depth
    raise AssertionError("Accepted request must have sufficient supplied history")


def _baseline_context_depth(slots, outcomes, start, target_start, evicted, name):
    """Shortest known suffix before the target fixing every scored failure order."""
    def unresolved(keep):
        # Hide older rows without changing the fixture length, the number
        # of predecessors or the scored sample.
        cut = target_start - keep
        orders = baseline_failure_orders(slots[cut:], outcomes[cut:], start - cut,
                                         evicted + cut, name)
        return orders["unresolved_failed_slots"]

    # Revealing a receipt narrows the set of possible histories. A fixed
    # order therefore stays fixed, and no rule needs more than its width.
    low, high = 0, min(target_start, BASELINE_WIDTHS[name])
    if unresolved(high):
        return None
    while low < high:
        mid = (low + high) // 2
        if unresolved(mid):
            low = mid + 1
        else:
            high = mid
    if not low:
        return dict(receipts=0, critical_failed_slots=[])
    first = target_start - low
    return dict(receipts=low, oldest_generation=evicted + first + 1,
                oldest_slot=slots[first], critical_failed_slots=unresolved(low - 1))


def baseline_context_recovery(orders, slots, target_start, generation):
    """Locate missing predecessors by receipt generation, even across skipped slots."""
    first = generation - len(slots) + 1
    earliest = first + target_start  # Must overlap the target itself.
    by_slot = {slot: first + i for i, slot in enumerate(slots)}
    recovery = {}
    for name, decisions in orders.items():
        for slot in decisions["unresolved_failed_slots"]:
            audit = by_slot[slot]
            required = max(1, audit - BASELINE_WIDTHS[name])
            latest = min(generation - 1, required + RETAINED_AUDITS - 1)
            interval = dict(earliest=earliest, latest=latest) if earliest <= latest else None
            recovery.setdefault(name, []).append(dict(
                slot=slot, generation=audit, first_required_generation=required,
                checkpoint_range=interval))
    return recovery


def last_grid_context_generation(generation):
    """Last checkpoint retaining the oldest outcome needed by the widest grid rule."""
    first_needed = max(1, generation - max(WIDTHS))
    return first_needed + RETAINED_AUDITS - 1


def _required_durations(name, constant, unknown, startup, timeline, *, added_weight=Fraction(1)):
    """Necessary conditions for matching a baseline or reaching a target.

    Hold added work at its floor. For each avoided duration, give every
    other saving as much shared clock time as possible. For an added
    check, charge its extra work against the same available time.
    Meeting a bound alone cannot establish a tie or win.
    """
    added, avoided = {}, {}
    for slot, check, sign in unknown:
        lower = Fraction(startup.get(slot) or 0) if check == "boot" else Fraction(0)
        if sign > 0:
            constant += lower
            added[slot] = (check, lower)
        else:
            avoided[slot] = (check, lower)

    for slot, (check, lower) in avoided.items():
        others = {s: floor for s, (_, floor) in avoided.items() if s != slot}
        extra, exclusive = _extra_duration_endpoint(others, timeline)
        if extra is None:
            continue
        minimum = constant - sum(others.values()) - extra
        if minimum > lower or (minimum == lower and exclusive):
            yield {"baseline": name, "id": f"audit-{slot}", "field": check + "ElapsedMs",
                   "minimum_ms": str(minimum), "exclusive": exclusive}

    if not added:
        return
    # Let x be extra time on one added check and y the combined extra
    # time saved on avoided checks. Require gap + added_weight * x <= y.
    # Bound y alone, then x + y together. On a joint failure both
    # capacities belong to the same slot and share one deadline.
    gap = constant - sum(lower for _, lower in avoided.values())
    capacities = {s: 86_400_000 - lower for s, (_, lower) in avoided.items()}
    savings, strict = _shared_duration_endpoint(capacities, timeline)
    if savings is None:
        return
    for slot, (check, lower) in added.items():
        limit = (savings - gap) / added_weight
        exclusive = strict
        combined = capacities.copy()
        combined[slot] = combined.get(slot, 0) + 86_400_000 - lower
        total, deadline = _shared_duration_endpoint(combined, timeline)
        if total is not None:
            shared = (total - gap) / (1 + added_weight)
            if shared < limit or (shared == limit and deadline):
                limit, exclusive = shared, deadline
        maximum = lower + limit
        if maximum < 86_400_000 or (maximum == 86_400_000 and exclusive):
            yield {"baseline": name, "id": f"audit-{slot}", "field": check + "ElapsedMs",
                   "maximum_ms": str(maximum), "exclusive": exclusive}


def _mean_delta_floor(comparisons, startup, timeline):
    """Lower bound one subset's mean difference under a common clock."""
    total = Fraction(0)
    avoided = {}
    for constant, unknown in comparisons:
        total += constant
        for slot, check, sign in unknown:
            lower = Fraction(startup.get(slot) or 0) if check == "boot" else Fraction(0)
            total += sign * lower
            if sign < 0:
                # A fixed candidate can avoid only one check per slot.
                # Count its saving once per comparator that incurs it.
                avoided.setdefault(slot, []).append(lower)

    # Decompose weighted savings into nested sets. Each set consumes
    # a single shared time budget. Separate maxima may be incompatible,
    # so their sum is an upper bound, sufficient to prove a loss.
    exclusive = False
    for level in range(max(map(len, avoided.values()), default=0)):
        floors = {s: values[level] for s, values in avoided.items() if len(values) > level}
        savings, strict = _extra_duration_endpoint(floors, timeline)
        if savings is None:
            return None
        total -= savings
        exclusive |= strict
    return total / len(comparisons), exclusive


def _best_delta_floor(comparisons, startup, timeline):
    """The maximum difference is at least every nonempty subset mean."""
    best = None
    result = None
    for size in range(1, len(comparisons) + 1):  # At most seven subsets.
        for names in combinations(comparisons, size):
            subset = [comparisons[name] for name in names]
            bound = _mean_delta_floor(subset, startup, timeline)
            # Prefer a strict endpoint on equal bounds.
            if bound is not None and (best is None or bound > best):
                best = bound
                result = {"delta_ms": str(bound[0]), "exclusive": bound[1],
                          "baselines": list(names)}
    return result


def _best_delta_ceiling(comparisons, startup, timeline):
    """Bound C - min(B) without requiring simultaneous worst cases.

    The supremum of a finite maximum is the largest individual
    supremum. A tie at that endpoint is excluded only if every
    comparator reaching the same bound has a strict deadline.
    """
    ceilings = {}
    for name, (constant, unknown) in comparisons.items():
        reverse = [(slot, check, -sign) for slot, check, sign in unknown]
        floor = _mean_delta_floor([(-constant, reverse)], startup, timeline)
        if floor is None:
            return None
        ceilings[name] = (-floor[0], floor[1])
    limit = max(value for value, _ in ceilings.values())
    names = [name for name, (value, _) in ceilings.items() if value == limit]
    return {"delta_ms": str(limit), "exclusive": all(ceilings[name][1] for name in names),
            "baselines": names}


def _delta_expression(terms, durations):
    """Split one fixed order comparison into known and missing costs."""
    constant = Fraction(0)
    unknown = []
    for slot, check, sign in terms:
        value = durations.get((slot, check))
        if value is None:
            unknown.append((slot, check, sign))
        else:
            constant += sign * Fraction(value)
    return constant, unknown


def _joint_target_witness(compared, candidate, orders, outcomes, durations, startup, timeline):
    """Exclude a 25% gain when separate savings cannot fit the same clock."""
    comparisons = {}
    for name, row in orders.items():
        if row["unresolved_failed_slots"]:
            continue
        changed = candidate.symmetric_difference(row["archive_first_failed_slots"])
        comparisons[name] = _delta_expression(_delay_terms(changed, candidate, outcomes), durations)
    if len(comparisons) < 2:
        return None
    bound = _best_delta_floor(comparisons, startup, timeline)
    if bound is None or len(bound["baselines"]) < 2:
        return None

    # 4C - 3 min(B) = C + 3 max(C - B). The two lower bounds
    # need not be attainable together. Their sum is still a floor.
    minimum, _ = recorded_delay_floor(compared, candidate, outcomes, durations, startup)
    gap = (minimum + 3 * Fraction(bound["delta_ms"])) / 4
    if gap > 0 or (gap == 0 and bound["exclusive"]):
        return {"baselines": bound["baselines"], "gap_ms": str(gap),
                "exclusive": bound["exclusive"]}
    return None


def _best_baseline_delta(settings, candidate, orders, omitted, outcomes, durations, startup, timeline):
    """Express C - min(B) as max(C - B) for fixed diagnostic durations.

    Each term names a field in the timing request. Exact millisecond
    constants are rational strings, including when all terms cancel.
    A baseline excluded by measured times may still win under v1.
    """
    expressions = {}
    modeled = []
    comparisons = {}
    required, maxima = [], []
    for name, row in orders.items():
        changed = candidate.symmetric_difference(row["archive_first_failed_slots"])
        terms = list(_delay_terms(sorted(changed), candidate, outcomes))
        modeled.append(sum(sign * V1_MS[check] for _, check, sign in terms))
        if name in omitted:
            continue
        constant, unknown = _delta_expression(terms, durations)
        missing = [{"id": f"audit-{slot}", "field": check + "ElapsedMs", "coefficient": sign}
                   for slot, check, sign in unknown]
        for bound in _required_durations(name, constant, unknown, startup, timeline):
            if "maximum_ms" in bound:
                maxima.append(bound)
            else:
                required.append(bound)
        expressions[name] = {"constant_ms": str(constant), "terms": missing}
        comparisons[name] = (constant, unknown)
    unresolved = any(terms for _, terms in comparisons.values())
    exact = None if unresolved else str(max(value for value, _ in comparisons.values()))
    return {"settings": settings, "maximum_of": expressions, "required_to_match_or_beat": required,
            "maximum_to_match_or_beat": maxima,
            "lower_bound": _best_delta_floor(comparisons, startup, timeline),
            "upper_bound": _best_delta_ceiling(comparisons, startup, timeline),
            "fixed_delta_ms": exact,
            "v1_delta_ms": max(modeled)}


def _timing_exclusions(orders, dominated, outcomes, durations, startup, timeline):
    """Remove redundant traces for the minimum fixed cost only.

    Compare baselines directly so shared unknown durations cancel. A
    nonnegative lower bound on X minus Y proves X cannot improve on Y,
    even at equality. Remove one trace at a time so exact ties always
    leave a representative. This does not determine the set of winners.
    """
    traces = {name: set(row["archive_first_failed_slots"])
              for name, row in orders.items() if name not in dominated}
    return _redundant_baselines(traces, outcomes, durations, startup, timeline)


def _redundant_baselines(traces, outcomes, durations, startup, timeline):
    """Drop only fixed duration comparisons that cannot lower the minimum."""
    live = traces.copy()
    excluded = {}
    for name in reversed(list(live)):
        left = live[name]
        for peer, right in live.items():
            if left == right:
                continue
            lower = failure_delta_bounds(left ^ right, left, outcomes, durations,
                                         startup, timeline)["lower_us"]
            if lower is not None and lower >= 0:
                excluded[name] = peer
                break
        if name in excluded:
            del live[name]
    return excluded


def _replay_grid_orders(checkpoint, *, paired_costs, prefix, clock_prefix=(), failure_pairs=False,
                        baseline_context_only=False, timing_sources=None,
                        request_digest=None, comparison_scope=None, require_amount=False,
                        request_deltas=False, request_baseline_deltas=False,
                        request_best_baseline_deltas=False, include_direction=False):
    """Use only an overlap validated by timing_windows as extra context."""
    if paired_costs and failure_pairs:
        raise ValueError("Full and failure pair replay are mutually exclusive")
    rows, slots, recorded_first, outcomes = validate_grid_history(
        checkpoint, paired_costs=paired_costs or failure_pairs or require_amount or request_digest is not None)
    target_start = len(prefix)
    if prefix:
        rows = prefix + rows
        slots = [int(r["id"][6:]) for r in prefix] + slots
        outcomes = [(r["evidence"]["archive"]["ok"], r["evidence"]["boot"]["ok"])
                    for r in prefix] + outcomes

    # The initial fixture is valid only if generation one is present.
    # Otherwise every setting needs a full known window. Never score
    # context from outside the target, even when it has both durations.
    complete = checkpoint["generation"] == len(rows)
    if baseline_context_only:
        # A nonempty prefix proves the original target had evictions.
        # Its first full grid window still starts after 32 target rows.
        start = target_start + max(WIDTHS)
    else:
        start = target_start if complete else max(target_start, max(WIDTHS))
    timeline = []
    # Build the clock once over the joined history. Resetting it at the
    # retention boundary would silently give later checks extra slack.
    offset = len(clock_prefix)
    require_from = offset + start if paired_costs and request_digest is None else None
    clock_slots = [int(row["id"][6:]) for row in clock_prefix] + slots
    durations = validated_durations([*clock_prefix, *rows], clock_slots,
                                    require_pairs_from=require_from, timeline=timeline,
                                    timing_sources=timing_sources)
    if offset:
        del timeline[:offset]
        durations = {key: value for key, value in durations.items() if key[0] >= slots[0]}
    groups = {}
    fixture_changes = {}
    for width in WIDTHS:
        for prior in PRIORS:
            archive_slots = []
            changed_slots = []
            for i in range(start, len(rows)):
                recent = outcomes[max(0, i - width):i]
                if grid_archive_first(recent, width, prior):
                    archive_slots.append(slots[i])
                    # Removing the synthetic archive failures can only turn
                    # archive first into boot first. Keep all real history,
                    # the same prior and the same v1 decision threshold.
                    if (include_direction and complete and i < width
                            and not grid_archive_first(recent, len(recent), prior)):
                        changed_slots.append(slots[i])
            setting = f"cost{width}p{prior}"
            groups.setdefault(tuple(archive_slots), []).append(setting)
            if changed_slots:
                fixture_changes[setting] = set(changed_slots)
    # With fixed per-check durations, both passes cost archive + boot either
    # way. Keep their outcomes in policy history, but exclude them from the
    # comparison of possible differences in time to the first failure report.
    failed = {slots[i] for i in range(start, len(rows)) if not all(outcomes[i])}
    failure_groups = {}
    for archive_slots, names in groups.items():
        key = tuple(slot for slot in archive_slots if slot in failed)
        failure_groups.setdefault(key, []).extend(names)
    # For any fixed, nonnegative durations per receipt, choosing the only
    # failing check first saves the passing check's duration. A disagreement
    # on a joint failure can favor either order. Compare only groups with
    # identical joint choices, then test inclusion of their single-failure wins.
    archive_only = {slot for slot, pair in zip(slots[start:], outcomes[start:])
                    if pair == (False, True)}
    boot_only = {slot for slot, pair in zip(slots[start:], outcomes[start:])
                 if pair == (True, False)}
    joint = failed - archive_only - boot_only

    def profile(key):
        archive = set(key)
        return archive & joint, (archive & archive_only) | (boot_only - archive)

    if request_baseline_deltas or (request_digest is None and (include_direction or paired_costs or failure_pairs)):
        evicted = checkpoint["generation"] - len(rows)
        baseline_orders = {name: baseline_failure_orders(slots, outcomes, start, evicted, name)
                           for name in BASELINE_WIDTHS}
        recovery_by_baseline = baseline_context_recovery(
            baseline_orders, slots, target_start, checkpoint["generation"])

        def covering_peers(orders):
            covered = {}
            # Give each ambiguous comparator every possible single failure
            # win, even if these choices need incompatible histories. A
            # resolved peer covering that optimistic set is at least as
            # fast for every completion, under both fixed costs and v1.
            resolved = {name: profile(row["archive_first_failed_slots"])
                        for name, row in orders.items() if not row["unresolved_failed_slots"]}
            for name, row in orders.items():
                unknown = set(row["unresolved_failed_slots"])
                if not unknown:
                    continue
                # On joint failures boot first minimizes v1 (5 vs 24).
                # Keep that optimistic choice only when a complete pair
                # proves it also minimizes observed delay. The peer must
                # still match every joint choice, including known ones.
                if any((slot, "boot") not in durations or (slot, "archive") not in durations
                       or durations[slot, "boot"] > durations[slot, "archive"]
                       for slot in unknown & joint):
                    continue
                best_order = set(row["archive_first_failed_slots"]) | (unknown & archive_only)
                both, wins = profile(best_order)
                peers = [peer for peer, (choices, successes) in resolved.items()
                         if both == choices and wins <= successes]
                if peers:
                    covered[name] = peers
            return covered

        if request_best_baseline_deltas:
            covered_unresolved = covering_peers(baseline_orders)
            for name in covered_unresolved:
                del baseline_orders[name]
                del recovery_by_baseline[name]
        if not recovery_by_baseline and (include_direction or request_best_baseline_deltas):
            # Only other baselines may displace a comparator. A grid
            # policy cannot eliminate the very benchmark it must beat.
            benchmarks = {name: profile(row["archive_first_failed_slots"])
                          for name, row in baseline_orders.items()}
            dominated_by = {}
            for name, (both, wins) in benchmarks.items():
                peers = [other for other, (choices, successes) in benchmarks.items()
                         if both == choices and wins < successes]
                if peers:
                    dominated_by[name] = peers
    if request_digest is not None:
        if request_baseline_deltas:
            if recovery_by_baseline:
                name, items = next(iter(recovery_by_baseline.items()))
                interval = items[0]["checkpoint_range"]
                hint = ("no overlapping checkpoint covers the full history" if interval is None
                        else f"for full history use checkpoint generations {interval['earliest']} through {interval['latest']}")
                raise ValueError(f"Unresolved {name} order at audit-{items[0]['slot']}: {hint}")
            # A term cancels when every grid trace and every retained
            # baseline chooses the same first diagnostic on that failure.
            omitted = set()
            if request_best_baseline_deltas:
                startup = {slot: guest_startup_lower_ms(row["evidence"]["boot"])
                           for slot, row in zip(slots, rows)
                           if slot in failed and row["evidence"]["boot"]["ok"]}
                outcomes_by_slot = dict(zip(slots, outcomes))
                excluded = _timing_exclusions(baseline_orders, dominated_by, outcomes_by_slot,
                                              durations, startup, timeline)
                omitted = dominated_by.keys() | excluded.keys()
            failure_traces = list(failure_groups)
            failure_traces.extend(o["archive_first_failed_slots"] for name, o in baseline_orders.items()
                                  if name not in omitted)
        # Bind every requested field to the current snapshot. Earlier
        # sources may fill some durations but have different row indices.
        requests = {}
        for i in range(start, len(rows)):
            slot = slots[i]
            if not paired_costs and slot not in failed:
                continue
            if not request_baseline_deltas and slot not in recorded_first:
                raise InvalidAuditRecord(f"Missing recorded order at audit-{slot}")
            checks = ("archive", "boot")
            if request_deltas or request_baseline_deltas:
                if request_baseline_deltas:
                    if len({slot in trace for trace in failure_traces}) == 1:
                        continue
                elif all((slot in key) == (recorded_first[slot] == "archive") for key in failure_groups):
                    continue
                # A check contributes to the difference only when the
                # other check fails and can stop the clock before it.
                archive_ok, boot_ok = outcomes[i]
                checks = [c for c, other_ok in (("archive", boot_ok), ("boot", archive_ok))
                          if not other_ok]
            fields = [c + "ElapsedMs" for c in checks if (slot, c) not in durations]
            if fields:
                requests[slot] = _timing_request_row(rows[i], i - target_start, request_digest, fields)
        report = {"failed_slots": sorted(failed)}
        if request_best_baseline_deltas:
            report["dominated_by"] = dominated_by
            if baseline_context_only:
                report["best_baseline_context_depth"] = _best_context_depth(
                    slots, outcomes, start, target_start, evicted, covering_peers)
            if covered_unresolved:
                report["covered_unresolved"] = covered_unresolved
            report["best_baseline_deltas"] = [
                _best_baseline_delta(names, set(trace), baseline_orders, omitted,
                                     outcomes_by_slot, durations, startup, timeline)
                for trace, names in failure_groups.items()]
            if excluded:
                report["excluded_by_timing"] = excluded
        # A request can be empty because the failure is in warmup. The
        # earlier checkpoint must overlap the target by at least one row
        # and still contain the oldest required predecessor. Count ledger
        # generations, since skipped slots do not consume history.
        first_generation = checkpoint["generation"] - len(rows) + 1
        warmup_failures = []
        for i in range(target_start, start):
            if not all(outcomes[i]):
                generation = first_generation + i
                warmup_failures.append({
                    "slot": slots[i], "generation": generation,
                    "earliest_checkpoint_generation": first_generation + target_start,
                    "latest_checkpoint_generation": last_grid_context_generation(generation),
                })
        if warmup_failures:
            report["warmup_failures"] = warmup_failures
        selected = list(requests.values())
        if comparison_scope is not None:
            recorded = {slot for slot in failed if recorded_first[slot] == "archive"}
            coverage = failure_pair_coverage(failure_groups, durations, recorded)
            recovery = coverage[comparison_scope]["minimum_timing_recovery"]
            report.update(comparison_scope=comparison_scope, minimum_timing_recovery=recovery)
            selected = [requests[s] for s in recovery["slots"]] if recovery else []
        report["timing_request"] = {
            "model": "full-check-elapsed-ms-v1", "checkpointSha256": request_digest, "rows": selected}
        if paired_costs:
            report["compared_slots"] = slots[start:]
            report["warmup_receipts"] = start - target_start
            if start > target_start:
                # The first target row needs the oldest history. An earlier
                # snapshot covering it also covers every later warmup row.
                first_target = first_generation + target_start
                skipped = slots[target_start:start]
                report["warmup_pair_recovery"] = {
                    "earliest_checkpoint_generation": first_target,
                    "latest_checkpoint_generation": last_grid_context_generation(first_target),
                    "missing_orders": sum(slot not in recorded_first for slot in skipped),
                    "missing_durations": sum((slot, check) not in durations
                                             for slot in skipped for check in ("archive", "boot")),
                }
        return report

    # Keep failures visible even when they become warmup. Deadlines count
    # receipts, not elapsed slots. An overlapping snapshot can restore
    # context but never make an evicted failure a target again.
    failure_window = []
    for i in range(target_start, len(rows)):
        if all(outcomes[i]):
            continue
        generation = checkpoint["generation"] - len(rows) + i + 1
        failure_window.append({
            "slot": slots[i], "generation": generation, "in_comparison": i >= start,
            "missing_checks": [c for c in ("archive", "boot") if (slots[i], c) not in durations],
            "last_default_comparison_generation": last_grid_context_generation(generation),
            "last_retained_generation": generation + RETAINED_AUDITS - 1,
        })
    profiles = {key: profile(key) for key in failure_groups}
    # Agreement describes the logged action only. An unobserved order has
    # no measured latency on that receipt, even when both checks passed.
    compared = set(slots[start:])
    known = compared.intersection(recorded_first)
    recorded_archive = {slot for slot in known if recorded_first[slot] == "archive"}
    known_failures = failed & known
    outcomes_by_slot = dict(zip(slots, outcomes))
    startup_bounds = {slot: guest_startup_lower_ms(row["evidence"]["boot"])
                      for slot, row in zip(slots, rows) if slot in compared and row["evidence"]["boot"]["ok"]}
    # Both passes cost the same in either order. A missing failure order
    # prevents reconstruction of the comparator.
    recorded = None
    if compared and failed == known_failures:
        recorded = recorded_delay_floor(compared, recorded_archive, outcomes_by_slot, durations, startup_bounds)
    # A single incident can span both joint and exclusive failures.
    # Omit each contiguous run from scores only. Its outcomes still inform
    # later decisions and its work still constrains completion deadlines.
    omissions = []
    for run in consecutive_runs(sorted(failed)):
        remaining = compared.difference(run)
        floor_pair = None
        if remaining and (remaining & failed) <= known_failures:
            floor_pair = recorded_delay_floor(remaining, recorded_archive, outcomes_by_slot,
                                               durations, startup_bounds)
        omissions.append((run, len(remaining), floor_pair))

    def failure_run_omissions(reordered, candidate_archive):
        results = []
        for run, count, floor_pair in omissions:
            bounds = target = None
            if floor_pair is not None:
                bounds, target = fixed_duration_bounds(
                    reordered.difference(run), candidate_archive, outcomes_by_slot,
                    durations, startup_bounds, timeline, floor_pair)
            results.append({"first_slot": run[0], "last_slot": run[-1],
                            "remaining_cases": count, "failure_delta_bounds": bounds,
                            "target_25pct": target})
        return results

    ranked_groups = []
    exact_gaps = {}
    avoided_floors = {}
    for key, (joint_choices, wins) in profiles.items():
        dominated = [name for peer, (peer_joint, peer_wins) in profiles.items()
                     if joint_choices == peer_joint and wins > peer_wins
                     for name in failure_groups[peer]]
        reordered = known_failures & (set(key) ^ recorded_archive)
        # A single failure changes delay by the duration of the passing check.
        # For joint failures, the sign depends on both check durations.
        comparison = {
            "passing_check_avoided_slots": sorted(reordered & wins),
            "passing_check_added_slots": sorted(reordered - joint - wins),
            "joint_failure_reordered_slots": sorted(reordered & joint),
            "unknown_order_slots": sorted(failed - known),
            "same_order_slots": sorted(known_failures - reordered),
        }
        # Holding each check's duration fixed, only a reordered archive-only
        # failure moves a passing boot across the first failure report.
        # Keep gross exposures separate: subtracting lower bounds is unsound.
        exposure = [
            {"slot": slot, "passing_boot": "added" if slot in recorded_archive else "avoided",
             "guest_startup_lower_ms": startup_bounds[slot], "v1_boot_ms": 5}
            for slot in sorted(reordered & archive_only)
        ]
        bounds = target = direction = None
        if failed == known_failures:
            bounds, target, exact_gaps[key], avoided_floors[key], direction = _duration_bounds_and_gap(
                reordered, set(key), outcomes_by_slot, durations, startup_bounds, timeline, recorded)
        ranked_groups.append({"archive_failure_boot_exposure": exposure,
                              "failure_delta_bounds": bounds,
                              "failure_run_omissions": failure_run_omissions(reordered, set(key)),
                              "target_25pct": target,
                              "exclusive_failure_reversals": exclusive_failure_runs(
                                  archive_only, boot_only, wins, outcomes_by_slot, checkpoint["lastSlot"], after_joint=False),
                              "after_joint_failure": exclusive_failure_runs(
                                  archive_only, boot_only, wins, outcomes_by_slot, checkpoint["lastSlot"], after_joint=True),
                              "after_both_passed": exclusive_failure_runs(
                                  archive_only, boot_only, wins, outcomes_by_slot, checkpoint["lastSlot"], after_both_passed=True),
                              "versus_recorded_failure_order": comparison,
                              "archive_first_failed_slots": key, "settings": failure_groups[key],
                              "weakly_dominates_settings": sorted(dominated)})
        if include_direction:
            ranked_groups[-1]["delay_direction"] = direction
            if direction is None:
                ranked_groups[-1]["single_timing_tie"] = None
            else:
                ranked_groups[-1].update(timing_ties(
                    reordered, set(key), outcomes_by_slot, durations, startup_bounds, timeline))
    # The observed order needs no reconstructed policy history. Include the
    # warmup receipts here when the reversal itself is visible on both sides.
    logged_archive = {s for s in slots[target_start:] if outcomes_by_slot[s] == (False, True)}
    logged_boot = {s for s in slots[target_start:] if outcomes_by_slot[s] == (True, False)}
    matches = {s for s, first in recorded_first.items()
               if s in (logged_archive if first == "archive" else logged_boot)}

    def recorded_runs(**transition):
        logged_runs = exclusive_failure_runs(logged_archive, logged_boot, matches, outcomes_by_slot,
                                             checkpoint["lastSlot"], **transition)
        for run in logged_runs:
            confirmed = run.pop("observations_before_first_match")
            run_start = run["start_slot"]
            before = run["observations"] if confirmed is None else confirmed
            run["first_confirmed_match_lag"] = confirmed
            run["earliest_possible_match_lag"] = next(
                (lag for lag in range(before) if run_start + lag not in recorded_first), confirmed)
        return logged_runs

    pass_floors = {slot: startup_bounds[slot] or 0 for slot in compared - failed}
    total_floor = sum(pass_floors.values())

    def pass_savings_needed(different):
        """Necessary savings to tie or reduce logged delay by 25 percent.

        Hold failure durations fixed and allow total time on a double pass
        to vary with order. An added passing check costs at least zero,
        or the known guest startup floor for a passing boot. Never subtract
        a lower bound for an avoided check or assume a joint failure is free.
        """
        changed_failures = different & failed
        if known != compared or changed_failures & joint:
            return None
        logged_correct = (recorded_archive & archive_only) | (boot_only - recorded_archive)
        if not changed_failures <= logged_correct:
            return None
        penalty = sum(startup_bounds[slot] or 0 for slot in changed_failures & archive_only)
        if not penalty:
            return None
        changed_passes = different - failed
        passes = len(changed_passes)
        # For logged delay B and total savings S on reordered passes, a
        # 25% reduction requires S >= penalty + B/4. B covers all logged
        # pass floors. It also covers unchanged pass floors plus S, since
        # reordered durations cannot go below zero. Solve both inequalities.
        # This sensitivity bound is not a measured improvement or a score.
        unchanged = total_floor - sum(pass_floors[s] for s in changed_passes)
        target = max(Fraction(4 * penalty + total_floor) / 4,
                     Fraction(4 * penalty + unchanged) / 3)
        # If a pass saves s, its logged duration is at least max(floor, s).
        # Thus 4*s - max(floor, s) + floor = 3*s + min(floor, s).
        # Under a common peak P this contribution is maximized at s=P.
        # Startup floors constrain the denominator, not the savings directly.
        peak = peak_saving_lower_us(4 * penalty + total_floor,
                                    [pass_floors[s] for s in changed_passes],
                                    uncapped=3 * passes)
        # Half millisecond floors are exact. Round the mean down to whole
        # microseconds so the reported minimum stays conservative.
        return {"failure_penalty_lower_ms": penalty, "reordered_passes": passes,
                "mean_lower_us": int(penalty * 1000) // passes if passes else None,
                "target_25pct_mean_lower_us": target * 1000 // passes if passes else None,
                "target_25pct_peak_lower_us": peak}

    traces = []
    for key, names in groups.items():
        different = known.intersection(key) ^ recorded_archive
        failed_key = tuple(slot for slot in key if slot in failed)
        sensitivity = preserved_startup_target(
            different - failed, exact_gaps.get(failed_key), durations, startup_bounds, timeline,
            avoided_floors=avoided_floors.get(failed_key),
        ) if known == compared else None
        traces.append({"archive_first_slots": key, "settings": names,
                       "preserved_startup_25pct": sensitivity,
                       "pass_savings_needed": pass_savings_needed(different),
                       "recorded_order_matches": len(known) - len(different),
                       "recorded_order_mismatches": len(different)})
    lags, failed_audits = disagreement_bounds(outcomes)
    report = {
        "earliest_order_disagreement": lags,
        "disagreement_failed_audits": failed_audits,
        "persistence_scenarios": persistence_scenarios(slots, outcomes, start),
        "next_reversal_sensitivity": next_reversal_sensitivity(slots, outcomes),
        "recovery_reversal_sensitivity": recovery_reversal_sensitivity(slots, outcomes),
        "recorded_exclusive_failure_reversals": recorded_runs(after_joint=False),
        "recorded_after_joint_failure": recorded_runs(after_joint=True),
        "recorded_after_both_passed": recorded_runs(after_both_passed=True),
        "compared_slots": slots[start:], "warmup_receipts": start - target_start,
        "failed_slots": sorted(failed),
        "failure_replay_window": failure_window,
        "failure_order_groups": ranked_groups,
        "failure_pair_coverage": failure_pair_coverage(
            failure_groups, durations, recorded_archive & failed if known_failures == failed else None
        ) if compared else None,
        "unknown_order_slots": sorted(compared - known), "groups": traces,
    }
    if include_direction:
        witnesses = shared_saving_witnesses(ranked_groups, recorded_first, durations)
        if witnesses:
            report["strict_saving_vs_recorded_if_positive"] = witnesses
        robust = run_saving_witnesses(ranked_groups, (run for run, _, _ in omissions),
                                      recorded_first, durations, startup_bounds)
        if robust:
            report["strict_saving_after_any_run_omission"] = robust
        report["cold64_split_bounds"] = cold64_split_bounds(outcomes)
        report["reversal_recovery_horizon"] = reversal_recovery_horizon(slots, outcomes)
        # Only list settings changed on scored rows. This is a sensitivity
        # check at fixed durations, separate from the frozen score.
        report["fixture_sensitivity"] = {}
        for setting, changed in fixture_changes.items():
            changed_failures = changed & failed
            report["fixture_sensitivity"][setting] = {
                "changed_pass_slots": sorted(changed - failed),
                "changed_failure_slots": sorted(changed_failures),
                "padded_minus_unpadded": failure_delta_bounds(
                    changed_failures, changed_failures, outcomes_by_slot,
                    durations, startup_bounds, timeline),
            }

        # batch.rs gives these rules the same prior and threshold.
        # Once raw64 has displaced its fixture, both use exactly the
        # same predecessors. Count evicted and recovered rows once,
        # independent of gaps in slot IDs or omissions from scoring.
        shared_64 = frozenset(slot for i, slot in enumerate(slots)
                              if evicted + i >= BASELINE_WIDTHS["raw64"])

        def winners_on(scored):
            return bounded_best_baselines(
                baseline_orders, scored, outcomes_by_slot, durations, startup_bounds, timeline,
                shared_64=shared_64)

        if baseline_context_only:
            report["baseline_context_depth"] = {
                name: _baseline_context_depth(slots, outcomes, start, target_start, evicted, name)
                for name in baseline_orders
            }
        if recovery_by_baseline:
            report["baseline_context_recovery"] = recovery_by_baseline
            decisions = _joint_decisions(slots, outcomes, evicted, baseline_orders)
            joint_traces = _joint_baseline_traces(slots, outcomes, evicted, baseline_orders,
                                                  decisions=decisions)
            if joint_traces is not None:
                # A comparator redundant for one prefix can win for another.
                # Resolve these exclusions once, independently of the grid.
                joint_traces = [
                    (trace, _redundant_baselines(trace, outcomes_by_slot, durations,
                                                 startup_bounds, timeline))
                    for trace in joint_traces]
            for group in ranked_groups:
                group["shared_history_best"] = _shared_history_best(
                    joint_traces, set(group["archive_first_failed_slots"]), outcomes_by_slot,
                    durations, startup_bounds, timeline, scored=compared, decisions=decisions)
        report["bounded_best_baselines"] = winners_on(compared)
        ties = baseline_tie_conditions(baseline_orders, failed, outcomes_by_slot, durations,
                                       startup_bounds, timeline)
        if ties:
            report["baseline_tie_conditions"] = ties
        report["baseline_run_omissions"] = [
            {"first_slot": run[0], "last_slot": run[-1], "remaining_cases": count,
             "remaining_failures": len(failed) - len(run),
             "winners": winners_on(compared.difference(run))}
            for run, count, _ in omissions
        ]
        # Identical failure orders tie under fixed durations. Separate exact
        # order matches from ties that depend on order independent pass costs.
        for trace in traces:
            trace["matching_failure_orders"] = {}
        if compared:
            for name in baseline_orders:
                archive, _, unknown = _baseline_orders(
                    slots, outcomes, start, evicted, name, failures_only=False)
                if unknown:
                    continue
                first = set(archive)
                lower, _ = recorded_delay_floor(
                    compared, first, outcomes_by_slot, durations, startup_bounds)
                for trace in traces:
                    changed = first.symmetric_difference(trace["archive_first_slots"])
                    if not changed.isdisjoint(failed):
                        continue
                    # No failure savings. At the baseline floor the remaining
                    # gap is exactly one quarter of total reporting delay.
                    trace["matching_failure_orders"][name] = {
                        "changed_pass_slots": sorted(changed),
                        "preserved_startup_25pct": preserved_startup_target(
                            changed, lower / 4, durations, startup_bounds, timeline),
                    }

        joint_runs = consecutive_runs(sorted(joint))

        def joint_failure_runs(candidate, changed, pooled, run_floors):
            # Restrict the score only. Both policies still see all earlier
            # outcomes, and every receipt still constrains the clock.
            runs = []
            for run, reference in zip(joint_runs, run_floors, strict=True):
                bounds, _, _, _, direction = _duration_bounds_and_gap(
                    changed.intersection(run), candidate, outcomes_by_slot,
                    durations, startup_bounds, timeline, reference)
                hidden = {}
                for metric in ("fixed_duration", "v1"):
                    overall, local = pooled[metric], direction[metric]
                    hidden[metric] = (None if "unresolved" in (overall, local)
                                      else overall == "faster" and local == "slower")
                runs.append({"first_slot": run[0], "last_slot": run[-1],
                             "failure_delta_bounds": bounds, "delay_direction": direction,
                             "hidden_loss": hidden})
            return runs

        for baseline, orders in baseline_orders.items():
            report[baseline] = orders
            first = set(orders["archive_first_failed_slots"])
            # Passing rows cost the same in either order. Never silently
            # drop ambiguous failures from a baseline comparison.
            floor = None
            if compared and not orders["unresolved_failed_slots"]:
                floor = recorded_delay_floor(compared, first, outcomes_by_slot, durations, startup_bounds)
                run_floors = [recorded_delay_floor(run, first, outcomes_by_slot, durations, startup_bounds)
                              for run in joint_runs]
            for group in ranked_groups:
                key = "versus_" + baseline
                group[key] = None
                if baseline in ("cold64", "raw64") and orders["unresolved_failed_slots"]:
                    group.setdefault("shared_history_delta", {})[baseline] = shared_history_delta(
                        slots, outcomes, evicted, baseline, orders,
                        set(group["archive_first_failed_slots"]), durations)
                if floor is not None:
                    candidate = set(group["archive_first_failed_slots"])
                    changed = candidate ^ first
                    bounds, target, _, _, direction = _duration_bounds_and_gap(
                        changed, candidate, outcomes_by_slot, durations, startup_bounds, timeline, floor)
                    group[key] = {"different_failed_slots": sorted(changed),
                                  "joint_failure_runs": joint_failure_runs(candidate, changed, direction, run_floors),
                                  "failure_delta_bounds": bounds, "delay_direction": direction,
                                  **timing_ties(changed, candidate, outcomes_by_slot, durations,
                                                startup_bounds, timeline),
                                  "target_25pct": target}
        for group in ranked_groups:
            if compared and not recovery_by_baseline:
                # C - min(B) = max(C - B). Outward rounded endpoints
                # stay conservative even with shared missing durations.
                deltas = [group["versus_" + name]["failure_delta_bounds"]
                          for name in baseline_orders if name not in dominated_by]
                lower = [d["lower_us"] for d in deltas if d["lower_us"] is not None]
                upper = [d["upper_us"] for d in deltas]
                group["best_baseline_delta_bounds"] = {
                    "lower_us": max(lower, default=None),
                    "upper_us": None if None in upper else max(upper),
                    "v1_delta_ms": max(d["v1_delta_ms"] for d in deltas),
                }
            # C - 3/4 min(B) = max(C - 3/4 B). Any strictly positive
            # lower bound rules out the target, even with an unknown
            # winner. Use exact signs, never rounded microseconds.
            witnesses = [name for name in baseline_orders
                         if (comparison := group["versus_" + name]) is not None
                         and comparison["target_25pct"]["ruled_out"] is True]
            target = {"ruled_out": True if witnesses else None, "witnesses": witnesses}
            if compared and not witnesses:
                joint_witness = _joint_target_witness(
                    compared, set(group["archive_first_failed_slots"]), baseline_orders,
                    outcomes_by_slot, durations, startup_bounds, timeline)
                if joint_witness:
                    target.update(ruled_out=True, joint_witness=joint_witness)
            shared = group.get("shared_history_best")
            if shared and "target" in shared:
                history = target["shared_history"] = shared.pop("target")
                if history["excluded_count"] == history["trace_count"]:
                    target["ruled_out"] = True
            group["target_25pct_vs_best_baseline"] = target
    if paired_costs or failure_pairs:
        report["failure_pairs" if failure_pairs else "paired_costs"] = _compare_paired_costs(
            rows, slots, ranked_groups, traces, durations, start, failure_pairs=failure_pairs,
            baseline_orders=baseline_orders)
    return report


def read_replay_input(path, role, *, target=None):
    """Report only the argument role and the identity of a readable target."""
    try:
        return path.read_bytes()
    except OSError as exc:
        code = errno.errorcode.get(exc.errno, "UNKNOWN")
        detail = "" if target is None else f" for checkpoint SHA256 {hashlib.sha256(target).hexdigest()}"
        raise InvalidAuditRecord(f"Cannot read {role} ({code}){detail}") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkpoint", help="compare hypothetical orders on retained audit outcomes")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--best-baseline-delta-request", action="store_true",
                      help="request durations for grid delay differences versus the fastest baseline. "
                           "Show signed terms and exact differences as timings arrive. May leave ties unresolved.")
    mode.add_argument("--baseline-delta-request", action="store_true",
                      help="request missing durations for grid delay differences against all three "
                           "frozen baselines. Requires unambiguous orders. Does not score totals.")
    mode.add_argument("--delta-timing-request", action="store_true",
                      help="request missing durations affecting grid delay differences versus recorded "
                           "orders. Use replies with --timing-bounds. Does not establish paired totals.")
    mode.add_argument("--timing-bounds", action="store_true",
                      help="use partial --timings files to bound delay differences against recorded "
                           "orders and all three v1 baselines. Compare winners with each failure run omitted. "
                           "Flag overall gains that hide losses during consecutive joint failures. "
                           "Check whether fixed durations exclude a 25%% gain against the best baseline. "
                           "Show the tie point for one missing duration. Never infer a pass or score paired totals.")
    mode.add_argument("--paired-timing-request", action="store_true",
                      help="list missing full durations for every scored receipt without scoring. "
                           "Fill timing_request rows from existing evidence and supply the object "
                           "as an additional --timings file with --paired-costs. "
                           "For excluded rows, see warmup_pair_recovery before using --recover-warmup")
    mode.add_argument("--comparison-timing-request", choices=("within_grid", "versus_recorded"),
                      help="request the fewest missing durations for one more failure comparison. "
                           "An empty request does not imply complete replay coverage.")
    mode.add_argument("--failure-timing-request", action="store_true",
                      help="list missing full durations for comparable failures without scoring. "
                           "Fill timing_request rows from existing evidence and supply the object "
                           "as an additional --timings file with --failure-pairs")
    mode.add_argument("--failure-pairs", action="store_true",
                      help="require pairs on all scored failures and compare delays, reversals, recovery "
                           "and joint burst omissions with v1. Rank baselines on failures only.")
    mode.add_argument("--paired-costs", action="store_true",
                      help="require both full elapsedMs values per scored receipt. Rank the three "
                           "baselines separately by total elapsed and v1 delay.")
    parser.add_argument("--timings", type=Path, action="append",
                        help="repeat for complementary full-check-elapsed-ms-v1 files")
    parser.add_argument("--earlier-checkpoint", type=Path, action="append", default=[],
                        help="allow timings bound to unchanged receipts in this older snapshot")
    context = parser.add_mutually_exclusive_group()
    context.add_argument("--recover-warmup", action="store_true",
                         help="use earlier outcomes to score additional fully timed target receipts")
    context.add_argument("--baseline-context-only", action="store_true",
                         help="restore baseline history without expanding the original scored window")
    args = parser.parse_args()
    requesting = (args.failure_timing_request or args.paired_timing_request or args.delta_timing_request
                  or args.baseline_delta_request or args.best_baseline_delta_request
                  or args.comparison_timing_request is not None)
    replay = args.paired_costs or args.failure_pairs or requesting or args.timing_bounds
    use_context = args.recover_warmup or args.baseline_context_only
    if use_context and not (args.earlier_checkpoint and replay):
        flag = "--recover-warmup" if args.recover_warmup else "--baseline-context-only"
        parser.error(f"{flag} requires --earlier-checkpoint and a replay or request mode")
    if args.earlier_checkpoint and not (args.timings or use_context):
        parser.error("--earlier-checkpoint requires --timings")
    if args.timings and not replay:
        parser.error("--timings requires a replay or request mode")
    if replay and not args.checkpoint:
        parser.error("Replay and timing requests require --checkpoint")
    if args.checkpoint:
        target = read_replay_input(Path(args.checkpoint), "checkpoint")
    if args.timings or use_context or requesting or args.timing_bounds:
        def inputs(paths, role):
            for index, path in enumerate(paths, 1):
                yield read_replay_input(path, f"{role} {index}", target=target)

        report = replay_timing_files(target, inputs(args.timings or (), "timing file"),
                                     earlier_checkpoints=inputs(args.earlier_checkpoint, "earlier checkpoint"),
                                     recover_warmup=args.recover_warmup, failure_pairs=args.failure_pairs,
                                     baseline_context_only=args.baseline_context_only,
                                     request_failures=args.failure_timing_request,
                                     request_deltas=args.delta_timing_request,
                                     request_baseline_deltas=args.baseline_delta_request,
                                     request_best_baseline_deltas=args.best_baseline_delta_request,
                                     request_pairs=args.paired_timing_request,
                                     comparison_scope=args.comparison_timing_request,
                                     bounds_only=args.timing_bounds)
    elif args.checkpoint:
        checkpoint = parse_replay_json(target)
        report = replay_grid_orders(checkpoint, paired_costs=args.paired_costs, failure_pairs=args.failure_pairs)
    else:
        report = [limits(w, p) for p in PRIORS for w in WIDTHS]
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (InvalidAuditRecord, TimingConflict) as exc:
        import sys
        print(exc, file=sys.stderr)
        raise SystemExit(2) from None
