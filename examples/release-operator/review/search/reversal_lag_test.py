import unittest
from itertools import combinations, product

from reversal_lag import (PRIORS, WIDTHS, limits, periodic_placement_totals,
                          recovery_lag_bounds, shared_burst_cost)


def probe_row(slot):
    archive = {"ok": True, "elapsedMs": 1, "bytes": 4459466, "runtime": "rust-wasmi-wasip1",
               "sha256": "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382"}
    boot = {"ok": True, "elapsedMs": 1, "bootMs": 1, "debianVersion": "13.7"}
    return {"id": f"audit-{slot}", "mode": "audit", "actualMoneyMovedCents": 0,
            "version": 1, "provider": "internal",
            "evidence": {"order": ["archive", "boot"], "passed": True,
                         "archive": archive, "boot": boot}}


def link_steps(steps):
    """Build synthetic review links with integer fixture timings."""
    import hashlib
    import json

    previous = "0" * 64
    for step in steps:
        step.pop("thisHash", None)
        step["prevHash"] = previous
        # Fixed vectors for the pinned reviewer. The mutation input varies with time.
        inputs = {"archive": "43f021c2063178af9bd6156b005cd906715cc4c48cf7510a6bdaa792996fb012",
                  "boot": "1a84bc693836cc61244d08938d05dce2390d80299eb9814f6d0b8636bc5e9277"}
        step.setdefault("inputHash", inputs.get(step["step"], "1" * 64))
        step.setdefault("outputHash", (
            "5dd6935def1b31ac8198c07752fd029389d23a4941e91123106147cbe70dd9da"
            if step["step"] == "admit-reorder" else
            "360eeedd54cda227947ec77e3e196f4bce9e7377b8f85e289cfe7a0256f0c1f3"))
        body = json.dumps(step, sort_keys=True, separators=(",", ":")).encode()
        previous = step["thisHash"] = hashlib.sha256(body).hexdigest()


def field_order(row, first, status, candidate=2):
    import hashlib
    import json
    from reversal_lag import REVIEW_POLICY_V1

    order = [first, "boot" if first == "archive" else "archive"]
    plan = json.dumps(order, separators=(",", ":")).encode()
    steps = [(name, "rGi") for name in order]
    if first == "boot":
        steps.append(("admit-reorder", "autogenous-wasm"))
    review = {"version": 1, "policyDigest": REVIEW_POLICY_V1,
              "planHash": hashlib.sha256(plan).hexdigest(),
              "steps": [{"step": step, "agent": agent, "runId": row["id"],
                         "model": "deterministic", "costUsd": 0,
                         "verdict": "pass", "latencyMs": 0} for step, agent in steps]}
    delivery = {"status": status, "candidate": candidate, "digest": "a"*64}
    link_steps(review["steps"])
    row["evidence"].update(order=order, review=review, delivery=delivery)


def first_switch(width, prior, target):
    # Replay individual observations directly, independent of the lag formula.
    history = ["boot" if target == "archive" else "archive"] * width
    for observed in range(width + 1):
        archive_count = prior + history.count("archive")
        boot_count = prior + history.count("boot")
        first = "archive" if 5 * archive_count >= 24 * boot_count else "boot"
        if first == target:
            return observed
        history = history[1:] + [target]
    return None


class ReversalTests(unittest.TestCase):
    def test_archive_first_on_failure_across_periodic_placements(self):
        from reversal_lag import periodic_archive_failures
        for period in (4, 7):
            for width, prior, failures in product(WIDTHS, PRIORS, range(1, period + 1)):
                count = caught = total = 0
                for phases in combinations(range(period), failures):
                    count += 1
                    for phase in phases:
                        recent = sum((phase - age) % period in phases for age in range(1, width + 1))
                        caught += 5 * (prior + recent) >= 24 * prior
                        total += 1
                self.assertEqual(periodic_archive_failures(width, prior, period, failures),
                                 {"placements": count, "failures": total, "archive_first_on_failure": caught})

    def test_periodic_archive_failure_can_miss_its_own_phase(self):
        for width, prior in product(WIDTHS, PRIORS):
            result = limits(width, prior)["first_period_missing_archive_failure"]
            for period in range(1, width + 2):
                history = [day % period == 0 for day in range(-width, 0)]
                archive_first = []
                for phase in range(period):
                    archive_first.append(5 * (prior + sum(history)) >= 24 * prior)
                    history = history[1:] + [phase == 0]
                if not archive_first[0]:
                    self.assertEqual(result, {"period": period,
                                              "archive_first_phases": sum(archive_first)})
                    break
            else:
                self.fail("expected at least one period to miss the archive failure")
        self.assertEqual(limits(16, 1)["first_period_missing_archive_failure"],
                         {"period": 5, "archive_first_phases": 1})

    def test_exclusive_reversal_must_repay_the_return_to_archive(self):
        for width, prior in product(WIDTHS, PRIORS):
            winning = []
            for length in range(1, width + 1):
                history = ["archive"] * width
                excess = 0
                for failed in ["boot"] * length + ["archive"] * width:
                    first = ("archive" if 5 * (prior + history.count("archive")) >=
                             24 * (prior + history.count("boot")) else "boot")
                    if first != failed:
                        excess += 24 if first == "archive" else 5
                    history = history[1:] + [failed]
                if excess < 24 * length:
                    winning.append(length)
            threshold = limits(width, prior)["shortest_exclusive_boot_reversal_beating_fixed_archive_first"]
            self.assertEqual(winning, [] if threshold is None else list(range(threshold, width + 1)))
        self.assertEqual(limits(16, 1)["shortest_exclusive_boot_reversal_beating_fixed_archive_first"], 6)

    def test_archive_pulse_including_boot_recovery(self):
        for width, prior in product(WIDTHS, PRIORS):
            threshold = limits(width, prior)["shortest_exclusive_archive_reversal_beating_fixed_boot_first"]
            for length in range(1, 6 * width + 2):
                history = ["boot"] * width
                excess = 0
                for failed in ["archive"] * length + ["boot"] * width:
                    archive = prior + history.count("archive")
                    boot = prior + history.count("boot")
                    if 5 * archive >= 24 * boot:
                        excess += 24 if failed == "boot" else 0
                    else:
                        excess += 5 if failed == "archive" else 0
                    history = history[1:] + [failed]
                with self.subTest(width=width, prior=prior, length=length):
                    self.assertEqual(excess < 5 * length, threshold is not None and length >= threshold)
                    if (width, prior) == (16, 1) and length in (28, 29):
                        self.assertEqual(excess, 142)
        self.assertEqual(limits(16, 1)["shortest_exclusive_archive_reversal_beating_fixed_boot_first"], 29)

    def test_periodic_mean_matches_every_placement_on_small_cycles(self):
        from reversal_lag import periodic_placement_totals
        for period in (4, 8):
            for width in (2, period, period + 1, 2 * period, 2 * period + 3):
                for shared in range(period + 1):
                    total = count = saved = lost = 0
                    for positions in combinations(range(period), shared):
                        count += 1
                        for phase in range(period):
                            recent = sum((phase - age) % period in positions
                                         for age in range(1, width + 1))
                            archive_first = 5 * (1 + width) >= 24 * (1 + recent)
                            if phase in positions and archive_first:
                                total += 19
                            if phase not in positions and not archive_first:
                                total += 5
                            if not archive_first:
                                if phase in positions:
                                    saved += 19
                                else:
                                    lost += 5
                    self.assertEqual(periodic_placement_totals(width, 1, period, shared),
                                     {"total_excess_ms": total, "placements": count,
                                      "saved_on_joint_vs_archive_ms": saved,
                                      "lost_on_archive_only_vs_archive_ms": lost})

    def test_same_frequency_spaced_and_clustered(self):
        for width in WIDTHS:
            for prior in PRIORS:
                report = limits(width, prior)["periodic_32_excess_ms"]
                for label, positions in [("spaced", {0, 8, 16, 24}), ("clustered", {0, 1, 2, 3})]:
                    history = [False] * width
                    cost = 0
                    for i in range(64):
                        shared = i % 32 in positions
                        archive_first = 5 * (width + prior) >= 24 * (prior + sum(history))
                        if i >= 32:
                            cost += 24 if archive_first else (5 if shared else 29)
                        history = history[1:] + [shared]
                    self.assertEqual(report[label], cost - (28 * 24 + 4 * 5))
        self.assertEqual(limits(16, 1)["periodic_32_excess_ms"], {"spaced": 76, "clustered": 127})

    def test_short_bursts_against_rolling_history(self):
        for width in WIDTHS:
            for prior in PRIORS:
                winning_lengths = []
                for length in range(1, width + 1):
                    history = [False] * width
                    during = recovery = 0
                    for index in range(length + width):
                        shared = index < length
                        archive_first = 5 * (prior + width) >= 24 * (prior + sum(history))
                        if shared and archive_first:
                            during += 19
                        if not shared and not archive_first:
                            recovery += 5
                        history = history[1:] + [shared]
                    self.assertEqual(shared_burst_cost(width, prior, length),
                                     {"during": during, "recovery": recovery})
                    if during + recovery < 19 * length:
                        winning_lengths.append(length)
                crossover = limits(width, prior)["shortest_burst_beating_fixed_archive_first"]
                self.assertEqual(winning_lengths, [] if crossover is None else list(range(crossover, width + 1)))
        self.assertEqual(limits(16, 1)["shortest_burst_beating_fixed_archive_first"], 7)
        self.assertEqual(limits(16, 1)["shortest_shared_burst_switching_to_boot"], 3)
        self.assertEqual(shared_burst_cost(16, 1, 2)["recovery"], 0)
        self.assertEqual(shared_burst_cost(16, 1, 3)["recovery"], 70)

    def test_excess_delay_against_direct_v1_replay(self):
        costs = {"archive": 24, "boot": 5}
        for width in WIDTHS:
            for prior in PRIORS:
                for target, old in [("archive", "boot"), ("boot", "archive")]:
                    history = [old] * width
                    elapsed = 0
                    for _ in range(width):
                        a = prior + history.count("archive")
                        b = prior + history.count("boot")
                        first = "archive" if 5 * a >= 24 * b else "boot"
                        elapsed += costs[first] if first == target else sum(costs.values())
                        history = history[1:] + [target]
                    expected = elapsed - width * costs[target]
                    report = limits(width, prior)["first_window_excess_ms"]
                    with self.subTest(width=width, prior=prior, target=target):
                        self.assertEqual(report[f"{target}_after_{old}"], expected)

    def test_entire_grid_in_both_directions(self):
        for width in WIDTHS:
            for prior in PRIORS:
                with self.subTest(width=width, prior=prior):
                    row = limits(width, prior)
                    self.assertEqual(row["archive_after_boot"], first_switch(width, prior, "archive"))
                    self.assertEqual(row["boot_after_archive"], first_switch(width, prior, "boot"))

    def test_shared_burst_and_recovery_against_rolling_history(self):
        for width in WIDTHS:
            for prior in PRIORS:
                # Archive fails throughout. Boot joins for one window, then recovers.
                history = [False] * width
                excess = []
                for boot_fails in (True, False):
                    penalty = 0
                    for _ in range(width):
                        archive_first = 5 * (prior + width) >= 24 * (prior + sum(history))
                        first, second = ((24, True), (5, boot_fails))
                        if not archive_first:
                            first, second = second, first
                        delay = first[0] if first[1] else first[0] + second[0]
                        penalty += delay - (5 if boot_fails else 24)
                        history = history[1:] + [boot_fails]
                    excess.append(penalty)
                with self.subTest(width=width, prior=prior):
                    report = limits(width, prior)["shared_burst_excess_ms"]
                    self.assertEqual(excess, [report["during"], report["recovery"]])
        self.assertEqual(limits(16, 1)["shared_burst_excess_ms"],
                         {"during": 57, "recovery": 70})

    def test_shared_failure_placement_bounds(self):
        def recovery(history, prior):
            width = len(history)
            for elapsed in range(width + 1):
                if 5 * (prior + width) >= 24 * (prior + sum(history)):
                    return elapsed
                history = history[1:] + (False,)
            return None

        for width in WIDTHS:
            for prior in PRIORS:
                for count in range(width + 1):
                    oldest = (True,) * count + (False,) * (width - count)
                    early, late = recovery(oldest, prior), recovery(oldest[::-1], prior)
                    expected = None if early is None else {"earliest": early, "latest": late}
                    self.assertEqual(recovery_lag_bounds(width, prior, count), expected)
                if width <= 8:
                    for history in product((False, True), repeat=width):
                        bounds = recovery_lag_bounds(width, prior, sum(history))
                        lag = recovery(history, prior)
                        if bounds is None:
                            self.assertIsNone(lag)
                        else:
                            self.assertLessEqual(bounds["earliest"], lag)
                            self.assertLessEqual(lag, bounds["latest"])
        self.assertEqual(limits(16, 1)["recovery_lag_at_first_shared_switch"],
                         {"earliest": 1, "latest": 14})

    def test_recovery_distribution_counts_each_distinct_placement_once(self):
        for width, prior in product((2, 4, 8, 16), PRIORS):
            row = limits(width, prior)
            count = row["shortest_shared_burst_switching_to_boot"]
            distribution = row["recovery_placements_by_lag_at_first_switch"]
            if count is None:
                self.assertIsNone(distribution)
                continue
            measured = {}
            for positions in combinations(range(width), count):
                history = [i in positions for i in range(width)]
                lag = 0
                while 5 * (width + prior) < 24 * (prior + sum(history)):
                    history = history[1:] + [False]
                    lag += 1
                measured[lag] = measured.get(lag, 0) + 1
            self.assertEqual(distribution, [
                {"observations": lag, "placements": measured[lag]} for lag in sorted(measured)
            ])

    def test_half_window_recovery_tail_counts_distinct_placements(self):
        for width in (2, 4, 8):
            for prior in PRIORS:
                row = limits(width, prior)
                limit = row["max_shared_failures_for_archive_first"]
                tail = row["half_window_recovery_tail_at_first_switch"]
                if limit is None:
                    self.assertIsNone(tail)
                    continue
                histories = [h for h in product((False, True), repeat=width) if sum(h) == limit + 1]
                remaining = [h[width // 2:] for h in histories]
                slow = sum(5 * (prior + width) < 24 * (prior + sum(h)) for h in remaining)
                self.assertEqual(tail, {"still_boot_first": slow, "placements": len(histories)})
        self.assertEqual(limits(16, 1)["half_window_recovery_tail_at_first_switch"],
                         {"still_boot_first": 56, "placements": 560})

    def test_quiet_gap_and_archive_recurrence_across_frozen_grid(self):
        for width, prior in product(WIDTHS, PRIORS):
            history = [True] * width
            def first_choice(target, incoming):
                for count in range(width + 1):
                    archive_first = 5 * (prior + sum(history)) >= 24 * prior
                    if archive_first == target:
                        return count
                    history.pop(0)
                    history.append(incoming)
                return None

            lost = first_choice(False, False)
            history = [False] * width
            restored = first_choice(True, True)
            self.assertEqual(limits(width, prior)["quiet_gap_response"],
                             {"clear_until_boot_first": lost,
                              "archive_failures_until_archive_first": restored})
        self.assertEqual(limits(16, 1)["quiet_gap_response"],
                         {"clear_until_boot_first": 13, "archive_failures_until_archive_first": 4})

    def test_cycle_one_longer_than_window_can_miss_every_phase(self):
        for width, prior in product(WIDTHS, PRIORS):
            period = width + 1
            report = limits(width, prior)["every_phase_wrong_cycle"]
            for shared in range(1, period):
                phases = list(range(shared))
                if width <= 8 or (width, prior, shared) == (16, 1, 3):
                    placements = combinations(range(period), shared)
                else:
                    placements = [phases]
                for positions in placements:
                    joint = set(positions)
                    losses = []
                    for phase in range(period):
                        count = sum((phase - age) % period in joint for age in range(1, period))
                        archive_first = 5 * (width + prior) >= 24 * (count + prior)
                        loss = (19 if archive_first else 0) if phase in joint else (0 if archive_first else 5)
                        losses.append(loss)
                    self.assertEqual(all(losses), report is not None and report["joint_failures"] == shared)
                    if all(losses):
                        self.assertEqual(report["excess_ms"], sum(losses))
                        self.assertEqual(report["period"], period)
        self.assertEqual(limits(16, 1)["every_phase_wrong_cycle"],
                         {"period": 17, "joint_failures": 3, "excess_ms": 127})

    def test_shortest_cycle_wrong_on_every_phase_for_every_placement(self):
        for width, prior in product(WIDTHS, PRIORS):
            expected = None
            for period in range(2, width + 2):
                for shared in range(1, period):
                    report = periodic_placement_totals(width, prior, period, shared)
                    worst = 19 * shared + 5 * (period - shared)
                    if report["total_excess_ms"] == worst * report["placements"]:
                        expected = {"period": period, "joint_failures": shared, "excess_ms": worst}
                        break
                if expected:
                    break
            self.assertEqual(limits(width, prior)["shortest_every_placement_wrong_cycle"], expected)
        self.assertEqual(limits(32, 1)["shortest_every_placement_wrong_cycle"],
                         {"period": 11, "joint_failures": 2, "excess_ms": 83})

    def test_single_boot_outcome_flip_in_wrong_cycle(self):
        for width, prior in product(WIDTHS, PRIORS):
            row = limits(width, prior)
            cycle = row["every_phase_wrong_cycle"]
            report = row["single_flip_in_every_phase_wrong_cycle"]
            if cycle is None:
                self.assertIsNone(report)
                continue
            period, joint = cycle["period"], cycle["joint_failures"]
            self.assertEqual(report["decisions"], width + 1)
            for phases in (set(range(joint)), {i * period // joint for i in range(joint)}):
                for start in range(period):
                    history = [(start + age) % period in phases for age in range(-width, 0)]
                    correct = []
                    for age in range(2 * period):
                        boot_fails = (start + age) % period in phases
                        if age == 0:
                            boot_fails = not boot_fails
                        archive_first = 5 * (prior + width) >= 24 * (prior + sum(history))
                        correct.append(archive_first != boot_fails)
                        history = history[1:] + [boot_fails]
                    key = ("correct_if_boot_failure_removed" if start in phases
                           else "correct_if_boot_failure_added")
                    self.assertEqual(sum(correct[:period]), report[key])
                    self.assertFalse(any(correct[period:]))
        self.assertEqual(limits(16, 1)["single_flip_in_every_phase_wrong_cycle"],
                         {"decisions": 17, "correct_if_boot_failure_added": 4,
                          "correct_if_boot_failure_removed": 15})

    def test_first_cycle_bounds_against_direct_fixture_replay(self):
        for width, prior in product(WIDTHS, PRIORS):
            row = limits(width, prior)
            cycle = row["every_phase_wrong_cycle"]
            bounds = row["first_cycle_excess_from_v1_fixture"]
            if cycle is None:
                self.assertIsNone(bounds)
                continue
            if width > 16:
                continue
            losses = []
            mask = (1 << width) - 1
            for placement in combinations(range(width + 1), cycle["joint_failures"]):
                archive = (1 << 23) - 1
                boot = ((1 << 24) - 1) << 40
                loss = 0
                for phase in range(width + 1):
                    first = 5 * (prior + (archive & mask).bit_count()) >= 24 * (prior + (boot & mask).bit_count())
                    fails = phase in placement
                    loss += (19 if first else 0) if fails else (0 if first else 5)
                    archive = (archive << 1) | 1
                    boot = (boot << 1) | fails
                losses.append(loss)
            self.assertEqual(bounds, {"minimum_ms": min(losses), "maximum_ms": max(losses)})

    def test_frozen_grid_equivalence_and_separating_histories(self):
        settings = list(product(WIDTHS, PRIORS))
        equivalent = distinct = 0
        for index, (width, prior) in enumerate(settings):
            witnesses = limits(width, prior)["distinguishing_history_from_clear_by_peer"]
            for peer_width, peer_prior in settings[index + 1:]:
                witness = witnesses[f"cost{peer_width}p{peer_prior}"]
                if witness is None:
                    for w, p in ((width, prior), (peer_width, peer_prior)):
                        # Independent enumeration of all possible marginal counts.
                        self.assertFalse(any(5 * (p + a) >= 24 * (p + b)
                                             for a, b in product(range(w + 1), repeat=2)))
                    equivalent += 1
                    continue
                history = [1] * witness["archive_only"] + [0] * witness["quiet"]
                first = 5 * (prior + sum(history[-width:])) >= 24 * prior
                peer_first = 5 * (peer_prior + sum(history[-peer_width:])) >= 24 * peer_prior
                self.assertNotEqual(first, peer_first)
                distinct += 1
        self.assertEqual((equivalent, distinct), (45, 145))

    def test_order_disagreement_uses_the_retained_suffix_without_scoring_it_again(self):
        from reversal_lag import replay_grid_orders

        rows = [probe_row(i) for i in range(1, 33)]
        rows[-9]["evidence"].update(passed=False, archive={
            "ok": False, "error": "Archive verification failed", "elapsedMs": 1})
        state = {"schema": 1, "generation": 32, "lastSlot": 32, "receipts": rows}
        report = replay_grid_orders(state, paired_costs=True)
        lags = report["earliest_order_disagreement"]
        # The old archive failure is still inside 16, but outside 8.
        self.assertEqual(lags["cost2p1"]["cost16p1"], 3)
        self.assertEqual(lags["cost2p1"]["cost8p1"], 4)
        self.assertIsNone(lags["cost2p1"]["cost2p2"])
        self.assertEqual(report["paired_costs"]["cases"], 32)
        self.assertEqual(report["failed_slots"], [24])
        self.assertEqual(len(rows), 32)

    def test_waiting_can_reduce_the_failures_needed_for_disagreement(self):
        from reversal_lag import replay_grid_orders

        rows = [probe_row(i) for i in range(32)]
        rows[-1]["evidence"].update(passed=False, boot={
            "ok": False, "error": "Guest boot verification failed", "elapsedMs": 1})
        state = {"schema": 1, "generation": 32, "lastSlot": 31, "receipts": rows}
        report = replay_grid_orders(state, paired_costs=True)
        # cost2p1 always selects boot. cost16p1 needs 9 archive failures
        # with the boot failure in view, but only 4 once it ages out.
        self.assertEqual(report["earliest_order_disagreement"]["cost2p1"]["cost16p1"], 9)
        bounds = report["disagreement_failed_audits"]
        self.assertEqual(bounds["cost2p1"]["cost16p1"],
                         {"at_earliest": 9, "minimum": 4, "lag_at_minimum": 16})
        self.assertIsNone(bounds["cost2p1"]["cost2p2"])
        self.assertEqual(report["failed_slots"], [31])
        self.assertEqual(report["paired_costs"]["cases"], 32)

    def test_disagreement_failure_counts_match_common_continuations(self):
        from reversal_lag import disagreement_bounds, grid_archive_first

        outcomes = list(product((True, False), repeat=2))
        from itertools import combinations_with_replacement
        rules = list(product((4, 8), PRIORS))
        for history in ([], [(True, True)] * 8, [(False, True)] * 4,
                        [(False, False)] + [(False, True)] * 4):
            lags, counts = disagreement_bounds(history)
            best = {}
            # Permuting within either block cannot change the 4 or 8
            # window decision. Enumerate all multisets for both blocks.
            for length in range(9):
                older = combinations_with_replacement(outcomes, max(0, length - 4))
                recent = combinations_with_replacement(outcomes, min(4, length))
                for prefix, tail in product(older, recent):
                    suffix = prefix + tail
                    full = history + list(suffix)
                    failed = length - suffix.count((True, True))
                    orders = {f"cost{w}p{p}": grid_archive_first(full[-w:], w, p)
                              for w, p in rules}
                    for a, b in combinations(orders, 2):
                        if orders[a] != orders[b]:
                            key = (a, b, length)
                            best[key] = min(failed, best.get(key, length))
            for a, b in combinations(orders, 2):
                choices = [(best[a, b, n], n) for n in range(9) if (a, b, n) in best]
                if not choices:
                    self.assertIsNone(counts[a][b])
                    continue
                minimum, lag = min(choices)
                self.assertEqual(lags[a][b], choices[0][1])
                self.assertEqual(counts[a][b], {"at_earliest": choices[0][0],
                                                "minimum": minimum, "lag_at_minimum": lag})

    def test_cold64_split_requires_real_history_and_a_common_suffix(self):
        from reversal_lag import cold64_split_bounds

        clear = [(True, True)] * 64
        # With no history, the initial fixture alone would put archive
        # first. Require the entire short window to be real observations.
        for history in ([], clear):
            result = cold64_split_bounds(history)["cost16p1"]
            # Conversely, one boot failure outside the short window
            # plus four recent archive failures reverses that split.
            self.assertEqual(result["grid_archive_first"], dict(
                earliest_lag=17, at_earliest=5, minimum=5, lag_at_minimum=17))
            # Four archive failures are necessary. At least one must
            # leave the short window before only cold64 sees four.
            self.assertEqual(result["grid_boot_first"], dict(
                earliest_lag=17, at_earliest=4, minimum=4, lag_at_minimum=17))

        # One older boot failure raises only the cold64 threshold.
        clear[-17] = (True, False)
        split = cold64_split_bounds(clear)["cost16p1"]
        self.assertEqual(split["grid_archive_first"], dict(
            earliest_lag=4, at_earliest=4, minimum=4, lag_at_minimum=4))
        self.assertIsNone(cold64_split_bounds(clear)["cost2p1"]["grid_archive_first"])

    def test_cold64_split_matches_exhaustive_four_pair_continuations(self):
        from reversal_lag import cold64_split_bounds

        def first(history, width):
            pairs = history[-width:]
            return 5 * (1 + sum(not a for a, _ in pairs)) >= 24 * (1 + sum(not b for _, b in pairs))

        for prefix in ([(True, False)], [(False, True)] * 4, [(False, False)]):
            history = [(True, True)] * (58 - len(prefix)) + prefix + [(True, True)] * 6
            bounds = cold64_split_bounds(history)["cost4p1"]
            expected = {True: [], False: []}
            for lag in range(5):
                for suffix in product(list(product((True, False), repeat=2)), repeat=lag):
                    pairs = history + list(suffix)
                    archive = first(pairs, 4)
                    if archive != first(pairs, 64):
                        expected[archive].append((lag, sum(not all(pair) for pair in suffix)))
            for archive, key in ((True, "grid_archive_first"), (False, "grid_boot_first")):
                result = bounds[key]
                if expected[archive]:
                    self.assertEqual((result["earliest_lag"], result["at_earliest"]),
                                     min(expected[archive]))
                else:
                    self.assertTrue(result is None or result["earliest_lag"] > 4)

    def test_disagreement_requires_one_common_continuation(self):
        from reversal_lag import earliest_order_disagreement, grid_archive_first

        settings = list(product(WIDTHS, PRIORS))
        outcomes = list(product((True, False), repeat=2))
        for history in ([], [(True, True)] * 32, [(False, False)] * 32,
                        outcomes * 5, [(False, True)] * 16 + [(True, True)] * 13):
            lags = earliest_order_disagreement(history)
            # Brute force every continuation up to four observations,
            # including failures shared by both checks and fixture padding.
            expected = {}
            for length in range(5):
                for suffix in product(outcomes, repeat=length):
                    combined = history + list(suffix)
                    orders = {f"cost{w}p{p}": grid_archive_first(combined[-w:], w, p)
                              for w, p in settings}
                    for left, right in combinations(orders, 2):
                        if orders[left] != orders[right]:
                            expected.setdefault((left, right), length)
            actual = {(a, b): n for a, peers in lags.items() for b, n in peers.items()}
            self.assertEqual(len(actual), 190)
            self.assertEqual(sum(n is None for n in actual.values()), 45)
            self.assertEqual({k: n for k, n in actual.items() if n is not None and n <= 4},
                             expected)
        # Identical thresholds after a clear window. Neither rule can
        # disagree until the shorter window loses a new failure.
        clear = earliest_order_disagreement([(True, True)] * 32)
        self.assertEqual(clear["cost16p1"]["cost32p1"], 17)

    def test_paired_grid_replay_can_reverse_the_v1_preference(self):
        from reversal_lag import replay_grid_orders
        # Both checks fail. v1 favors boot by 19 ms, while the measured
        # pair makes boot 70 ms slower. The second receipt costs 11 either way.
        rows = [{"id": f"audit-{i}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "evidence": {"order": ["archive", "boot"],
                              "archive": {"ok": passed, "elapsedMs": archive},
                              "boot": {"ok": passed, "elapsedMs": boot}}}
                for i, (passed, archive, boot) in enumerate([(False, 10, 80), (True, 7, 4)])]
        checkpoint = {"schema": 1, "generation": 2, "lastSlot": 1, "receipts": rows}
        plain = replay_grid_orders(checkpoint)
        report = replay_grid_orders(checkpoint, paired_costs=True)
        costs = report.pop("paired_costs")
        self.assertEqual(plain, report)
        self.assertEqual(costs["recorded"], {"elapsed_ms": 21, "v1_ms": 53})
        by_setting = {name: group for group in costs["groups"] for name in group["settings"]}
        self.assertEqual(len(by_setting), 20)
        self.assertEqual(by_setting["cost2p8"]["elapsed_ms"], 91)
        self.assertEqual(by_setting["cost2p8"]["v1_ms"], 34)
        self.assertEqual(by_setting["cost2p8"]["elapsed_delta_ms"], 70)
        self.assertEqual(by_setting["cost2p8"]["v1_delta_ms"], -19)
        self.assertEqual(by_setting["cost16p1"]["elapsed_delta_ms"], 0)
        # A missing second duration invalidates even a first-check failure.
        boot = rows[0]["evidence"]["boot"]
        del boot["elapsedMs"]
        boot["bootMs"] = 80
        with self.assertRaises(ValueError):
            replay_grid_orders(checkpoint, paired_costs=True)
        for invalid in (None, True, -1, 79.49, float("nan"), float("inf"), 86400001):
            boot["elapsedMs"] = invalid
            with self.assertRaises(ValueError):
                replay_grid_orders(checkpoint, paired_costs=True)
        boot["elapsedMs"] = 80
        del rows[1]["evidence"]["order"]
        with self.assertRaises(ValueError):
            replay_grid_orders(checkpoint, paired_costs=True)

    def test_short_passes_raise_the_peak_saving_required(self):
        from reversal_lag import replay_grid_orders

        # cost2p8 delays the archive failure. The two successful audits
        # cannot necessarily share the required savings equally.
        rows = [{"id": f"audit-{i}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "evidence": {"order": ["archive", "boot"],
                              "archive": {"ok": i != 2, "elapsedMs": 2 if i == 2 else 0},
                              "boot": {"ok": True, "bootMs": ms, "elapsedMs": ms}}}
                for i, ms in enumerate((1, 21, 4))]
        checkpoint = {"schema": 1, "generation": 3, "lastSlot": 2, "receipts": rows}

        def for_boot_first(groups):
            return next(g for g in groups if "cost2p8" in g["settings"])

        report = replay_grid_orders(checkpoint, paired_costs=True)
        floors = for_boot_first(report["groups"])["pass_savings_needed"]
        # With startup floors alone, 8P >= 35 + max(0, P - 0.5).
        # The first pass needs at least P duration to save P.
        self.assertEqual(floors["target_25pct_mean_lower_us"], 4375)
        self.assertEqual(floors["target_25pct_peak_lower_us"], 4928)
        paired = for_boot_first(report["paired_costs"]["pass_savings_capacity"])
        # 28 vs 24 requires 10 ms. At most 1 can come from the first pass.
        self.assertEqual(paired["required_for_25pct_ms"], 10)
        self.assertEqual(paired["target_25pct_peak_lower_us"], 9000)
        del rows[1]["evidence"]["boot"]["elapsedMs"]
        with self.assertRaisesRegex(ValueError, "elapsedMs"):
            replay_grid_orders(checkpoint, paired_costs=True)
        self.assertEqual(for_boot_first(replay_grid_orders(checkpoint)["groups"])["pass_savings_needed"],
                         floors)

    def test_partial_startup_bound_never_excludes_a_feasible_completion(self):
        from fractions import Fraction
        from reversal_lag import preserved_startup_target

        # Two passes with startup floors of 1 and 2 ms. With full timings
        # the smaller saving capacity limits how evenly we can split the gap.
        for a, b, c, d in product((0, 1, 4), repeat=4):
            full = {(0, "archive"): a, (0, "boot"): b + 1,
                    (1, "archive"): c, (1, "boot"): d + 2}
            caps = [a + b, c + d]
            for penalty in (0, 1, 4):
                gap = Fraction(sum(full.values()), 4) + penalty
                possible = sum(caps) >= gap
                optimum = max(gap / 2, gap - min(caps))
                for mask in product((False, True), repeat=4):
                    known = {k: v for keep, (k, v) in zip(mask, full.items()) if keep}
                    logged = sum(known.get((i, check), i + 1 if check == "boot" else 0)
                                 for i in (0, 1) for check in ("archive", "boot"))
                    result = preserved_startup_target({0, 1}, Fraction(logged, 4) + penalty,
                                                      known, {0: 1, 1: 2})
                    if possible:
                        self.assertFalse(result["ruled_out"])
                        self.assertLessEqual(result["peak_saving_lower_us"], int(1000 * optimum))
                    if all(mask):
                        self.assertEqual(result["ruled_out"], not possible)
                        if possible:
                            self.assertEqual(result["peak_saving_lower_us"], int(1000 * optimum))

    def test_reordered_pass_cannot_spend_the_guest_startup_floor_twice(self):
        from reversal_lag import replay_grid_orders

        rows = [{"id": f"audit-{i}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "evidence": {"order": ["archive", "boot"],
                              "archive": {"ok": i != 2, "elapsedMs": 2 if i == 2 else 0},
                              "boot": {"ok": True, "bootMs": ms, "elapsedMs": ms}}}
                for i, ms in enumerate((1, 21, 4))]
        state = {"schema": 1, "generation": 3, "lastSlot": 2, "receipts": rows}

        def sensitivity():
            report = replay_grid_orders(state)
            trace = next(t for t in report["groups"] if "cost2p8" in t["settings"])
            return trace["preserved_startup_25pct"]

        # Ten ms needed, but only 0.5 ms per pass outside guest startup.
        self.assertEqual(sensitivity(), {"ruled_out": True, "peak_saving_lower_us": None})
        del rows[1]["evidence"]["boot"]["elapsedMs"]
        # At most 0.5 ms from the short pass. The other must save at
        # least (23.5 + 4*4 - 4*0.5)/3 ms, since it must still take 20.5.
        self.assertEqual(sensitivity(), {"ruled_out": False, "peak_saving_lower_us": 12500})
        with self.assertRaisesRegex(ValueError, "elapsedMs"):
            replay_grid_orders(state, paired_costs=True)
        rows[1]["evidence"]["boot"]["elapsedMs"] = 33
        self.assertEqual(sensitivity(), {"ruled_out": False, "peak_saving_lower_us": 12500})
        # A submicrosecond shortfall must survive rounding the gap for display.
        from decimal import Decimal
        rows[1]["evidence"]["boot"]["elapsedMs"] = Decimal("32.99999999")
        self.assertTrue(sensitivity()["ruled_out"])
        del rows[0]["evidence"]["order"]
        self.assertIsNone(sensitivity())

    def test_incomplete_passes_share_one_completion_budget(self):
        from decimal import Decimal
        from reversal_lag import replay_grid_orders

        # Only slots 1 and 2 change order. Both have missing durations.
        # The unchanged 24 ms plus two 1.5 ms startup floors require
        # at least 9 ms of additional logged work to save 25 percent:
        # 4*x >= 27 + x even if every extra millisecond disappears.
        rows = [{"id": f"audit-{i}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "evidence": {"order": ["archive", "boot"], "archive": {"ok": True},
                              "boot": {"ok": True, "bootMs": 2}}} for i in range(3)]
        rows[0]["evidence"] = {"order": ["boot", "archive"],
                               "archive": {"ok": True, "elapsedMs": 12},
                               "boot": {"ok": True, "elapsedMs": 12}}
        rows[0]["verifiedAt"] = "1970-01-01T12:00:00.000Z"
        rows[2]["verifiedAt"] = "1970-01-01T12:00:00.012Z"
        step = {"latencyMs": Decimal("1.0000001")}
        rows[1]["evidence"]["review"] = {"version": 1, "steps": [step]}
        state = {"schema": 1, "generation": 3, "lastSlot": 2, "receipts": rows}

        def sensitivity():
            groups = replay_grid_orders(state)["groups"]
            return next(g["preserved_startup_25pct"] for g in groups if "cost2p8" in g["settings"])

        # Less than 9 ms shared, even though each pass viewed separately
        # appears to have more than enough room to save 4.5 ms.
        self.assertEqual(sensitivity(), {"ruled_out": True, "peak_saving_lower_us": None})
        step["latencyMs"] = Decimal("0.9999999")
        self.assertEqual(sensitivity(), {"ruled_out": False, "peak_saving_lower_us": 4500})
        with self.assertRaisesRegex(ValueError, "elapsedMs"):
            replay_grid_orders(state, paired_costs=True)
        # Exhibit a feasible completion just inside the budget. With both
        # durations measured, the same lower bound must still hold.
        for row in rows[1:]:
            row["evidence"]["archive"]["elapsedMs"] = 4.5
            row["evidence"]["boot"]["elapsedMs"] = 1.5
        self.assertEqual(sensitivity(), {"ruled_out": False, "peak_saving_lower_us": 4500})
        for row in rows[1:]:
            del row["evidence"]["archive"]["elapsedMs"]
        # Earlier work can finish before the next slot opens.
        step["latencyMs"] = 2
        rows[0]["verifiedAt"] = "1970-01-01T06:00:00.000Z"
        self.assertFalse(sensitivity()["ruled_out"])

    def test_avoided_archive_and_reordered_pass_share_one_deadline(self):
        from decimal import Decimal
        from reversal_lag import replay_grid_orders

        # Boot first skips waiting for the passing archive in slot 2.
        # The pass in slot 1 can also save its archive time. Each unknown
        # millisecond contributes 3/4 ms toward closing the 27/4 ms gap.
        rows = [{"id": f"audit-{i}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "evidence": {"order": ["archive", "boot"], "archive": {"ok": True},
                              "boot": {"ok": i != 2, "elapsedMs": 1.5}}} for i in range(3)]
        rows[0]["evidence"] = {"order": ["boot", "archive"],
                               "archive": {"ok": True, "elapsedMs": 12},
                               "boot": {"ok": True, "elapsedMs": 12}}
        rows[1]["evidence"]["boot"]["bootMs"] = 2
        rows[0]["verifiedAt"] = "1970-01-01T12:00:00.000Z"
        rows[2]["verifiedAt"] = "1970-01-01T12:00:00.012Z"
        step = {"latencyMs": Decimal("1.0000001")}
        rows[2]["evidence"]["review"] = {"version": 1, "steps": [step]}
        state = {"schema": 1, "generation": 3, "lastSlot": 2, "receipts": rows}

        def sensitivity():
            groups = replay_grid_orders(state)["groups"]
            return next(g["preserved_startup_25pct"] for g in groups if "cost2p8" in g["settings"])

        # The two archives together have strictly less than 9 ms available.
        self.assertEqual(sensitivity(), {"ruled_out": True, "peak_saving_lower_us": None})
        with self.assertRaisesRegex(ValueError, "elapsedMs"):
            replay_grid_orders(state, paired_costs=True)
        # Moving the first completion earlier gives slot 1 separate time.
        # Leave only 8.5 ms in slot 2, so it still needs pass savings.
        step["latencyMs"] = 3
        rows[0]["verifiedAt"] = "1970-01-01T06:00:00.000Z"
        self.assertFalse(sensitivity()["ruled_out"])
        rows[0]["verifiedAt"] = "1970-01-01T12:00:00.000Z"
        # A 4 ms pass saving and a 5 ms avoided archive now suffice.
        step["latencyMs"] = Decimal("0.9999999")
        rows[2]["evidence"]["archive"]["elapsedMs"] = 5
        self.assertEqual(sensitivity(), {"ruled_out": False, "peak_saving_lower_us": 4000})
        rows[1]["evidence"]["archive"]["elapsedMs"] = 4
        self.assertEqual(sensitivity(), {"ruled_out": False, "peak_saving_lower_us": 4000})

    def test_paired_savings_capacity_depends_on_which_passes_change(self):
        from decimal import Decimal
        from reversal_lag import replay_grid_orders

        # The two settings delay the same archive failure by 8 ms but
        # can recover time on different sets of successful audits.
        rows = [{"id": f"audit-{i}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "evidence": {"order": ["archive", "boot"],
                              "archive": {"ok": i != 16, "elapsedMs": 2 if i != 16 else 8},
                              "boot": {"ok": True, "elapsedMs": 8}}} for i in range(17)]

        def bounds():
            checkpoint = {"schema": 1, "generation": len(rows),
                          "lastSlot": len(rows) - 1, "receipts": rows}
            costs = replay_grid_orders(checkpoint, paired_costs=True)["paired_costs"]
            self.assertTrue(any({"cost16p1", "cost2p8"} <= set(g["settings"]) for g in costs["groups"]))
            return {name: trace for trace in costs["pass_savings_capacity"]
                    for name in trace["settings"]}

        result = bounds()
        self.assertEqual(len(result), 20)
        # Recorded 168, fixed replay 176. Reaching 126 requires saving 50.
        self.assertEqual(result["cost16p1"]["required_for_25pct_ms"], 50)
        self.assertEqual(result["cost16p1"]["reordered_pass_ms"], 30)
        self.assertIsNone(result["cost16p1"]["minimum_passes"])
        self.assertIsNone(result["cost16p1"]["target_25pct_peak_lower_us"])
        self.assertEqual(result["cost2p8"]["reordered_pass_ms"], 160)
        self.assertEqual(result["cost2p8"]["minimum_passes"], 5)
        # A tiny extra failure penalty breaks an exact five pass tie.
        rows[-1]["evidence"]["boot"]["elapsedMs"] = Decimal("8.000000000000000001")
        self.assertEqual(bounds()["cost2p8"]["minimum_passes"], 6)
        # Concentrating the same 160 ms on a single changed pass allows
        # one saving to suffice. A zero baseline has no percentage target.
        for row in rows[:-1]:
            for name in ("archive", "boot"):
                row["evidence"][name]["elapsedMs"] = 0
        rows[14]["evidence"]["archive"]["elapsedMs"] = 160
        self.assertEqual(bounds()["cost16p1"]["minimum_passes"], 1)
        rows[14]["evidence"]["archive"]["elapsedMs"] = 0
        rows[-1]["evidence"]["archive"]["elapsedMs"] = 0
        self.assertIsNone(bounds()["cost16p1"]["required_for_25pct_ms"])
        self.assertIsNone(bounds()["cost16p1"]["minimum_passes"])
        # Reporting a boot failure before a 12 ms passing archive can
        # suffice without any extra savings on successful audits.
        rows[-1]["evidence"]["archive"]["ok"] = True
        rows[-1]["evidence"]["archive"]["elapsedMs"] = 12
        rows[-1]["evidence"]["boot"]["ok"] = False
        self.assertEqual(bounds()["cost16p1"]["minimum_passes"], 0)
        self.assertEqual(bounds()["cost16p1"]["target_25pct_peak_lower_us"], 0)

    def test_pooled_baselines_can_switch_between_elapsed_and_v1(self):
        from reversal_lag import replay_grid_orders

        rows = [probe_row(i) for i in range(3)]
        for row, name, error in ((rows[0], "archive", "Archive verification failed"),
                                 (rows[1], "boot", "Guest boot verification failed")):
            row["evidence"][name] = dict(ok=False, elapsedMs=1, error=error)
            row["evidence"]["passed"] = False
        rows[0]["evidence"]["boot"]["elapsedMs"] = 11
        rows[1]["evidence"]["archive"]["elapsedMs"] = 3
        state = dict(schema=1, generation=3, lastSlot=2, receipts=rows)
        for mode, extra in (("failure_pairs", 0), ("paired_costs", 2)):
            result = replay_grid_orders(state, **{mode: True})[mode]
            # One policy must cover both failures. Choosing separately
            # per receipt would produce an impossible 2 ms baseline.
            self.assertEqual(result["best_baselines"], dict(
                elapsed=["legacy4"], v1=["cold64", "raw64"]))
            self.assertEqual(result["baseline_totals"]["legacy4"]["elapsed_ms"], 5 + extra)
            self.assertEqual(result["baseline_totals"]["cold64"]["elapsed_ms"], 13 + extra)
            boot = next(g for g in result["groups"] if "cost2p8" in g["settings"])
            self.assertEqual(boot["versus_best_baselines"], dict(elapsed_delta_ms=8, v1_delta_ms=0))
        del rows[1]["evidence"]["archive"]["elapsedMs"]
        with self.assertRaisesRegex(ValueError, "archive elapsedMs"):
            replay_grid_orders(state, failure_pairs=True)

    def test_baseline_ranking_precedes_display_rounding(self):
        from reversal_lag import replay_grid_orders

        rows = [probe_row(1), probe_row(2)]
        rows[0]["evidence"].update(
            passed=False, archive=dict(ok=False, elapsedMs=1, error="Archive verification failed"),
            boot=dict(ok=False, elapsedMs=1.0000000000000002, error="Guest boot verification failed"))
        state = dict(schema=1, generation=2, lastSlot=2, receipts=rows)
        result = replay_grid_orders(state, paired_costs=True)["paired_costs"]
        self.assertEqual({t["elapsed_ms"] for t in result["baseline_totals"].values()}, {3.0})
        self.assertEqual(result["best_baselines"]["elapsed"], ["legacy4"])
        boot = next(g for g in result["groups"] if "cost2p8" in g["settings"])
        self.assertGreater(boot["versus_best_baselines"]["elapsed_delta_ms"], 0)

    def test_shared_prefix_excludes_impossible_baseline_loss(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [probe_row(i) for i in range(5, 69)]
        rows[32]["evidence"].update(passed=False, archive=dict(
            ok=False, elapsedMs=1, error="Archive verification failed"))
        rows[32]["evidence"]["boot"]["elapsedMs"] = 2
        rows[33]["evidence"].update(passed=False, boot=dict(
            ok=False, elapsedMs=3, error="Guest boot verification failed"))
        archive = rows[33]["evidence"]["archive"]
        archive["elapsedMs"] = 7

        def replay():
            raw = json.dumps(dict(schema=1, generation=68, lastSlot=68, receipts=rows)).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            group = next(g for g in report["failure_order_groups"] if "cost16p1" in g["settings"])
            self.assertIsNone(group["versus_cold64"])
            return group["shared_history_delta"]["cold64"]

        # If cold64 checks archive first at 37, it must do so at 38.
        # The first loss alone (+5 v1, +2 measured) is impossible.
        result = replay()
        self.assertEqual(result["v1_ms"], [-24, 0])
        self.assertEqual(result["fixed_duration_us"], [-7000, 0])
        archive["elapsedMs"] = 1
        self.assertEqual(replay()["fixed_duration_us"], [-1000, 1000])
        del rows[33]["evidence"]["boot"]["elapsedMs"]
        partial = replay()
        self.assertIsNone(partial["fixed_duration_us"])
        self.assertEqual(partial["missing_pair_slots"], [38])
        self.assertEqual(partial["delta_only"], dict(bounds_us=[-1000, 1000], missing=[]))

        # Each failed check's own duration cancels from the difference.
        # Retain the common prefix constraint even with no complete pair.
        del rows[32]["evidence"]["archive"]["elapsedMs"]
        archive["elapsedMs"] = 7
        partial = replay()
        self.assertEqual(partial["missing_pair_slots"], [37, 38])
        self.assertEqual(partial["delta_only"], dict(bounds_us=[-7000, 0], missing=[]))
        self.assertEqual(partial["v1_ms"], [-24, 0])
        from reversal_lag import replay_grid_orders
        state = dict(schema=1, generation=68, lastSlot=68, receipts=rows)
        with self.assertRaisesRegex(ValueError, "elapsedMs"):
            replay_grid_orders(state, failure_pairs=True)

        # Removing the successful check matters. Guest startup cannot
        # stand in for elapsed time. Joint failures require both terms.
        del rows[32]["evidence"]["boot"]["elapsedMs"]
        del archive["elapsedMs"]
        needed = [dict(id="audit-37", field="bootElapsedMs"),
                  dict(id="audit-38", field="archiveElapsedMs")]
        self.assertEqual(replay()["delta_only"], dict(bounds_us=None, missing=needed))
        rows[33]["evidence"]["archive"] = dict(ok=False, error="Archive verification failed")
        needed.append(dict(id="audit-38", field="bootElapsedMs"))
        self.assertEqual(replay()["delta_only"], dict(bounds_us=None, missing=needed))

    def test_history_target_needs_every_trace_and_preserves_equality(self):
        from fractions import Fraction
        from reversal_lag import _history_target

        strict = dict(delta_ms="-1/3", exclusive=True)
        closed = dict(delta_ms="-1/3", exclusive=False)
        # Bound C >= 1. Even one closed endpoint permits exact equality.
        self.assertEqual(_history_target([strict, closed], Fraction(1)), dict(
            trace_count=2, excluded_count=1, gap_lower_ms="0", exclusive=False))
        self.assertEqual(_history_target([strict, None], Fraction(1)), dict(
            trace_count=2, excluded_count=1, gap_lower_ms=None, exclusive=None))

    def test_partial_history_bounds_preserve_open_and_closed_endpoints(self):
        from reversal_lag import _shared_history_best

        # Candidate pays archive on both boot failures. Depending on
        # the prefix, only the first or second archive affects the gap.
        traces = [({"cold64": {2}}, {}), ({"cold64": {1}}, {})]
        outcomes = {1: (True, False), 2: (True, False)}

        def partial(known, clock):
            best = _shared_history_best(traces, {1, 2}, outcomes, known, {}, clock)
            self.assertIsNone(best["delta_only_us"])
            return best["partial_bounds_ms"]

        clock = [(1, 0, 5), (2, 5, 5)]
        self.assertEqual(partial({}, clock), dict(
            lower=dict(value="0", exclusive=False), upper=dict(value="5", exclusive=True)))
        # One history actually reaches 5. The union includes it.
        self.assertEqual(partial({(2, "archive"): 5}, [(1, 0, 5), (2, 0, None)])["upper"],
                         dict(value="5", exclusive=False))
        self.assertIsNone(partial({}, [(1, 0, 5)])["upper"])

    def test_required_prefix_matches_exhaustive_overlapping_windows(self):
        from itertools import combinations, product
        from reversal_lag import _prefix_requirements

        # A first observed archive failure lowers the threshold from 19
        # to 14 as the oldest hidden audit leaves the 64 row window.
        decisions = {6: [(19, "cold64", 58)], 5: [(14, "cold64", 59)]}
        groups, longest = {}, {}
        for history in product(((0, 0), (1, 0), (0, 1), (1, 1)), repeat=6):
            rows = {}
            for n in decisions:
                a, b = map(sum, zip(*history[:n]))
                rows[n] = (5 * a - 24 * b, a, b)
            trace = frozenset(slot for n, tests in decisions.items()
                              for threshold, _, slot in tests if rows[n][0] >= threshold)
            groups.setdefault(trace, []).append(rows)
            passes = next((i for i, pair in enumerate(history) if any(pair)), 6)
            longest[trace] = max(longest.get(trace, 0), passes)

        # Check every reachable decision pattern and unions of patterns.
        for size in range(1, len(groups) + 1):
            for subset in combinations(groups, size):
                expected = []
                for n in sorted(decisions):
                    points = [row[n] for key in subset for row in groups[key]]
                    margins, archive, boot = zip(*points)
                    if min(margins) == -24 * n and max(margins) == 5 * n:
                        continue
                    expected.append(dict(
                        newest_missing=n, margin_min=min(margins), margin_max=max(margins),
                        min_archive_failures=min(archive), max_archive_failures=max(archive),
                        min_boot_failures=min(boot), max_boot_failures=max(boot)))
                traces = [{"cold64": key} for key in subset]
                requirements = _prefix_requirements(decisions, traces)
                self.assertEqual(requirements.get("required_prefix", []), expected, subset)
                limit = max(longest[key] for key in subset)
                self.assertEqual(requirements.get("passes_to_exclude"),
                                 limit + 1 if limit < 6 else None, subset)

    def test_required_prefix_propagates_longer_window_back_to_shorter(self):
        from reversal_lag import _prefix_requirements

        # At least 3 archive failures and no boot failures in 4 rows,
        # but fewer than 3 archive failures in the newest 3.
        decisions = {3: [(14, "cold64", 10)], 4: [(14, "raw64", 9)]}
        bounds = _prefix_requirements(decisions, [{"cold64": set(), "raw64": {9}}])
        self.assertEqual(bounds["passes_to_exclude"], 2)
        result = bounds["required_prefix"]
        self.assertEqual([(r["margin_min"], r["margin_max"]) for r in result],
                         [(10, 10), (15, 15)])

    def test_required_prefix_keeps_unbounded_and_boot_first_traces(self):
        from fractions import Fraction
        from reversal_lag import _history_target

        # Only the last trace is excluded. In one surviving trace
        # the floor is unknown. The other exactly ties the target.
        traces = [({"cold64": set()}, {}), ({"cold64": {40}}, {}),
                  ({"cold64": {40, 41}}, {})]
        decisions = {4: [(-23, "cold64", 40), (-18, "cold64", 41)]}
        floors = [None, dict(delta_ms="-1", exclusive=False),
                  dict(delta_ms="-1", exclusive=True)]
        target = _history_target(floors, Fraction(3), traces=traces, decisions=decisions)
        # Boot first at 41 means margin <= -19. A single joint
        # failure satisfies that bound at equality.
        self.assertEqual(target["required_prefix"], [dict(
            newest_missing=4, margin_min=-96, margin_max=-19,
            min_archive_failures=0, max_archive_failures=4,
            min_boot_failures=1, max_boot_failures=4)])

    def test_target_limits_added_time_even_when_saving_is_known(self):
        from fractions import Fraction
        from reversal_lag import _shared_history_best

        # The first row costs 9 ms in either order. Both checks fail
        # on the second row. Candidate pays x, comparator pays 7.
        # 9 + x <= 3/4 * 16 permits exactly 3 ms of added work.
        def target(x=None):
            known = {(1, "archive"): 5, (1, "boot"): 4, (2, "boot"): 7}
            if x is not None:
                known[2, "archive"] = x
            best = _shared_history_best(
                [({"cold64": set()}, {})], {2}, {1: (True, True), 2: (False, False)},
                known, {}, (), scored=[1, 2])
            return best["target"]

        self.assertEqual(target()["required_durations"], [dict(
            id="audit-2", field="archiveElapsedMs", maximum_ms="3", exclusive=False)])
        self.assertEqual(target(3)["excluded_count"], 0)
        self.assertEqual(target(Fraction(30001, 10000))["excluded_count"], 1)

    def test_target_ceiling_only_weights_work_above_startup_floor(self):
        from reversal_lag import _shared_history_best

        # Boot startup accounts for 2 of the 11 ms candidate floor.
        # The 16 ms baseline permits one more ms, giving 3 ms total.
        best = _shared_history_best(
            [({"cold64": {2}}, {})], set(), {1: (True, True), 2: (False, False)},
            {(1, "archive"): 5, (1, "boot"): 4, (2, "archive"): 7},
            {2: 2}, (), scored=[1, 2])
        self.assertEqual(best["target"]["required_durations"], [dict(
            id="audit-2", field="bootElapsedMs", maximum_ms="3", exclusive=False)])

    def test_target_ceiling_shares_deadline_and_respects_alternatives(self):
        from reversal_lag import _history_target

        # x + y < 10 and 3 + 4x/3 <= y require x < 3.
        x, y = (2, "archive", 1), (2, "boot", -1)
        joint = {"cold64": (0, [x, y])}
        known = {"cold64": (-7, [x]), "raw64": (-8, [x])}

        def ceilings(*histories):
            result = _history_target([None] * len(histories), 9, histories=histories,
                                     startup={}, timeline=[(2, 0, 10)])
            return [b for b in result.get("required_durations", []) if "maximum_ms" in b]

        edge = dict(id="audit-2", field="archiveElapsedMs", maximum_ms="3")
        self.assertEqual(ceilings(joint), [dict(edge, exclusive=True)])
        self.assertEqual(ceilings(known, joint), [dict(edge, exclusive=False)])
        self.assertEqual(ceilings(joint, {"cold64": (-7, [])}), [])
        self.assertEqual(ceilings(known, {"cold64": (-8, [x])}),
                         [dict(edge, maximum_ms="15/4", exclusive=False)])

    def test_target_minima_intersect_fields_across_histories(self):
        from fractions import Fraction
        from reversal_lag import _target_duration_bounds

        x, y = (1, "archive", -1), (2, "boot", -1)
        # At C >= 9, each comparator needs at least 3 ms of net
        # savings. The first history requires x >= 5 and x > 5
        # because the second saving must finish before 2 ms.
        first = {"cold64": (2, [x]), "raw64": (4, [x, y])}
        second = {"cold64": (2, [x])}
        clock = [(1, 0, None), (2, 20, 2)]

        def minima(*histories):
            return _target_duration_bounds(histories, Fraction(9), {}, clock)

        self.assertEqual(minima(first), [dict(
            id="audit-1", field="archiveElapsedMs", minimum_ms="5", exclusive=True)])
        self.assertEqual(minima(first, second), [dict(
            id="audit-1", field="archiveElapsedMs", minimum_ms="5", exclusive=False)])
        self.assertEqual(minima(first, {"cold64": (-3, [])}), [])
        self.assertEqual(minima({"cold64": (2, [x, y])}, {"raw64": (0, [x])}),
                         [dict(id="audit-1", field="archiveElapsedMs",
                               minimum_ms="3", exclusive=False)])

    def test_target_requires_evidence_in_evicted_suffix(self):
        import json
        from reversal_lag import replay_timing_files

        # One archive failure leaves the scored window but remains
        # in context. The next four failures affect only boot.
        rows = [probe_row(i) for i in range(8, 72)]
        for i in (31, 53, 55, 57, 58):
            e = rows[i]["evidence"]
            e["passed"] = False
            if i == 31:
                e["archive"] = dict(ok=False, error="Archive verification failed")
            else:
                e["boot"] = dict(ok=False, error="Guest boot verification failed")
                del e["archive"]["elapsedMs"]

        def replay(passes=0):
            raw = json.dumps(dict(schema=1, generation=71, lastSlot=71, receipts=rows)).encode()
            earlier = []
            if passes:
                prefix = [probe_row(i) for i in range(8 - passes, 8)]
                earlier.append(json.dumps(dict(
                    schema=1, generation=71 - passes, lastSlot=71 - passes,
                    receipts=prefix + rows[:-passes])).encode())
            report = replay_timing_files(raw, [], bounds_only=True,
                                         earlier_checkpoints=earlier,
                                         baseline_context_only=bool(passes))
            group, = report["failure_order_groups"]
            return group["target_25pct_vs_best_baseline"]

        target = replay()
        self.assertIsNone(target["ruled_out"])
        history = target["shared_history"]
        self.assertEqual((history["trace_count"], history["excluded_count"]), (4, 2))
        self.assertEqual(history["passes_to_exclude"], 5)
        # With seven hidden rows, 5A - 24B >= 14 requires A >= 3 and B = 0.
        self.assertEqual(history["required_prefix"], [dict(
            newest_missing=7, margin_min=15, margin_max=35,
            min_archive_failures=3, max_archive_failures=7,
            min_boot_failures=0, max_boot_failures=0)])
        partial = replay(4)
        self.assertIsNone(partial["ruled_out"])
        self.assertEqual(partial["shared_history"]["passes_to_exclude"], 1)
        self.assertTrue(replay(5)["ruled_out"])
        # 28 successful pairs cost 56 ms. Both remaining histories
        # need the same avoided archive, even without a deadline.
        self.assertEqual(history["required_durations"], [dict(
            id="audit-61", field="archiveElapsedMs", minimum_ms="56/3", exclusive=False)])
        rows[32]["evidence"]["archive"]["elapsedMs"] = 2
        archive = rows[53]["evidence"]["archive"]
        archive["elapsedMs"] = 19
        self.assertIsNone(replay()["ruled_out"])  # 57 vs 76 ms reaches equality.
        archive["elapsedMs"] = 18.9999
        ruled = replay()
        self.assertNotIn("required_durations", ruled["shared_history"])
        self.assertTrue(ruled["ruled_out"])
        self.assertNotIn("required_prefix", ruled["shared_history"])

    def test_fastest_baseline_requires_one_shared_prefix(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [probe_row(i) for i in range(7, 71)]
        for i in (32, 54, 56, 58, 59):
            evidence = rows[i]["evidence"]
            evidence["passed"] = False
            if i == 32:
                evidence["archive"] = dict(ok=False, error="Archive verification failed")
                evidence["boot"]["elapsedMs"] = 3
            else:
                evidence["boot"] = dict(ok=False, error="Guest boot verification failed")
                evidence["archive"]["elapsedMs"] = 7

        def replay():
            raw = json.dumps(dict(schema=1, generation=70, lastSlot=70, receipts=rows)).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            group, = report["failure_order_groups"]
            return group

        group = replay()
        # The most favorable cold64 and raw64 decisions cannot coexist.
        # Separate comparisons permit a 24 ms saving. With one common
        # prefix the largest possible saving is 19 ms.
        separate = group["shared_history_delta"]
        self.assertEqual(separate["cold64"]["v1_ms"], [-24, 0])
        self.assertEqual(separate["raw64"]["v1_ms"], [-43, 5])
        self.assertEqual(group["shared_history_best"], dict(
            trace_count=6, v1_ms=[-19, 5], delta_only_us=[-4000, 3000]))
        # The candidate costs at least 57 ms. At most 4 ms can be
        # saved against the fastest baseline. Legacy alone allows
        # the target, but no shared prefix permits it.
        target = group["target_25pct_vs_best_baseline"]
        self.assertTrue(target["ruled_out"])
        self.assertEqual(target["witnesses"], [])
        self.assertEqual(target["shared_history"], dict(
            trace_count=6, excluded_count=6, gap_lower_ms="45/4", exclusive=False))

        # A 19 ms saving against a 76 ms baseline reaches exactly
        # 25%. A submicrosecond decrease rules it out again.
        first_archive = rows[54]["evidence"]["archive"]
        first_archive["elapsedMs"] = 22
        edge = replay()["target_25pct_vs_best_baseline"]
        self.assertIsNone(edge["ruled_out"])
        self.assertEqual(edge["shared_history"]["gap_lower_ms"], "0")
        self.assertEqual(edge["shared_history"]["excluded_count"], 3)
        first_archive["elapsedMs"] = 21.9999
        narrow = replay()["target_25pct_vs_best_baseline"]
        self.assertTrue(narrow["ruled_out"])
        self.assertEqual(narrow["shared_history"]["gap_lower_ms"], "3/40000")
        first_archive["elapsedMs"] = 7

        # Even if all three later archives are free, legacy4 cannot
        # be faster than both 64 event rules in any common history.
        for i in (56, 58, 59):
            del rows[i]["evidence"]["archive"]["elapsedMs"]
        self.assertEqual(replay()["shared_history_best"], group["shared_history_best"])

        # Equality also suffices. A tiny loss of dominance in one
        # history must restore the request, before display rounding.
        rows[32]["evidence"]["boot"]["elapsedMs"] = 7
        self.assertEqual(replay()["shared_history_best"]["delta_only_us"], [0, 7000])
        rows[32]["evidence"]["boot"]["elapsedMs"] = 7.0001
        unresolved = replay()["shared_history_best"]
        self.assertIsNone(unresolved["delta_only_us"])
        self.assertEqual(unresolved["missing"], [
            dict(id=f"audit-{slot}", field="archiveElapsedMs") for slot in (63, 65, 66)])
        self.assertEqual(unresolved["v1_ms"], [-19, 5])
        # Missing durations cannot reverse the sign in any shared
        # history, even though the exact delta is still unknown.
        self.assertEqual(unresolved["partial_bounds_ms"], dict(
            lower=dict(value="0", exclusive=False),
            upper=dict(value="70001/10000", exclusive=False)))

        del rows[32]["evidence"]["boot"]["elapsedMs"]
        missing = replay()["shared_history_best"]
        self.assertIsNone(missing["delta_only_us"])
        self.assertIn(dict(id="audit-39", field="bootElapsedMs"), missing["missing"])
        self.assertEqual(missing["trace_count"], 6)

    def test_delta_bounds_match_all_prefixes_as_hidden_history_expires(self):
        from reversal_lag import _joint_baseline_traces, baseline_failure_orders, shared_history_delta

        slots = list(range(9, 137, 2))
        outcomes = [(True, True)] * 64
        failures = (32, 59, 60, 61, 62, 63)
        for i in failures:
            outcomes[i] = (False, i != 62)
        outcomes[63] = (True, False)
        durations = {(slots[i], c): value for i in failures
                     for c, value in (("archive", 2), ("boot", 7))}
        candidate = {slots[i] for i in failures if i % 2}
        names = ("cold64", "raw64")
        traces = {}
        rules = {}
        for name in names:
            orders = baseline_failure_orders(slots, outcomes, 32, 4, name)
            rules[name] = orders
            report = shared_history_delta(slots, outcomes, 4, name, orders, candidate, durations)
            values = []
            for prefix in product(list(product((True, False), repeat=2)), repeat=4):
                initial = [(False, True)] * 23 if name == "raw64" else []
                history = initial + list(prefix)
                decisions = []
                delta = [0, 0]
                for i in failures:
                    recent = (history + outcomes[:i])[-64:]
                    first = 5 * (1 + sum(not a for a, _ in recent)) >= 24 * (1 + sum(not b for _, b in recent))
                    if first:
                        decisions.append(slots[i])
                    sign = int(slots[i] in candidate) - int(first)
                    a, b = outcomes[i]
                    delta[0] += sign * (24 * (not b) - 5 * (not a))
                    delta[1] += sign * (2000 * (not b) - 7000 * (not a))
                values.append(delta)
                traces.setdefault(prefix, []).append(tuple(decisions))
            for key, totals in zip(("v1_ms", "fixed_duration_us"), zip(*values)):
                self.assertEqual(report[key], [min(totals), max(totals)])

            # Drop only the failed check on each exclusive failure.
            # All 256 prefix completions must still give the same extrema.
            sparse = {(slots[i], check): durations[slots[i], check]
                      for i in failures for check, other_ok in
                      (("archive", outcomes[i][1]), ("boot", outcomes[i][0])) if not other_ok}
            partial = shared_history_delta(slots, outcomes, 4, name, orders, candidate, sparse)
            self.assertIsNone(partial["fixed_duration_us"])
            self.assertEqual(partial["delta_only"], dict(
                bounds_us=report["fixed_duration_us"], missing=[]))
            self.assertEqual(partial["v1_ms"], report["v1_ms"])

        # Both rules must see the same suffix, even as it expires.
        expected = {tuple(trace) for trace in traces.values()}
        args = (slots, outcomes, 4, rules)
        actual = _joint_baseline_traces(*args, limit=len(expected))
        self.assertEqual({tuple(tuple(sorted(t[n])) for n in names) for t in actual}, expected)
        self.assertEqual(len(actual), len(expected))
        self.assertIsNone(_joint_baseline_traces(*args, limit=len(expected) - 1))

    def test_unknown_comparator_prevents_naming_a_best_baseline(self):
        from reversal_lag import replay_grid_orders

        rows = [probe_row(i) for i in range(5, 69)]
        rows[32]["evidence"].update(passed=False, archive=dict(
            ok=False, elapsedMs=1, error="Archive verification failed"))
        state = dict(schema=1, generation=68, lastSlot=68, receipts=rows)
        result = replay_grid_orders(state, paired_costs=True)["paired_costs"]
        self.assertIsNone(result["baseline_totals"]["cold64"])
        self.assertIsNotNone(result["baseline_totals"]["legacy4"])
        self.assertIsNone(result["best_baselines"])
        self.assertTrue(all(g["versus_best_baselines"] is None for g in result["groups"]))
        self.assertTrue(all(g["minimum_target_omissions_vs_best"] is None
                            for g in result["groups"]))

    def test_failure_pairs_keep_pass_history_and_match_full_deltas(self):
        from reversal_lag import replay_grid_orders

        # The 32 preceding passes force boot first for all twenty settings.
        # Deleting the passes before replay would change the initial choices.
        rows = [probe_row(i) for i in range(34)]
        state = {"schema": 1, "generation": len(rows), "lastSlot": 33, "receipts": rows}
        with self.assertRaisesRegex(ValueError, "no scored failures"):
            replay_grid_orders(state, failure_pairs=True)
        for row in rows[32:]:
            row["evidence"]["archive"] = {"ok": False, "error": "Archive verification failed",
                                           "elapsedMs": 3}
            row["evidence"]["passed"] = False
        rows[32]["evidence"]["boot"]["elapsedMs"] = 11
        rows[33]["evidence"]["boot"] = {"ok": False, "error": "Guest boot verification failed",
                                        "elapsedMs": 2}
        full = replay_grid_orders(state, paired_costs=True)["paired_costs"]
        for row in rows[:32]:
            for check in ("archive", "boot"):
                del row["evidence"][check]["elapsedMs"]
        with self.assertRaisesRegex(ValueError, "elapsedMs"):
            replay_grid_orders(state, paired_costs=True)
        report = replay_grid_orders(state, failure_pairs=True)
        self.assertNotIn("paired_costs", report)
        pairs = report["failure_pairs"]
        self.assertEqual(pairs["slots"], [32, 33])
        self.assertEqual(pairs["recorded"], {"elapsed_ms": 6, "v1_ms": 48})
        self.assertEqual(sum(len(group["settings"]) for group in pairs["groups"]), 20)
        for group, expected in zip(pairs["groups"], full["groups"], strict=True):
            self.assertEqual(group["elapsed_delta_ms"], 10)
            self.assertEqual(group["v1_delta_ms"], -14)
            for key in ("settings", "elapsed_delta_ms", "v1_delta_ms"):
                self.assertEqual(group[key], expected[key])
        with self.assertRaisesRegex(ValueError, "exclusive"):
            replay_grid_orders(state, paired_costs=True, failure_pairs=True)
        del rows[33]["evidence"]["order"]
        with self.assertRaisesRegex(ValueError, "order.*audit-33"):
            replay_grid_orders(state, failure_pairs=True)

    def test_failure_pair_cli_requires_both_timings_on_every_failure(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        rows = [probe_row(i) for i in range(3)]
        for row in rows:
            del row["evidence"]["archive"]["elapsedMs"], row["evidence"]["boot"]["elapsedMs"]
        for row in rows[1:]:
            row["evidence"]["archive"] = {"ok": False, "error": "Archive verification failed"}
            row["evidence"]["passed"] = False
        with TemporaryDirectory() as directory:
            path = Path(directory) / "checkpoint.json"
            other = Path(directory) / "timings.json"
            path.write_bytes(json.dumps({"schema": 1, "generation": 3, "lastSlot": 2,
                                         "receipts": rows}).encode())
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            timing = {"model": "full-check-elapsed-ms-v1", "checkpointSha256": digest,
                      "rows": [{"id": "audit-1", "archiveElapsedMs": 2, "bootElapsedMs": 7},
                               {"id": "audit-2", "bootElapsedMs": 3}]}
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                       "--checkpoint", str(path), "--failure-pairs", "--timings", str(other)]
            other.write_text(json.dumps(timing))
            result = subprocess.run(command, capture_output=True)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(result.stdout, b"")
            self.assertEqual(result.stderr, b"Missing archive elapsedMs at audit-2\n")
            timing["rows"][1]["archiveElapsedMs"] = 4
            other.write_text(json.dumps(timing))
            report = json.loads(subprocess.check_output(command))
            self.assertEqual(report["timing_source"]["checkpointSha256"], digest)
            self.assertEqual(report["failure_pairs"]["recorded"]["elapsed_ms"], 6)

    def test_timing_file_matches_embedded_grid_and_binds_original_bytes(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from reversal_lag import replay_grid_orders

        rows = [probe_row(i) for i in (1, 2)]
        rows[0]["evidence"]["archive"]["elapsedMs"] = 7
        rows[0]["evidence"]["boot"]["elapsedMs"] = 11
        rows[1]["evidence"]["archive"] = {"ok": False, "error": "Archive verification failed",
                                          "elapsedMs": 3}
        rows[1]["evidence"]["passed"] = False
        state = {"schema": 1, "generation": 2, "lastSlot": 2, "receipts": rows}
        expected = replay_grid_orders(state, paired_costs=True)
        del rows[0]["evidence"]["boot"]["elapsedMs"], rows[1]["evidence"]["archive"]["elapsedMs"]
        raw = json.dumps(state).encode() + b"\r\n"
        digest = hashlib.sha256(raw).hexdigest()
        timings = {"model": "full-check-elapsed-ms-v1", "checkpointSha256": digest, "rows": [
            {"id": "audit-2", "receiptIndex": 1, "archiveElapsedMs": 3},
            {"id": "audit-1", "checkpointSha256": digest, "fields": ["bootElapsedMs"], "bootElapsedMs": 11}]}
        data = json.dumps(timings).encode()
        with TemporaryDirectory() as directory:
            path = Path(directory) / "checkpoint.json"
            other = Path(directory) / "timings.json"
            path.write_bytes(raw)
            other.write_bytes(data)
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                       "--checkpoint", str(path), "--paired-costs", "--timings", str(other)]
            actual = json.loads(subprocess.check_output(command))
            timing_hash = hashlib.sha256(data).hexdigest()
            self.assertEqual(actual.pop("timing_source"), dict(
                checkpointSha256=digest, timingsSha256=timing_hash, splitPairs=[
                    dict(id="audit-1", archiveSourceSha256=digest, bootSourceSha256=timing_hash),
                    dict(id="audit-2", archiveSourceSha256=timing_hash, bootSourceSha256=digest)]))
            self.assertEqual(actual, json.loads(json.dumps(expected)))
            self.assertEqual(path.read_bytes(), raw)
            self.assertEqual(other.read_bytes(), data)
            self.assertEqual(actual["paired_costs"]["recorded"], {"elapsed_ms": 21, "v1_ms": 53})
            path.write_bytes(raw.rstrip())
            result = subprocess.run(command, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"digest mismatch", result.stderr)
            self.assertEqual(result.stdout, b"")

    def test_grid_combines_split_files_and_never_discards_earlier_evidence(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from reversal_lag import replay_grid_orders

        rows = [probe_row(1), probe_row(2)]
        rows[1]["evidence"].update(archive={"ok": False, "error": "Archive verification failed",
                                           "elapsedMs": 3}, passed=False)
        state = {"schema": 1, "generation": 2, "lastSlot": 2, "receipts": rows}
        expected = json.loads(json.dumps(replay_grid_orders(state, paired_costs=True)))
        for row in rows:
            for check in ("archive", "boot"):
                del row["evidence"][check]["elapsedMs"]
        raw = json.dumps(state).encode()
        digest = hashlib.sha256(raw).hexdigest()

        with TemporaryDirectory() as directory:
            root = Path(directory)
            snapshot = root / "checkpoint.json"
            snapshot.write_bytes(raw)

            def save(name, data, source=digest):
                path = root / name
                path.write_text(json.dumps({"model": "full-check-elapsed-ms-v1",
                                            "checkpointSha256": source, "rows": data}))
                return path

            def run(*paths):
                command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                           "--checkpoint", str(snapshot), "--paired-costs"]
                for path in paths:
                    command.extend(["--timings", str(path)])
                return subprocess.run(command, capture_output=True)

            archive = [{"id": "audit-2", "archiveElapsedMs": 3}, {"id": "audit-1", "archiveElapsedMs": 1}]
            boot = [{"id": "audit-1", "bootElapsedMs": 1}, {"id": "audit-2", "bootElapsedMs": 1}]
            a, b = save("archive", archive), save("boot", boot)
            full = save("full", [dict(row, bootElapsedMs=1) for row in archive])
            conflict = save("conflict", [dict(archive[0], archiveElapsedMs=4)])
            stale = save("stale", boot, "0" * 64)
            for paths, reason in (((conflict, full), b"Conflicting archive duration"),
                                  ((full, conflict), b"Conflicting archive duration"),
                                  ((stale, full), b"Checkpoint digest mismatch"),
                                  ((a, a), b"Missing or invalid boot elapsedMs"),
                                  ((b,), b"Missing or invalid archive elapsedMs")):
                with self.subTest(paths=paths):
                    result = run(*paths)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(reason, result.stderr)
                    self.assertEqual(result.stdout, b"")
            hashes = sorted(hashlib.sha256(p.read_bytes()).hexdigest() for p in (a, b))
            for paths in ((a, b), (b, a, b)):
                result = run(*paths)
                self.assertEqual(result.returncode, 0, result.stderr)
                report = json.loads(result.stdout)
                self.assertEqual(report.pop("timing_source"), dict(
                    checkpointSha256=digest, timingFileSha256s=hashes, splitPairs=[
                        dict(id=f"audit-{i}", archiveSourceSha256=hashlib.sha256(a.read_bytes()).hexdigest(),
                             bootSourceSha256=hashlib.sha256(b.read_bytes()).hexdigest()) for i in (1, 2)]))
                self.assertEqual(report, expected)
            self.assertEqual(snapshot.read_bytes(), raw)

    def test_split_pairs_follow_receipt_across_snapshot_indices(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_files

        def sha(raw):
            return hashlib.sha256(raw).hexdigest()

        def snapshot(generation):
            rows = [probe_row(i) for i in range(generation - 63, generation + 1)]
            for check in ("archive", "boot"):
                del rows[34 - (generation - 63)]["evidence"][check]["elapsedMs"]
            return json.dumps(dict(schema=1, generation=generation, lastSlot=generation, receipts=rows)).encode()

        def file(snapshot, index, **fields):
            row = dict(id="audit-34", receiptIndex=index, **fields)
            return json.dumps(dict(model="full-check-elapsed-ms-v1", checkpointSha256=sha(snapshot),
                                   rows=[row])).encode()

        old, current = snapshot(64), snapshot(65)
        archive = file(old, 33, archiveElapsedMs=0)
        redundant = file(current, 32, archiveElapsedMs=0)
        boot = file(current, 32, bootElapsedMs=2)
        both = file(old, 33, archiveElapsedMs=0, bootElapsedMs=2)

        def run(*parts):
            return replay_timing_files(current, parts, earlier_checkpoints=[old])

        direct = run(both)
        self.assertNotIn("splitPairs", direct.pop("timing_source"))
        for parts in ((boot, redundant, archive), (archive, boot, archive, redundant)):
            joined = run(*parts)
            self.assertEqual(joined.pop("timing_source")["splitPairs"], [
                dict(id="audit-34", archiveSourceSha256=min(sha(archive), sha(redundant)),
                     bootSourceSha256=sha(boot))])
            self.assertEqual(joined, direct)
            for files in ((*parts, both), (both, *parts)):
                complete = run(*files)
                self.assertNotIn("splitPairs", complete.pop("timing_source"))
                self.assertEqual(complete, direct)

    def test_overlap_preserves_exact_review_numbers_and_hashes(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_files

        def snapshot(n, latency="1", cost="0"):
            rows = [probe_row(i) for i in range(n - 63, n + 1)]
            row = rows[34 - (n - 63)]
            field_order(row, "boot", "canary", candidate=0)
            steps = row["evidence"]["review"]["steps"]
            steps[-1]["latencyMs"] = 1
            link_steps(steps)
            steps[-1].update(latencyMs="latency", costUsd="cost")
            raw = json.dumps(dict(schema=1, generation=n, lastSlot=n, receipts=rows))
            return raw.replace('"latency"', latency).replace('"cost"', cost).encode()

        def replay(old, current):
            report = replay_timing_files(current, [], earlier_checkpoints=[old], baseline_context_only=True)
            source = report.pop("timing_source")
            self.assertEqual(source["checkpointSha256"], hashlib.sha256(current).hexdigest())
            self.assertEqual(source["earlierCheckpointSha256s"], [hashlib.sha256(old).hexdigest()])
            return report

        old, current = snapshot(64), snapshot(65)
        reference = replay(old, current)
        for latency, cost in (("1.0", "0"), ("1", "0.0"), ("10e-1", "0e2")):
            self.assertEqual(replay(snapshot(64, latency, cost), current), reference)
            self.assertEqual(replay(old, snapshot(65, latency, cost)), reference)
        for latency, cost in (("true", "0"), ("1", "false"), ("1", "1e-400"),
                              ("1.00000000000000001", "0"), ("2", "0")):
            with self.subTest(latency=latency, cost=cost), self.assertRaises(ValueError):
                replay(snapshot(64, latency, cost), current)

    def test_deadline_conflict_distinguishes_contributors_from_single_explanations(self):
        import hashlib
        import json
        from reversal_lag import TimingConflict, replay_timing_files

        first, last = probe_row(1), probe_row(2)
        del first["evidence"]["archive"]["elapsedMs"]
        del last["evidence"]["boot"]["elapsedMs"]
        last["verifiedAt"] = "1970-01-01T12:00:00.003Z"

        def replay(archive_ms, boot_ms):
            snapshot = json.dumps(dict(schema=1, generation=2, lastSlot=2, receipts=[first, last])).encode()
            claims = [dict(id="audit-1", archiveElapsedMs=archive_ms),
                      dict(id="audit-2", bootElapsedMs=boot_ms)]
            reply = json.dumps(dict(model="full-check-elapsed-ms-v1", rows=claims,
                                    checkpointSha256=hashlib.sha256(snapshot).hexdigest())).encode()
            return replay_timing_files(snapshot, [reply])

        def conflict(boot_ms):
            with self.assertRaises(TimingConflict) as exc:
                replay(21_600_000, boot_ms)
            return str(exc.exception).split("Single measurements that could explain this deadline: ")[1]

        # Only 1 ms carries past noon. Removing that much still lands on
        # the excluded 4 ms endpoint. Boot has 2.5 ms above its floor.
        self.assertEqual(conflict(3), "boot at audit-2")
        with self.assertRaises(TimingConflict):
            replay(0, 3)
        replay(21_600_000, 0.5)
        self.assertEqual(conflict(2.999), "archive at audit-1, boot at audit-2")
        replay(0, 2.999)

        # A fractional carry above a recorded finish limits the archive
        # contribution further. Boot cannot fall below 2.5 ms here.
        first["verifiedAt"] = "1970-01-01T12:00:00.001Z"
        last["verifiedAt"] = "1970-01-01T12:00:00.004Z"
        last["evidence"]["boot"]["bootMs"] = 3
        with self.assertRaises(TimingConflict) as exc:
            replay(21_600_000.75, 3.25)
        self.assertIn("Single measurements that could explain this deadline: none", str(exc.exception))
        with self.assertRaises(TimingConflict):
            replay(21_600_000.75, 2.5)
        replay(0, 2.5)

    def test_sequential_conflict_traces_only_unabsorbed_timing_sources(self):
        import hashlib
        import json
        from reversal_lag import TimingConflict, replay_timing_files

        def sha(raw):
            return hashlib.sha256(raw).hexdigest()

        def reply(snapshot, slot, **fields):
            return json.dumps(dict(model="full-check-elapsed-ms-v1", checkpointSha256=sha(snapshot),
                                   rows=[dict(id=f"audit-{slot}", **fields)])).encode()

        rows = [probe_row(i) for i in range(1, 66)]
        for i, check in ((33, "archive"), (34, "archive"), (35, "boot")):
            del rows[i - 1]["evidence"][check]["elapsedMs"]
        rows[34]["verifiedAt"] = "1970-01-09T18:00:00.003Z"

        # The long archive and 1 ms boot carry 1 ms into slot 35.
        # A further 1 + 2 ms reaches its excluded completion endpoint.
        for anchored in (False, True):
            if anchored:
                rows[33]["verifiedAt"] = "1970-01-09T18:00:00.001Z"
            old = json.dumps(dict(schema=1, generation=64, lastSlot=64, receipts=rows[:-1])).encode()
            now = json.dumps(dict(schema=1, generation=65, lastSlot=65, receipts=rows[1:])).encode()
            idle = reply(old, 33, archiveElapsedMs=1)
            carried = reply(old, 34, archiveElapsedMs=21_600_000)
            agreement = reply(now, 34, archiveElapsedMs=21_600_000)
            boot = reply(now, 35, bootElapsedMs=2)
            sources = [idle, carried, agreement]
            for options in ({}, dict(bounds_only=True), dict(request_pairs=True)):
                with self.assertRaisesRegex(TimingConflict, "completion interval at audit-35") as exc:
                    replay_timing_files(now, sources + [boot], earlier_checkpoints=[old], **options)
                message = str(exc.exception)
                self.assertIn(f"boot at audit-35, timing row 0 of {sha(boot)}", message)
                self.assertNotIn(sha(idle), message)
                self.assertNotIn(sha(agreement), message)
                # An equally late recorded finish independently fixes the
                # next start even if the earlier archive claim is removed.
                if anchored:
                    self.assertNotIn(sha(carried), message)
                else:
                    self.assertIn(f"archive at audit-34, timing row 0 of {sha(carried)}", message)
                    self.assertIn(f"source index 33 in checkpoint {sha(old)}", message)
                    self.assertIn(f"target index 32 in checkpoint {sha(now)}", message)
            replay_timing_files(now, sources + [reply(now, 35, bootElapsedMs=1.999)],
                                earlier_checkpoints=[old])

        # A measured boot equal to its startup floor adds no delay.
        # Only the separately supplied archive can explain this overrun.
        row = probe_row(1)
        row["verifiedAt"] = "1970-01-01T06:00:00.001Z"
        for check in ("archive", "boot"):
            del row["evidence"][check]["elapsedMs"]
        snapshot = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
        floor = reply(snapshot, 1, bootElapsedMs=0.5)
        archive = reply(snapshot, 1, archiveElapsedMs=1.5)
        with self.assertRaisesRegex(TimingConflict, "completion interval at audit-1") as exc:
            replay_timing_files(snapshot, [floor, archive])
        self.assertIn(sha(archive), str(exc.exception))
        self.assertNotIn(sha(floor), str(exc.exception))

    def test_impossible_boot_identifies_first_timing_source_across_windows(self):
        import hashlib
        import json
        from reversal_lag import TimingConflict, replay_timing_files

        def sha(raw):
            return hashlib.sha256(raw).hexdigest()

        def reply(snapshot, index, elapsed):
            claims = [dict(id="audit-2", archiveElapsedMs=1),
                      dict(id="audit-34", receiptIndex=index, bootElapsedMs=elapsed)]
            return json.dumps(dict(model="full-check-elapsed-ms-v1",
                                   checkpointSha256=sha(snapshot), rows=claims)).encode()

        rows = [probe_row(i) for i in range(1, 66)]
        boot = rows[33]["evidence"]["boot"]
        del boot["elapsedMs"]
        boot["bootMs"] = 1200
        old = json.dumps(dict(schema=1, generation=64, lastSlot=64, receipts=rows[:-1])).encode()
        now = json.dumps(dict(schema=1, generation=65, lastSlot=65, receipts=rows[1:])).encode()
        first = reply(old, 33, 1199.49)
        same = reply(now, 32, 1199.49)
        for options in ({}, dict(bounds_only=True), dict(baseline_context_only=True)):
            with self.assertRaisesRegex(TimingConflict, "guest startup") as caught:
                replay_timing_files(now, [first, same], earlier_checkpoints=[old], **options)
            message = str(caught.exception)
            self.assertIn("audit-34", message)
            self.assertIn(f"timing row 1 of {sha(first)}", message)
            self.assertIn(f"source index 33 in checkpoint {sha(old)}", message)
            self.assertIn(f"target index 32 in checkpoint {sha(now)}", message)
            self.assertNotIn(sha(same), message)

        # Exactly the floor is possible because the guest clock rounds to ms.
        replay_timing_files(now, [reply(old, 33, 1199.5)], earlier_checkpoints=[old])
        with self.assertRaisesRegex(TimingConflict, "Conflicting boot duration"):
            replay_timing_files(now, [first, reply(now, 32, 1199.5)], earlier_checkpoints=[old])

    def test_overlap_compares_full_durations_by_exact_value(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_files

        def snapshot(g, check="archive", token="1"):
            rows = [probe_row(i) for i in range(g - 63, g + 1)]
            probe = rows[34 - (g - 63)]["evidence"][check]
            if token is None:
                del probe["elapsedMs"]
            else:
                probe["elapsedMs"] = "duration"
            raw = json.dumps(dict(schema=1, generation=g, lastSlot=g, receipts=rows))
            return raw.replace('"duration"', token or "null").encode()

        def replay(old, now):
            report = replay_timing_files(now, [], earlier_checkpoints=[old], baseline_context_only=True)
            source = report.pop("timing_source")
            self.assertEqual(source["checkpointSha256"], hashlib.sha256(now).hexdigest())
            self.assertEqual(source["earlierCheckpointSha256s"], [hashlib.sha256(old).hexdigest()])
            return report

        old, now = snapshot(64), snapshot(65)
        reference = replay(old, now)
        for check in ("archive", "boot"):
            for token in ("1.0", "10e-1"):
                with self.subTest(check=check, token=token):
                    self.assertEqual(replay(snapshot(64, check, token), now), reference)
                    self.assertEqual(replay(old, snapshot(65, check, token)), reference)
            # These differ even if a conversion to binary64 or a loose
            # boolean comparison would equate the two values.
            for token in ("1.0000000000000000001", "true", None):
                with self.subTest(check=check, token=token), self.assertRaisesRegex(
                        ValueError, "receipt mismatch at generation 34"):
                    replay(snapshot(64, check, token), now)

    def test_duration_conflict_names_both_sources_across_retention(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_files

        def sha(raw):
            return hashlib.sha256(raw).hexdigest()

        def reply(raw, *claims):
            return json.dumps(dict(model="full-check-elapsed-ms-v1",
                                   checkpointSha256=sha(raw), rows=claims)).encode()

        rows = [probe_row(i) for i in range(1, 66)]
        del rows[33]["evidence"]["archive"]["elapsedMs"]
        old = json.dumps(dict(schema=1, generation=64, lastSlot=64, receipts=rows[:-1])).encode()
        now = json.dumps(dict(schema=1, generation=65, lastSlot=65, receipts=rows[1:])).encode()
        first = reply(old, dict(id="audit-2", archiveElapsedMs=1),
                      dict(id="audit-34", receiptIndex=33, archiveElapsedMs=1))
        same = reply(now, dict(id="audit-34", receiptIndex=32, archiveElapsedMs=1))
        wrong = reply(now, dict(id="audit-34", receiptIndex=32, archiveElapsedMs=2))
        for sources in ([first, first, same, wrong], [wrong, first]):
            with self.assertRaisesRegex(ValueError, "Conflicting archive duration") as caught:
                replay_timing_files(now, sources, earlier_checkpoints=[old])
            message = str(caught.exception)
            self.assertIn(f"timing row 1 of {sha(first)}", message)
            self.assertIn(f"timing row 0 of {sha(wrong)}", message)
            self.assertIn(f"target index 32 in checkpoint {sha(now)}", message)
            self.assertNotIn(sha(same), message)

        bad = reply(now, dict(id="audit-34", archiveElapsedMs=2, bootElapsedMs=2))
        with self.assertRaisesRegex(ValueError, "Conflicting archive duration"):
            replay_timing_files(now, [same, bad])
        with self.assertRaisesRegex(ValueError, "embedded") as caught:
            replay_timing_files(now, [bad])
        self.assertIn(sha(bad), str(caught.exception))

    def test_grid_reuses_only_unchanged_receipts_at_the_same_generation(self):
        import hashlib
        import json
        from reversal_lag import replay_grid_orders, replay_timing_files

        def snapshot(generation, rows):
            return json.dumps({"schema": 1, "generation": generation, "lastSlot": generation,
                               "receipts": rows}).encode()

        def file(raw, *claims):
            return json.dumps({"model": "full-check-elapsed-ms-v1",
                               "checkpointSha256": hashlib.sha256(raw).hexdigest(),
                               "rows": claims}).encode()

        # The retained index changes from 33 to 32, but the generation
        # and the complete original receipt are identical.
        rows = [probe_row(i) for i in range(1, 66)]
        expected = replay_grid_orders(json.loads(snapshot(65, rows[1:])), paired_costs=True)
        del rows[33]["evidence"]["archive"]["elapsedMs"]
        del rows[33]["evidence"]["boot"]["elapsedMs"]
        old, current = snapshot(64, rows[:-1]), snapshot(65, rows[1:])
        claim = {"id": "audit-34", "receiptIndex": 33, "archiveElapsedMs": 1}
        archive = file(old, claim)
        boot = file(current, {"id": "audit-34", "receiptIndex": 32, "bootElapsedMs": 1})
        with self.assertRaisesRegex(ValueError, "Checkpoint digest mismatch"):
            replay_timing_files(current, [archive, boot])
        for sources in ([archive, boot], [boot, archive, archive]):
            report = replay_timing_files(current, sources, earlier_checkpoints=[old, old])
            provenance = report.pop("timing_source")
            self.assertEqual(provenance["earlierCheckpointSha256s"], [hashlib.sha256(old).hexdigest()])
            self.assertEqual(provenance["timingFileSha256s"],
                             sorted(hashlib.sha256(s).hexdigest() for s in (archive, boot)))
            self.assertEqual(report, expected)

        # A different, unmeasured row in the overlap still invalidates the join.
        rows[2]["evidence"]["boot"]["bootMs"] = 0
        fork = snapshot(64, rows[:-1])
        for source, files, reason in (
                (fork, [file(fork, claim), boot], "receipt mismatch"),
                (old, [file(old, dict(claim, receiptIndex=32)), boot], "Source mismatch"),
                (old, [file(old, claim, {"id": "audit-1", "archiveElapsedMs": 1}), boot], "evicted"),
                (old, [archive], "boot elapsedMs"),
                (old, [archive, boot, file(current, {"id": "audit-34", "archiveElapsedMs": 2})],
                 "Conflicting archive"),
                (old, [boot], "Unused earlier"),
                (old + b" ", [archive, boot], "Checkpoint digest mismatch"),
                (current, [boot], "earlier generation")):
            with self.subTest(reason=reason), self.assertRaisesRegex(ValueError, reason):
                replay_timing_files(current, files, earlier_checkpoints=[source])

        # Timing the first retained row must account for earlier work.
        # The evicted receipt completed at 12:00:00.002. A 3 ms archive
        # and 1 ms boot cannot both finish before 12:00:00.005.
        rows[0]["verifiedAt"] = "1970-01-01T12:00:00.002Z"
        rows[1]["verifiedAt"] = "1970-01-01T12:00:00.004Z"
        del rows[1]["evidence"]["archive"]["elapsedMs"]
        old, current = snapshot(64, rows[:-1]), snapshot(65, rows[1:])
        late = file(old, claim, {"id": "audit-2", "archiveElapsedMs": 3})
        boot = file(current, {"id": "audit-34", "bootElapsedMs": 1})
        with self.assertRaisesRegex(ValueError, "completion interval at audit-2"):
            replay_timing_files(current, [late, boot], earlier_checkpoints=[old])

    def test_evicted_work_constrains_ties_without_scoring_warmup(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{slot}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=True),
                                   boot=dict(ok=True))) for slot in range(1, 66)]
        # One millisecond carries over from audit 1. Each warmup audit
        # consumes exactly a slot, so none can absorb the carry.
        rows[0]["verifiedAt"] = "1970-01-01T12:00:00.001Z"
        for row in rows[2:33]:
            row["evidence"]["archive"]["elapsedMs"] = 21_600_000
        rows[33]["verifiedAt"] = "1970-01-09T12:00:00.002Z"
        rows[33]["evidence"].update(archive=dict(ok=False), boot=dict(ok=False, elapsedMs=1))

        def replay(duration):
            old = json.dumps(dict(schema=1, generation=64, lastSlot=64, receipts=rows[:-1])).encode()
            current = json.dumps(dict(schema=1, generation=65, lastSlot=65, receipts=rows[1:])).encode()
            timing = json.dumps(dict(model="full-check-elapsed-ms-v1",
                                     checkpointSha256=hashlib.sha256(old).hexdigest(),
                                     rows=[dict(id="audit-2", archiveElapsedMs=duration)])).encode()
            report = replay_timing_files(current, [timing], earlier_checkpoints=[old], bounds_only=True)
            self.assertEqual(report["compared_slots"], list(range(34, 66)))
            self.assertEqual(report["warmup_receipts"], 32)
            self.assertNotIn("paired_costs", report)
            return next(g for g in report["failure_order_groups"] if "cost16p1" in g["settings"])

        # Both checks must finish strictly before slot opening + 3 ms.
        # After carry and boot, archive must be shorter than 1 ms.
        tight = replay(21_600_000)
        self.assertFalse(tight["single_timing_tie"]["fits_timing_bounds"])
        self.assertEqual(tight["delay_direction"]["fixed_duration"], "slower")
        self.assertEqual(tight["failure_delta_bounds"]["lower_us"], 0)
        # Making room in audit 2 eliminates the carry at audit 3.
        loose = replay(21_599_999)
        self.assertTrue(loose["single_timing_tie"]["fits_timing_bounds"])
        self.assertEqual(loose["delay_direction"]["fixed_duration"], "unresolved")
        self.assertEqual(loose["failure_delta_bounds"]["v1_delta_ms"],
                         tight["failure_delta_bounds"]["v1_delta_ms"])

    def test_failure_replay_window_tracks_context_separately_from_retention(self):
        import json
        from reversal_lag import replay_grid_orders, replay_timing_files

        rows = [probe_row(3*i) for i in range(1, 104)]
        rows[38]["evidence"].update(passed=False, archive={"ok": False,
            "error": "Archive verification failed", "elapsedMs": 1})

        def snapshot(generation):
            return dict(schema=1, generation=generation, lastSlot=generation * 3,
                        receipts=rows[max(0, generation - 64):generation])

        # Slot gaps do not consume history. The failure at generation 39
        # needs generation 7 for the widest setting, lost after generation 70.
        old = json.dumps(snapshot(49)).encode()
        entry = dict(slot=117, generation=39, in_comparison=True, missing_checks=[],
                     last_default_comparison_generation=70, last_retained_generation=102)
        for g in (49, 70, 71, 102, 103):
            with self.subTest(generation=g):
                state = snapshot(g)
                result = replay_grid_orders(state, paired_costs=True)
                self.assertEqual(result["failed_slots"], [117] if g <= 70 else [])
                expected = [dict(entry, in_comparison=g <= 70)] if g <= 102 else []
                self.assertEqual(result["failure_replay_window"], expected)
                if g > 70:
                    recovered = replay_timing_files(json.dumps(state).encode(), [],
                        earlier_checkpoints=[old], recover_warmup=True)
                    self.assertEqual(recovered["failed_slots"], [117] if g <= 102 else [])
                    self.assertEqual(recovered["failure_replay_window"], [entry] if g <= 102 else [])

    def test_pair_request_recovers_passing_history_across_slot_gaps(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [probe_row(3 * i) for i in range(1, 101)]
        for row in rows:
            del row["evidence"]["archive"]["elapsedMs"]
        del rows[3]["evidence"]["boot"]["elapsedMs"]

        def snapshot(g):
            return json.dumps(dict(schema=1, generation=g, lastSlot=3 * g,
                                   receipts=rows[max(0, g - 64):g])).encode()

        def request(g, context=None):
            return replay_timing_files(snapshot(g), [], request_pairs=True,
                recover_warmup=context is not None,
                earlier_checkpoints=[] if context is None else [snapshot(context)])

        self.assertNotIn("warmup_pair_recovery", request(64))
        for g, earliest, latest, missing in ((67, 4, 64, 33), (100, 37, 68, 32)):
            result = request(g)
            self.assertNotIn("warmup_failures", result)
            self.assertEqual(len(result["timing_request"]["rows"]), 32)
            expected = dict(earliest_checkpoint_generation=earliest,
                            latest_checkpoint_generation=latest,
                            missing_orders=0, missing_durations=missing)
            self.assertEqual(result["warmup_pair_recovery"], expected)
            for context in (earliest, latest):
                full = request(g, context)
                self.assertNotIn("warmup_pair_recovery", full)
                self.assertEqual([r["receiptIndex"] for r in full["timing_request"]["rows"]],
                                 list(range(64)))
            with self.assertRaisesRegex(ValueError, "overlapping"):
                request(g, earliest - 1)
            partial = request(g, latest + 1)
            self.assertEqual(partial["warmup_receipts"], 30 if g == 67 else 1)
            self.assertEqual(partial["warmup_pair_recovery"], dict(expected,
                             missing_durations=31 if g == 67 else 1))

        del rows[3]["evidence"]["order"]
        self.assertEqual(request(67)["warmup_pair_recovery"]["missing_orders"], 1)
        with self.assertRaisesRegex(ValueError, "Missing recorded order"):
            request(67, 64)

    def test_empty_timing_request_identifies_recoverable_warmup_failure(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [probe_row(i * 3) for i in range(1, 104)]
        failure = rows[38]["evidence"]
        failure.update(passed=False, archive={"ok": False, "error": "Archive verification failed"})
        del failure["boot"]["elapsedMs"]

        def snapshot(g):
            return json.dumps(dict(schema=1, generation=g, lastSlot=3 * g,
                                   receipts=rows[max(0, g - 64):g])).encode()

        def request(g, earlier=None, **options):
            return replay_timing_files(snapshot(g), [], recover_warmup=earlier is not None,
                earlier_checkpoints=[] if earlier is None else [snapshot(earlier)], **options)

        # Generation 39 needs generation 7. At 71 it is still retained,
        # but no longer scored. A one-row overlap is enough to join history.
        for g in (71, 85, 102):
            expected = [dict(slot=117, generation=39, earliest_checkpoint_generation=g - 63,
                             latest_checkpoint_generation=70)]
            for scope in (dict(request_failures=True), dict(request_pairs=True),
                          dict(request_deltas=True), dict(comparison_scope="within_grid")):
                result = request(g, **scope)
                self.assertEqual(result["failed_slots"], [])
                self.assertEqual(result["timing_request"]["rows"], [])
                self.assertEqual(result["warmup_failures"], expected)
            for earlier in (g - 63, 59, 70):
                restored = request(g, earlier, request_failures=True)
                self.assertNotIn("warmup_failures", restored)
                self.assertEqual(restored["failed_slots"], [117])
                only, = restored["timing_request"]["rows"]
                self.assertEqual(only["receiptIndex"], 102 - g)
                self.assertEqual(only["fields"], ["archiveElapsedMs", "bootElapsedMs"])
            if g > 71:
                partial = request(g, 71, request_failures=True)
                self.assertEqual(partial["warmup_failures"], expected)
        self.assertNotIn("warmup_failures", request(70, request_failures=True))
        self.assertNotIn("warmup_failures", request(103, request_failures=True))

    def test_first_failure_needs_no_warmup_and_does_not_infer_durations(self):
        from reversal_lag import replay_grid_orders
        rows = [probe_row(i) for i in range(1, 65)]
        rows[0]["evidence"].update(passed=False, archive={"ok": False,
            "error": "Archive verification failed"})
        del rows[0]["evidence"]["boot"]["elapsedMs"]
        state = dict(schema=1, generation=64, lastSlot=64, receipts=rows)
        self.assertEqual(replay_grid_orders(state)["failure_replay_window"], [
            dict(slot=1, generation=1, in_comparison=True, missing_checks=["archive", "boot"],
                 last_default_comparison_generation=64, last_retained_generation=64)])
        with self.assertRaisesRegex(ValueError, "archive elapsedMs at audit-1"):
            replay_grid_orders(state, failure_pairs=True)

    def test_recovered_history_requires_explicit_zero_even_outside_target(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"],
                                   archive=dict(ok=i > 5, elapsedMs=3),
                                   boot=dict(ok=True, elapsedMs=2)))
                for i in range(1, 66)]
        target = json.dumps(dict(schema=1, generation=65, lastSlot=65, receipts=rows[1:])).encode()
        # Only audit 2 overlaps. Audit 1 is untimed and never scored,
        # but its outcome decides whether cold64 goes archive first at 5.
        first = rows[0]
        for check in ("archive", "boot"):
            del first["evidence"][check]["elapsedMs"]

        def replay(**options):
            old = json.dumps(dict(schema=1, generation=2, lastSlot=2, receipts=rows[:2])).encode()
            return replay_timing_files(target, [], earlier_checkpoints=[old],
                                       recover_warmup=True, **options)

        self.assertEqual(replay(bounds_only=True)["cold64"]["archive_first_failed_slots"], [5])
        first["evidence"]["archive"]["ok"] = True
        self.assertIn(5, replay(bounds_only=True)["cold64"]["boot_first_failed_slots"])
        self.assertEqual(replay()["paired_costs"]["cases"], 64)
        del first["actualMoneyMovedCents"]
        for mode in ({}, dict(bounds_only=True), dict(request_pairs=True),
                     dict(request_baseline_deltas=True), dict(failure_pairs=True)):
            with self.subTest(mode=mode), self.assertRaisesRegex(ValueError, "Missing audit amount at audit-1"):
                replay(**mode)

    def test_delta_request_preserves_order_and_startup_without_imputing_boot(self):
        import json
        from reversal_lag import replay_timing_files

        row = probe_row(1)
        row["verifiedAt"] = "1970-01-01T06:00:05.000Z"
        row["evidence"].update(passed=False, archive=dict(
            ok=False, error="Archive verification failed"))
        boot = row["evidence"]["boot"]
        del boot["elapsedMs"]
        boot["bootMs"] = 2316
        raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
        request = replay_timing_files(raw, [], request_deltas=True)["timing_request"]
        entry, = request["rows"]
        self.assertEqual(entry["order"], ["archive", "boot"])
        self.assertEqual(entry["bootMs"], 2316)
        self.assertEqual(entry["fields"], ["bootElapsedMs"])
        self.assertNotIn("bootElapsedMs", entry)

        # A returned delta is still not a full pair. With the ID, index,
        # digest and timestamp intact, reject contradictory attempt data.
        entry["bootElapsedMs"] = 2400
        reply = json.dumps(request).encode()
        with self.assertRaisesRegex(ValueError, "archive elapsedMs"):
            replay_timing_files(raw, [reply])
        remaining = replay_timing_files(raw, [reply], request_pairs=True)["timing_request"]
        self.assertEqual(remaining["rows"][0]["fields"], ["archiveElapsedMs"])
        for change in (dict(order=["boot", "archive"]), dict(bootMs=2317)):
            wrong = dict(request, rows=[dict(entry, **change)])
            with self.assertRaisesRegex(ValueError, "Source mismatch"):
                replay_timing_files(raw, [json.dumps(wrong).encode()], bounds_only=True)

    def test_timing_requests_preserve_target_attempt_after_warmup_recovery(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [probe_row(i) for i in range(1, 66)]
        rows[0]["verifiedAt"] = "1970-01-01T06:00:00.010Z"
        rows[1]["verifiedAt"] = "1970-01-01T12:00:00.010Z"
        rows[1]["evidence"].update(passed=False, archive={
            "ok": False, "error": "Archive verification failed", "elapsedMs": 3})
        del rows[1]["evidence"]["boot"]["elapsedMs"]
        del rows[2]["evidence"]["archive"]["elapsedMs"]
        previous = json.dumps(dict(schema=1, generation=2, lastSlot=2, receipts=rows[:2])).encode()
        target = json.dumps(dict(schema=1, generation=65, lastSlot=65, receipts=rows[1:])).encode()

        def replay(files=(), **options):
            return replay_timing_files(target, files, earlier_checkpoints=[previous],
                                       recover_warmup=True, **options)

        # The first target receipt has index 1 in the earlier file.
        # Its neighbor predates attempt timestamps and must omit the field.
        first, legacy = replay(request_pairs=True)["timing_request"]["rows"]
        self.assertEqual(first["receiptIndex"], 0)
        self.assertEqual(first["verifiedAt"], rows[1]["verifiedAt"])
        self.assertNotIn("verifiedAt", legacy)
        request = replay(request_failures=True)["timing_request"]
        self.assertEqual(request["rows"], [first])
        reply, = request["rows"]
        reply["bootElapsedMs"] = 4
        result = replay([json.dumps(request).encode()], failure_pairs=True)
        self.assertEqual(result["failed_slots"], [2])
        # A boot measurement must match the archive failure on the same
        # attempt. Numeric zero must not pass as JSON false.
        for value in (True, 0, 0.0, "false"):
            wrong = dict(request, rows=[dict(reply, archiveOk=value)])
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "Source mismatch in timing row 0"):
                replay([json.dumps(wrong).encode()], failure_pairs=True)
        self.assertIs(first["archiveOk"], False)
        self.assertIs(first["bootOk"], True)
        reply["verifiedAt"] = "1970-01-01T12:00:00.011Z"
        with self.assertRaisesRegex(ValueError, "Source mismatch in timing row 0"):
            replay([json.dumps(request).encode()], failure_pairs=True)

    def test_recovered_warmup_scores_only_target_with_known_context(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_files, replay_grid_orders

        def snapshot(generation):
            return {"schema": 1, "generation": generation, "lastSlot": generation * 3,
                    "receipts": rows[max(0, generation - 64):generation]}

        rows = [probe_row(3*i) for i in range(1, 101)]
        # Older context is deliberately untimed. It must influence the
        # decision at generation 37 but contribute zero scored receipts.
        for row in rows[:36]:
            row["evidence"].update(passed=False, archive={"ok": False,
                "error": "Archive verification failed"})
            del row["evidence"]["boot"]["elapsedMs"]
        current = snapshot(100)
        raw = json.dumps(current).encode()
        self.assertEqual(replay_grid_orders(current, paired_costs=True)["paired_costs"]["cases"], 32)
        for recovered in (1, 7, 31, 32, 35, 36):
            old = json.dumps(snapshot(100 - recovered)).encode()
            result = replay_timing_files(raw, [], earlier_checkpoints=[old, old], recover_warmup=True)
            cases = min(64, 32 + recovered)
            self.assertEqual(result["warmup_receipts"], 64 - cases)
            self.assertEqual(result["compared_slots"], list(range(3*(101-cases), 301, 3)))
            self.assertEqual(result["paired_costs"]["cases"], cases)
            self.assertEqual(result["paired_costs"]["recorded"],
                             {"elapsed_ms": 2*cases, "v1_ms": 29*cases})
            self.assertEqual(result["timing_source"]["earlierCheckpointSha256s"],
                             [hashlib.sha256(old).hexdigest()])
            if recovered >= 32:
                group = next(g for g in result["groups"] if "cost32p1" in g["settings"])
                self.assertIn(111, group["archive_first_slots"])

    def test_recovered_warmup_requires_both_timings_even_at_first_retained_slot(self):
        import json
        import hashlib
        from reversal_lag import replay_timing_files
        rows = [probe_row(i) for i in range(1, 66)]
        # One recovered receipt reaches generation one. All initial
        # decisions are now known, even with fewer than 32 predecessors.
        del rows[1]["evidence"]["boot"]["elapsedMs"]
        old = json.dumps(dict(schema=1, generation=2, lastSlot=2, receipts=rows[:2])).encode()
        raw = json.dumps(dict(schema=1, generation=65, lastSlot=65, receipts=rows[1:])).encode()
        with self.assertRaisesRegex(ValueError, "boot elapsedMs at audit-2"):
            replay_timing_files(raw, [], earlier_checkpoints=[old], recover_warmup=True)
        data = json.dumps(dict(model="full-check-elapsed-ms-v1",
                               checkpointSha256=hashlib.sha256(old).hexdigest(),
                               rows=[{"id": "audit-2", "bootElapsedMs": 8}])).encode()
        regular = replay_timing_files(raw, [data], earlier_checkpoints=[old])
        self.assertEqual(regular["paired_costs"]["cases"], 32)
        full = replay_timing_files(raw, [data], earlier_checkpoints=[old], recover_warmup=True)
        self.assertEqual(full["paired_costs"]["cases"], 64)
        self.assertEqual(full["paired_costs"]["recorded"], {"elapsed_ms": 135, "v1_ms": 1856})
        self.assertIn(2, next(g for g in full["groups"] if "cost8p1" in g["settings"])["archive_first_slots"])

    def test_full_request_includes_passes_and_rejects_missing_orders(self):
        import json
        from reversal_lag import replay_timing_files

        row = probe_row(1)
        del row["evidence"]["boot"]["elapsedMs"]

        def request(**options):
            raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
            return replay_timing_files(raw, [], request_pairs=True, **options)

        result = request()
        self.assertEqual(result["failed_slots"], [])
        self.assertEqual(result["timing_request"]["rows"][0]["fields"], ["bootElapsedMs"])
        with self.assertRaisesRegex(ValueError, "scope"):
            request(request_failures=True)
        with self.assertRaisesRegex(ValueError, "separately"):
            request(failure_pairs=True)
        del row["evidence"]["order"]
        with self.assertRaisesRegex(ValueError, "Missing recorded order"):
            request()

    def test_full_request_round_trip_with_partial_earlier_measurements(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        rows = [probe_row(i) for i in range(1, 97)]
        for i in (0, 32):
            for check in ("archive", "boot"):
                del rows[i]["evidence"][check]["elapsedMs"]
        rows[-1]["evidence"].update(passed=False, archive={
            "ok": False, "error": "Archive verification failed"})
        with TemporaryDirectory() as folder:
            older, current, source, reply = (Path(folder) / name for name in
                                              ("older", "current", "source", "reply"))
            for path, end in ((older, 64), (current, 96)):
                path.write_text(json.dumps(dict(schema=1, generation=end, lastSlot=end,
                                                receipts=rows[end-64:end])))
            digest = hashlib.sha256(current.read_bytes()).hexdigest()
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                       "--checkpoint", str(current)]
            mode = "--paired-timing-request"
            default = json.loads(subprocess.check_output(command + [mode]))
            self.assertEqual(default["warmup_receipts"], 32)
            self.assertEqual(default["compared_slots"], list(range(65, 97)))
            self.assertEqual([r["id"] for r in default["timing_request"]["rows"]], ["audit-96"])

            source.write_text(json.dumps(dict(model="full-check-elapsed-ms-v1",
                checkpointSha256=hashlib.sha256(older.read_bytes()).hexdigest(),
                rows=[dict(id="audit-33", receiptIndex=32, archiveElapsedMs=2)])))
            command.extend(["--recover-warmup", "--earlier-checkpoint", str(older),
                            "--timings", str(source)])
            result = json.loads(subprocess.check_output(command + [mode]))
            self.assertEqual(set(result), {"compared_slots", "failed_slots", "warmup_receipts",
                                           "timing_request", "timing_source"})
            self.assertEqual(result["compared_slots"], list(range(33, 97)))
            self.assertEqual(result["failed_slots"], [96])
            self.assertEqual(result["timing_source"]["recoveredCases"], 32)
            request = result["timing_request"]
            self.assertEqual(request["rows"], [
                dict(id="audit-33", receiptIndex=0, checkpointSha256=digest,
                     archiveOk=True, bootOk=True, archiveSha256=rows[32]["evidence"]["archive"]["sha256"],
                     fields=["bootElapsedMs"], order=["archive", "boot"], bootMs=1, debianVersion="13.7"),
                dict(id="audit-96", receiptIndex=63, checkpointSha256=digest,
                     archiveOk=False, bootOk=True,
                     fields=["archiveElapsedMs"], order=["archive", "boot"], bootMs=1, debianVersion="13.7")])
            # Completing only the failure still leaves a pass in the denominator.
            request["rows"][1]["archiveElapsedMs"] = 4
            reply.write_text(json.dumps(dict(request, rows=request["rows"][1:])))
            command.extend(["--timings", str(reply)])
            rejected = subprocess.run(command + ["--paired-costs"], capture_output=True)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn(b"boot elapsedMs at audit-33", rejected.stderr)
            self.assertEqual(rejected.stdout, b"")
            request["rows"][0]["bootElapsedMs"] = 7
            reply.write_text(json.dumps(request))
            filled = json.loads(subprocess.check_output(command + [mode]))
            self.assertEqual(filled["timing_request"]["rows"], [])
            scored = json.loads(subprocess.check_output(command + ["--paired-costs"]))
            self.assertEqual(scored["paired_costs"]["recorded"],
                             {"elapsed_ms": 2+7+62*2+4, "v1_ms": 63*29+24})

    def test_fixture_sensitivity_separates_initial_padding_from_evidence(self):
        import json
        from reversal_lag import replay_timing_files

        def sensitivity(rows, generation):
            raw = json.dumps(dict(schema=1, generation=generation,
                                  lastSlot=int(rows[-1]["id"][6:]), receipts=rows)).encode()
            return replay_timing_files(raw, [], bounds_only=True)["fixture_sensitivity"]

        fail = probe_row(9)
        fail["evidence"].update(passed=False, boot=dict(
            ok=False, error="Guest boot verification failed", elapsedMs=7))
        result = sensitivity([probe_row(2), fail], 2)
        self.assertNotIn("cost2p1", result)
        self.assertEqual(result["cost4p1"]["changed_pass_slots"], [2])
        self.assertEqual(result["cost4p1"]["changed_failure_slots"], [])
        # At the second decision the failure is still unseen. The fixture
        # adds a 1 ms archive check before the failure (24 ms under v1).
        self.assertEqual(result["cost8p1"], dict(
            changed_pass_slots=[2], changed_failure_slots=[9],
            padded_minus_unpadded=dict(lower_us=1000, upper_us=1000, v1_delta_ms=24)))
        del fail["evidence"]["archive"]["elapsedMs"]
        self.assertIsNone(sensitivity([probe_row(2), fail], 2)["cost8p1"]
                          ["padded_minus_unpadded"]["upper_us"])

        # At width four the fifth decision already has four real failures.
        rows = [probe_row(i) for i in range(1, 65)]
        for row in rows[:4]:
            row["evidence"].update(passed=False, archive=dict(
                ok=False, error="Archive verification failed", elapsedMs=1))
        self.assertEqual(sensitivity(rows, 64)["cost4p1"]["changed_failure_slots"], [1, 2, 3, 4])
        self.assertEqual(sensitivity(rows, 64)["cost4p1"]["changed_pass_slots"], [])
        # Missing context never justifies synthetic padding.
        self.assertEqual(sensitivity([probe_row(i) for i in range(2, 66)], 65), {})

    def test_matching_failures_can_hide_opposite_pass_orders(self):
        import json
        from reversal_lag import replay_timing_files

        def groups(rows, generation):
            raw = json.dumps(dict(schema=1, generation=generation, lastSlot=generation,
                                  receipts=rows)).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            return {name: trace["matching_failure_orders"]
                    for trace in report["groups"] for name in trace["settings"]}

        row = probe_row(1)
        row["evidence"]["boot"]["elapsedMs"] = 3
        # Both settings tie cold64 under fixed durations. Only cost4p1
        # changes the order, so it would need to save 1 ms on this pass.
        traces = groups([row], 1)
        self.assertEqual(traces["cost2p1"]["cold64"],
                         dict(changed_pass_slots=[], preserved_startup_25pct=None))
        self.assertEqual(traces["cost4p1"]["cold64"],
                         dict(changed_pass_slots=[1], preserved_startup_25pct=dict(
                              ruled_out=False, peak_saving_lower_us=1000)))

        # Add an unchanged 16 ms failure. The single pass cannot save
        # the 5 ms now required, even at its startup floor.
        failure = probe_row(2)
        failure["evidence"].update(passed=False, boot=dict(
            ok=False, error="Guest boot verification failed", elapsedMs=16))
        traces = groups([row, failure], 2)
        self.assertTrue(traces["cost4p1"]["cold64"]["preserved_startup_25pct"]["ruled_out"])
        self.assertNotIn("legacy4", traces["cost4p1"])

        # With unknown durations and a 12 ms rounded startup, this pass
        # costs at least 11.5 + s ms to allow a saving s. For 25% we
        # need 3s >= 11.5 ms. The bound rounds down to microseconds.
        row = probe_row(1)
        del row["evidence"]["archive"]["elapsedMs"], row["evidence"]["boot"]["elapsedMs"]
        row["evidence"]["boot"]["bootMs"] = 12
        bound = groups([row], 1)["cost4p1"]["cold64"]["preserved_startup_25pct"]
        self.assertEqual(bound, dict(ruled_out=False, peak_saving_lower_us=3833))

        # No failures does not establish the missing baseline pass orders.
        traces = groups([probe_row(i) for i in range(37, 101)], 100)
        self.assertNotIn("cold64", traces["cost2p1"])

    def test_recorded_savings_can_miss_the_best_baseline_target(self):
        import json
        from reversal_lag import replay_timing_files

        row = probe_row(1)
        row["evidence"].update(
            passed=False, archive=dict(ok=False, error="Archive verification failed", elapsedMs=12),
            boot=dict(ok=False, error="Guest boot verification failed", elapsedMs=3))
        raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
        report = replay_timing_files(raw, [], bounds_only=True)
        group = next(g for g in report["failure_order_groups"] if "cost2p8" in g["settings"])
        # 75% saved against recorded archive first, zero against boot first.
        self.assertEqual(group["target_25pct"]["gap_lower_us"], -6000)
        self.assertEqual(group["versus_cold64"]["target_25pct"]["gap_lower_us"], 750)
        self.assertEqual(group["target_25pct_vs_best_baseline"],
                         dict(ruled_out=True, witnesses=["cold64", "raw64"]))

    def test_baseline_target_requires_simultaneous_savings(self):
        import json
        from reversal_lag import replay_timing_files

        # A long pass leaves no idle time between the two joint failures.
        # cost8p1 reports archive then boot, cold64 and raw64 report boot
        # twice, and legacy4 reports archive twice.
        rows = [probe_row(i) for i in (1, 2, 3)]
        rows[0]["evidence"]["archive"]["elapsedMs"] = 43_199_999
        for row, first in zip(rows[1:], ("archive", "boot")):
            row["evidence"].update(
                passed=False, archive=dict(ok=False, error="Archive verification failed"),
                boot=dict(ok=False, error="Guest boot verification failed"))
            row["evidence"][first]["elapsedMs"] = 3

        def target():
            raw = json.dumps(dict(schema=1, generation=3, lastSlot=3, receipts=rows)).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            group = next(g for g in report["failure_order_groups"] if "cost8p1" in g["settings"])
            return group["target_25pct_vs_best_baseline"]

        # C = 43,200,006 ms. Each baseline needs 57,600,008 ms,
        # so the missing durations must each reach 14,400,005 ms.
        self.assertIsNone(target()["ruled_out"])
        rows[2]["verifiedAt"] = "1970-01-02T02:00:00.015Z"
        # Only a strict total below 28,800,010 ms fits the deadline.
        result = target()
        self.assertEqual(result["witnesses"], [])
        self.assertTrue(result["ruled_out"])
        self.assertEqual(result["joint_witness"], dict(
            baselines=["cold64", "legacy4"], gap_ms="0", exclusive=True))

        # One extra millisecond permits simultaneous equality.
        rows[2]["verifiedAt"] = "1970-01-02T02:00:00.016Z"
        self.assertIsNone(target()["ruled_out"])
        rows[1]["evidence"]["boot"]["elapsedMs"] = 14_400_005
        rows[2]["evidence"]["archive"]["elapsedMs"] = 14_400_005
        self.assertEqual(target(), dict(ruled_out=None, witnesses=[]))

    def test_adjacent_positive_savings_can_vanish_together(self):
        import json
        from reversal_lag import replay_timing_files

        failures = (47, 51, 58, 59)
        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=True),
                                   boot=dict(ok=i not in failures))) for i in range(2, 66)]

        def replay():
            snapshot = dict(schema=1, generation=65, lastSlot=65, receipts=rows)
            return replay_timing_files(json.dumps(snapshot).encode(), [], bounds_only=True)

        key = "strict_saving_after_any_run_omission"
        report = replay()
        self.assertEqual(report[key], {
            "minimum_additional_positive_timings": 2, "choices": 5,
            "example": [{"id": f"audit-{i}", "field": "archiveElapsedMs"} for i in (47, 51)]})
        # Verify all six pairs against the existing omission bounds. Only
        # the adjacent pair loses both savings under a single omission.
        for pair in combinations(failures, 2):
            for i in failures:
                rows[i-2]["evidence"]["archive"]["elapsedMs"] = int(i in pair)
            result = replay()
            robust = all(omission["failure_delta_bounds"]["upper_us"] < 0
                         for group in result["failure_order_groups"]
                         for omission in group["failure_run_omissions"])
            self.assertEqual(robust, pair != (58, 59))
            self.assertEqual(key in result, robust)
            if robust:
                self.assertEqual(result[key]["minimum_additional_positive_timings"], 0)
                self.assertEqual(result[key]["example"], [])
        # Both positives are in the same run. Only 47 is missing, 51 is zero.
        del rows[45]["evidence"]["archive"]["elapsedMs"]
        self.assertEqual(replay()[key], {"minimum_additional_positive_timings": 1,
                                        "choices": 1, "example": [
                                            {"id": "audit-47", "field": "archiveElapsedMs"}]})
        rows[49]["evidence"]["archive"]["ok"] = False
        self.assertNotIn(key, replay())  # Reordered joint failure.

    def test_run_witnesses_must_cover_every_setting(self):
        from reversal_lag import run_saving_witnesses

        def group(*slots):
            return {"versus_recorded_failure_order": dict(
                passing_check_avoided_slots=slots, passing_check_added_slots=[],
                joint_failure_reordered_slots=[], unknown_order_slots=[])}

        runs = [[1], [3], [5, 6]]
        first = {1: "boot", 3: "archive", 5: "archive", 6: "archive"}
        groups = [group(1, 3), group(3, 5, 6)]
        # Each setting alone needs two positive readings, together three.
        self.assertIsNone(run_saving_witnesses(groups, runs, first, {}, {}))
        # Nested startup proves the boot was positive. Either 5 or 6 now
        # suffices alongside 3, even though those slots share a run.
        proof = run_saving_witnesses(groups, runs, first, {}, {1: 0.5})
        self.assertEqual(proof["choices"], 2)
        self.assertEqual(proof["example"], [{"id": f"audit-{i}", "field": "archiveElapsedMs"}
                                            for i in (3, 5)])
        self.assertIsNone(run_saving_witnesses(groups, runs, first, {}, {1: 0}))
        self.assertIsNone(run_saving_witnesses([group(5, 6)], [[5, 6]], first, {}, {}))
        for field in ("unknown_order_slots", "passing_check_added_slots",
                      "joint_failure_reordered_slots"):
            g = group(1, 3)
            g["versus_recorded_failure_order"][field] = [5]
            self.assertIsNone(run_saving_witnesses([g], runs, first, {}, {}))

    def test_positive_saving_requires_one_witness_for_every_unresolved_setting(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=True),
                                   boot=dict(ok=i not in (61, 63)))) for i in range(2, 66)]

        def bounds():
            snapshot = dict(schema=1, generation=65, lastSlot=65, receipts=rows)
            return replay_timing_files(json.dumps(snapshot).encode(), [], bounds_only=True)

        key = "strict_saving_vs_recorded_if_positive"
        choices = [{"id": f"audit-{i}", "field": "archiveElapsedMs"} for i in (61, 63)]
        self.assertEqual(bounds()[key], choices)
        for index in (59, 61):
            archive = rows[index]["evidence"]["archive"]
            archive["elapsedMs"] = 0.001
            result = bounds()
            self.assertNotIn(key, result)
            self.assertTrue(all(g["delay_direction"]["fixed_duration"] == "faster"
                                for g in result["failure_order_groups"]))
            del archive["elapsedMs"]

        first = rows[59]["evidence"]
        first["archive"]["elapsedMs"] = 0
        self.assertEqual(bounds()[key], choices[1:])
        first["archive"]["ok"] = False  # Joint failure can offset any saving.
        self.assertNotIn(key, bounds())
        first["archive"]["ok"] = True
        del first["order"]
        self.assertNotIn(key, bounds())

    def test_partial_grid_win_does_not_establish_strict_saving(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"] if i == 40 else ["boot", "archive"],
                                   archive=dict(ok=i < 61), boot=dict(ok=i != 40))) for i in range(2, 66)]

        def bounds():
            snapshot = dict(schema=1, generation=65, lastSlot=65, receipts=rows)
            return replay_timing_files(json.dumps(snapshot).encode(), [], bounds_only=True)

        key = "strict_saving_vs_recorded_if_positive"
        result = bounds()
        self.assertEqual(sorted(len(g["settings"]) for g in result["failure_order_groups"]), [3, 17])
        # Only three settings avoid boot on 65. All avoid archive on 40.
        self.assertEqual(result[key], [{"id": "audit-40", "field": "archiveElapsedMs"}])
        rows[-1]["evidence"]["boot"]["bootMs"] = 1
        self.assertEqual(bounds()[key], result[key])
        rows[38]["evidence"]["archive"]["elapsedMs"] = 0
        self.assertNotIn(key, bounds())  # Seventeen settings now tie.
        rows[38]["evidence"]["archive"].pop("elapsedMs")
        rows[-1]["evidence"]["order"].reverse()
        self.assertNotIn(key, bounds())  # Seventeen now add boot on 65.

    def test_possible_ties_share_one_completion_budget_across_missing_timings(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=i != 39),
                                   boot=dict(ok=i not in (61, 63, 65, 66)))) for i in range(1, 74)]

        def snapshot(n):
            return json.dumps(dict(schema=1, generation=n, lastSlot=n, receipts=rows[n-64:n])).encode()

        def bounds():
            report = replay_timing_files(snapshot(73), [], earlier_checkpoints=[snapshot(64)],
                                         baseline_context_only=True, bounds_only=True)
            return report["baseline_tie_conditions"]["excess_delay_bounds"]

        # raw64 pays for one extra archive, legacy4 for all four.
        self.assertEqual(bounds(), {"raw64": None, "legacy4": None})
        rows[60]["verifiedAt"] = "1970-01-16T06:00:00.002Z"
        self.assertEqual(bounds(), {"raw64": dict(maximum_ms="3", exclusive=True), "legacy4": None})
        del rows[60]["verifiedAt"]

        # From slot 61 to 66 there are 30 hours plus strictly less than
        # 11 ms. The measured boot consumes 1.25 ms of this shared budget.
        rows[65]["verifiedAt"] = "1970-01-17T12:00:00.010Z"
        rows[65]["evidence"]["boot"]["elapsedMs"] = 1.25
        self.assertEqual(bounds(), {
            "raw64": dict(maximum_ms="86400000", exclusive=False),
            "legacy4": dict(maximum_ms="432000039/4", exclusive=True),
        })
        # A measured zero removes the first term and advances the start
        # of the remaining budget to slot 63. raw64 now ties unconditionally.
        rows[60]["evidence"]["archive"]["elapsedMs"] = 0
        self.assertEqual(bounds(), {"legacy4": dict(maximum_ms="259200039/4", exclusive=True)})

    def test_tie_request_tracks_only_remaining_terms_in_the_target_snapshot(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{2*i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=i != 39),
                                   boot=dict(ok=i not in (61, 63, 65, 66)))) for i in range(1, 74)]

        def snapshot(n):
            return json.dumps(dict(schema=1, generation=n, lastSlot=2*n, receipts=rows[n-64:n])).encode()

        target = snapshot(73)
        digest = hashlib.sha256(target).hexdigest()

        def bounds(*files):
            return replay_timing_files(target, files, earlier_checkpoints=[snapshot(64)],
                                       baseline_context_only=True, bounds_only=True)

        def reply(request, value, **overrides):
            row, = request["rows"]
            return json.dumps(dict(request, rows=[dict(row, archiveElapsedMs=value, **overrides)])).encode()

        initial = bounds()["baseline_tie_conditions"]
        # legacy4 needs every raw64 penalty to vanish, plus three more.
        # It cannot join cold64 alone, even though either rival can tie.
        self.assertEqual(initial["possible_fastest_sets"], [
            ["cold64"], ["cold64", "raw64"], ["cold64", "raw64", "legacy4"]])
        request = initial["next_timing_request"]
        row, = request["rows"]
        self.assertEqual(row, dict(id="audit-122", receiptIndex=51, checkpointSha256=digest,
                                   fields=["archiveElapsedMs"], archiveOk=True, bootOk=False,
                                   order=["archive", "boot"]))
        for changed in (dict(receiptIndex=60), dict(bootOk=True), dict(order=["boot", "archive"])):
            with self.assertRaisesRegex(ValueError, "Source mismatch"):
                bounds(reply(request, 1, **changed))
        resolved = bounds(reply(request, 1))
        self.assertNotIn("baseline_tie_conditions", resolved)
        self.assertEqual(resolved["bounded_best_baselines"]["fixed_duration"], ["cold64"])
        zero = reply(request, 0)
        ties = bounds(zero)["baseline_tie_conditions"]
        self.assertEqual(ties["guaranteed"], ["cold64", "raw64"])
        self.assertEqual(ties["possible_fastest_sets"], [
            ["cold64", "raw64"], ["cold64", "raw64", "legacy4"]])
        second = ties["next_timing_request"]
        self.assertEqual(second["rows"][0]["id"], "audit-126")
        self.assertNotIn("baseline_tie_conditions", bounds(zero, reply(second, 1)))

    def test_zero_passing_time_keeps_tie_request_with_partial_history(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{2*i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=i != 39),
                                   boot=dict(ok=i not in (61, 63, 65, 66)))) for i in range(1, 75)]

        def snapshot(n):
            return json.dumps(dict(schema=1, generation=n, lastSlot=2*n, receipts=rows[n-64:n])).encode()

        target = snapshot(74)
        digest = hashlib.sha256(target).hexdigest()

        def bounds(g, *files):
            return replay_timing_files(target, files, earlier_checkpoints=[snapshot(g)],
                                       baseline_context_only=True, bounds_only=True)

        def reply(**timings):
            return json.dumps(dict(model="full-check-elapsed-ms-v1", checkpointSha256=digest,
                                   rows=[dict(id="audit-122", **timings)])).encode()

        # The missing predecessors leave both long windows undecided at 122.
        for files in ([], [reply(bootElapsedMs=0)], [reply(archiveElapsedMs=0.001)]):
            self.assertNotIn("baseline_tie_conditions", bounds(69, *files))
        zero = reply(archiveElapsedMs=0)
        partial = bounds(69, zero)
        for name in ("cold64", "raw64"):
            self.assertEqual(partial[name]["unresolved_failed_slots"], [122])
        ties = partial["baseline_tie_conditions"]
        self.assertEqual(ties, bounds(64, zero)["baseline_tie_conditions"])
        self.assertEqual(ties["guaranteed"], ["cold64", "raw64"])
        request = ties["next_timing_request"]
        row, = request["rows"]
        self.assertEqual((row["id"], row["fields"], row["receiptIndex"]),
                         ("audit-126", ["archiveElapsedMs"], 52))
        positive = json.dumps(dict(request, rows=[dict(row, archiveElapsedMs=1)])).encode()
        resolved = bounds(69, zero, positive)
        self.assertEqual(resolved["bounded_best_baselines"]["fixed_duration"], ["cold64", "raw64"])
        self.assertNotIn("baseline_tie_conditions", resolved)

    def test_unresolved_order_requires_exact_zero_on_the_passing_check(self):
        from fractions import Fraction
        from reversal_lag import baseline_tie_conditions

        orders = {name: dict(archive_first_failed_slots=slots, unresolved_failed_slots=[1])
                  for name, slots in (("cold64", []), ("raw64", [2]), ("legacy4", [2]))}
        for passing, failed in (("boot", "archive"), ("archive", "boot")):
            outcomes = {1: (passing == "archive", passing == "boot"), 2: (True, False)}

            def explain(known):
                return baseline_tie_conditions(orders, set(outcomes), outcomes, known, {})

            self.assertIsNone(explain({}))
            self.assertIsNone(explain({(1, failed): 0}))
            self.assertIsNone(explain({(1, passing): Fraction(1, 10**20)}))
            report = explain({(1, passing): 0})
            self.assertEqual(report["single_positive_deciders"], [dict(slot=2, check="archive")])

    def test_joint_failure_with_common_cost_preserves_timing_request(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{2*i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=i not in (39, 73)),
                                   boot=dict(ok=i not in (61, 63, 65, 66, 73)))) for i in range(1, 74)]

        def snapshot(n):
            return json.dumps(dict(schema=1, generation=n, lastSlot=2*n, receipts=rows[n-64:n])).encode()

        def replay(*files):
            return replay_timing_files(snapshot(73), files, earlier_checkpoints=[snapshot(64)],
                                       baseline_context_only=True, bounds_only=True)

        # The baselines disagree on the first check at joint failure 146.
        joint = rows[-1]["evidence"]
        self.assertNotIn("baseline_tie_conditions", replay())
        joint["archive"]["elapsedMs"] = 3
        self.assertNotIn("baseline_tie_conditions", replay())
        joint["boot"]["elapsedMs"] = 4
        self.assertNotIn("baseline_tie_conditions", replay())
        joint["boot"]["elapsedMs"] = 3
        report = replay()
        self.assertIn(146, report["failed_slots"])
        self.assertIn(146, report["legacy4"]["archive_first_failed_slots"])
        self.assertIn(146, report["cold64"]["boot_first_failed_slots"])
        request = report["baseline_tie_conditions"]["next_timing_request"]
        row, = request["rows"]
        self.assertEqual((row["id"], row["fields"]), ("audit-122", ["archiveElapsedMs"]))
        reply = json.dumps(dict(request, rows=[dict(row, archiveElapsedMs=1)])).encode()
        resolved = replay(reply)
        self.assertEqual(resolved["bounded_best_baselines"]["fixed_duration"], ["cold64"])
        self.assertNotIn("baseline_tie_conditions", resolved)

    def test_joint_failure_cancels_only_with_proven_equal_delay(self):
        from fractions import Fraction
        from reversal_lag import baseline_tie_conditions

        outcomes = {1: (False, False), 2: (True, False)}
        orders = {name: dict(archive_first_failed_slots=slots, unresolved_failed_slots=[])
                  for name, slots in (("cold64", [1]), ("raw64", [1, 2]), ("legacy4", [1, 2]))}

        def explain(known):
            return baseline_tie_conditions(orders, set(outcomes), outcomes, known, {})

        # Unanimous archive first contributes the same unknown cost.
        common = explain({})
        self.assertEqual(common["single_positive_deciders"], [dict(slot=2, check="archive")])
        orders["raw64"]["archive_first_failed_slots"] = [2]
        self.assertIsNone(explain({}))
        self.assertIsNone(explain({(1, "archive"): 1, (1, "boot"): 1 + Fraction(1, 10**20)}))
        orders["raw64"]["unresolved_failed_slots"] = [1]
        self.assertIsNone(explain({(1, "archive"): 0}))
        self.assertEqual(explain({(1, "archive"): 0, (1, "boot"): 0}), common)

    def test_possible_fastest_sets_match_shared_duration_assignments(self):
        from reversal_lag import baseline_tie_conditions

        # Archive passes, boot fails. The archive duration is shared by
        # every baseline that runs it first. Include identical, nested,
        # overlapping and disjoint sets of extra checks.
        slots = range(3)
        outcomes = {s: (True, False) for s in slots}
        choices = [set(group) for size in range(4) for group in combinations(slots, size)]
        for raw, legacy in product(choices, repeat=2):
            penalties = {"cold64": set(), "raw64": raw, "legacy4": legacy}
            orders = {name: dict(archive_first_failed_slots=list(first), unresolved_failed_slots=[])
                      for name, first in penalties.items()}
            ties = baseline_tie_conditions(orders, set(slots), outcomes, {}, {})
            if not raw and not legacy:
                self.assertIsNone(ties)
                continue
            expected = set()
            for archive in product((0, 1), repeat=3):
                costs = {name: 3 + sum(archive[s] for s in first)
                         for name, first in penalties.items()}
                best = min(costs.values())
                expected.add(tuple(name for name, cost in costs.items() if cost == best))
            actual = ties["possible_fastest_sets"]
            self.assertCountEqual(map(tuple, actual), expected, (raw, legacy))

    def test_baseline_tie_conditions_match_enumerated_full_durations(self):
        from reversal_lag import baseline_tie_conditions

        # Both checks can supply the extra work. A common penalty at
        # slot 9 cancels even if its duration is missing.
        failures = {2: (True, False), 5: (False, True), 9: (True, False)}
        orders = {name: dict(archive_first_failed_slots=slots, unresolved_failed_slots=[])
                  for name, slots in (("cold64", [5, 9]), ("raw64", [2, 5, 9]), ("legacy4", [2, 9]))}

        def explain(known=None, startup=0):
            return baseline_tie_conditions(orders, set(failures), failures, known or {}, {5: startup})

        a = dict(slot=2, check="archive")
        b = dict(slot=5, check="boot")
        report = explain()
        self.assertEqual(report["guaranteed"], ["cold64"])
        self.assertEqual(report["single_positive_deciders"], [a])
        self.assertEqual(report["also_fastest_if_all_zero"], {"raw64": [a], "legacy4": [a, b]})
        for x, y in product((0, 1, 50), repeat=2):
            values = {(2, "archive"): x, (5, "boot"): y}
            predicted = set(report["guaranteed"])
            for name, fields in report["also_fastest_if_all_zero"].items():
                if all(values[f["slot"], f["check"]] == 0 for f in fields):
                    predicted.add(name)
            costs = {"cold64": 7, "raw64": 7 + x, "legacy4": 7 + x + y}
            self.assertEqual(predicted, {n for n, cost in costs.items() if cost == min(costs.values())})
        partial = explain({(2, "archive"): 0})
        self.assertEqual(partial["guaranteed"], ["cold64", "raw64"])
        self.assertEqual(partial["single_positive_deciders"], [b])
        self.assertEqual(explain(startup=0.5)["also_fastest_if_all_zero"], {"raw64": [a]})
        self.assertIsNone(explain({(2, "archive"): 1}))
        orders["raw64"]["unresolved_failed_slots"] = [2]
        self.assertIsNone(explain())
        orders["raw64"]["unresolved_failed_slots"] = []
        failures[2] = (False, False)
        self.assertIsNone(explain())

    def test_baseline_target_exclusion_needs_one_strict_witness(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [probe_row(1), probe_row(2)]
        for row in rows:
            row["evidence"].update(
                passed=False, boot=dict(ok=False, error="Guest boot verification failed", elapsedMs=2))
        rows[0]["evidence"]["archive"] = dict(ok=False, error="Archive verification failed", elapsedMs=1)

        def replay():
            raw = json.dumps(dict(schema=1, generation=2, lastSlot=2, receipts=rows)).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            group = next(g for g in report["failure_order_groups"] if "cost4p1" in g["settings"])
            return report["bounded_best_baselines"]["fixed_duration"], group

        # 3 ms versus 4 ms for all three. Equality is never an exclusion.
        _, group = replay()
        self.assertEqual(group["target_25pct_vs_best_baseline"], dict(ruled_out=None, witnesses=[]))
        rows[0]["evidence"]["boot"]["elapsedMs"] = 1.9999
        _, group = replay()
        self.assertEqual(group["versus_raw64"]["target_25pct"]["gap_lower_us"], 0)
        self.assertEqual(group["target_25pct_vs_best_baseline"],
                         dict(ruled_out=True, witnesses=["cold64", "raw64"]))

        # Neither boot first total is known. Legacy alone still excludes
        # the target, even though we cannot identify the fastest trace.
        del rows[0]["evidence"]["boot"]["elapsedMs"]
        rows[1]["evidence"]["archive"]["elapsedMs"] = 0.9999
        winners, group = replay()
        self.assertIsNone(winners)
        self.assertEqual(group["target_25pct_vs_best_baseline"], dict(ruled_out=True, witnesses=["legacy4"]))
        self.assertIsNone(group["versus_cold64"]["target_25pct"]["ruled_out"])

    def test_cold64_bounds_distinguish_incumbent_loss_from_simulation_tie(self):
        import json
        from reversal_lag import replay_grid_orders, replay_timing_files

        row = probe_row(1)
        evidence = row["evidence"]
        evidence["passed"] = False
        evidence["archive"] = dict(ok=False, error="Archive verification failed")
        evidence["boot"]["elapsedMs"] = 7
        raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
        report = replay_timing_files(raw, [], bounds_only=True)
        self.assertEqual(report["cold64"], dict(archive_first_failed_slots=[],
                         boot_first_failed_slots=[1], unresolved_failed_slots=[]))
        groups = report["failure_order_groups"]
        boot = next(g for g in groups if "cost2p8" in g["settings"])
        self.assertEqual(boot["failure_delta_bounds"]["lower_us"], 7000)
        self.assertEqual(boot["versus_cold64"]["failure_delta_bounds"],
                         dict(lower_us=0, upper_us=0, v1_delta_ms=0))
        self.assertEqual(boot["versus_cold64"]["delay_direction"]["fixed_duration"], "tie")
        archive = next(g for g in groups if "cost16p1" in g["settings"])
        self.assertEqual(archive["versus_cold64"]["failure_delta_bounds"],
                         dict(lower_us=-7000, upper_us=-7000, v1_delta_ms=-5))
        self.assertNotIn("paired_costs", report)
        with self.assertRaisesRegex(ValueError, "archive elapsedMs"):
            replay_grid_orders(json.loads(raw), failure_pairs=True)

    def test_baseline_run_omissions_preserve_decisions_across_a_gap(self):
        import json
        from reversal_lag import replay_timing_files

        def replay(slots):
            rows = [dict(id=f"audit-{s}", mode="audit", actualMoneyMovedCents=0,
                         evidence=dict(archive=dict(ok=False), boot=dict(ok=True, elapsedMs=7)))
                    for s in slots]
            raw = json.dumps(dict(schema=1, generation=len(rows), lastSlot=slots[-1],
                                  receipts=rows)).encode()
            return replay_timing_files(raw, [], bounds_only=True)

        # Four consecutive failures change cold64's next decision. Omit
        # their costs, not the observations that made it choose archive.
        report = replay([1, 2, 3, 4, 6])
        legacy = dict(fixed_duration=["legacy4"], v1=["legacy4"])
        self.assertEqual(report["bounded_best_baselines"], legacy)
        first, last = report["baseline_run_omissions"]
        tied = ["cold64", "legacy4"]
        self.assertEqual(first, dict(first_slot=1, last_slot=4, remaining_cases=1,
                         remaining_failures=1, winners=dict(fixed_duration=tied, v1=tied)))
        self.assertEqual(last, dict(first_slot=6, last_slot=6, remaining_cases=4,
                         remaining_failures=4, winners=legacy))
        self.assertNotIn("paired_costs", report)
        only, = replay([1, 2, 3, 4, 5])["baseline_run_omissions"]
        self.assertEqual(only["remaining_cases"], 0)
        self.assertIsNone(only["winners"])

    def test_baseline_run_omission_distinguishes_passes_from_no_cases(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [probe_row(1), probe_row(2)]
        rows[1]["evidence"].update(passed=False, archive=dict(
            ok=False, error="Archive verification failed"))
        del rows[1]["evidence"]["boot"]["elapsedMs"]
        raw = json.dumps(dict(schema=1, generation=2, lastSlot=2, receipts=rows)).encode()
        report = replay_timing_files(raw, [], bounds_only=True)
        only, = report["baseline_run_omissions"]
        self.assertEqual((only["remaining_cases"], only["remaining_failures"]), (1, 0))
        all_tied = ["cold64", "raw64", "legacy4"]
        self.assertEqual(only["winners"], dict(fixed_duration=all_tied, v1=all_tied))

    def test_baseline_bounds_cancel_shared_missing_durations(self):
        import json
        from reversal_lag import replay_grid_orders, replay_timing_files

        # Missing failure durations are shared by both orders here. Only
        # the two passing checks can change which baseline wins overall.
        rows = [probe_row(1), probe_row(2)]
        rows[0]["evidence"].update(passed=False, archive=dict(
            ok=False, error="Archive verification failed"))
        rows[1]["evidence"].update(passed=False, boot=dict(
            ok=False, error="Guest boot verification failed"))
        rows[0]["evidence"]["boot"]["bootMs"] = 6
        del rows[0]["evidence"]["boot"]["elapsedMs"]
        state = dict(schema=1, generation=2, lastSlot=2, receipts=rows)

        def winners():
            raw = json.dumps(state).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            self.assertNotIn("paired_costs", report)
            self.assertNotIn("failure_pairs", report)
            return report["bounded_best_baselines"]

        # A 5.5 ms minimum exceeds the 5.4999 ms alternative by less than
        # one microsecond. The rounded lower bound cannot decide the sign.
        rows[1]["evidence"]["archive"]["elapsedMs"] = 5.4999
        self.assertEqual(winners(), dict(fixed_duration=["legacy4"], v1=["cold64", "raw64"]))
        rows[1]["evidence"]["archive"]["elapsedMs"] = 5.5
        self.assertIsNone(winners()["fixed_duration"])
        rows[0]["evidence"]["boot"]["elapsedMs"] = 5.5
        self.assertEqual(winners()["fixed_duration"], ["cold64", "raw64", "legacy4"])
        rows[1]["evidence"]["archive"]["elapsedMs"] = 7
        self.assertEqual(winners()["fixed_duration"], ["cold64", "raw64"])
        with self.assertRaisesRegex(ValueError, "archive elapsedMs"):
            replay_grid_orders(state, failure_pairs=True)

    def test_warm_baselines_expose_a_loss_hidden_by_cold64(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(archive=dict(ok=i != 39), boot=dict(ok=True)))
                for i in range(1, 40)]
        rows[-1]["evidence"]["boot"]["elapsedMs"] = 7
        raw = json.dumps(dict(schema=1, generation=39, lastSlot=39, receipts=rows)).encode()
        report = replay_timing_files(raw, [], bounds_only=True)
        groups = report["failure_order_groups"]
        self.assertEqual(len(groups), 1)
        self.assertEqual(len(groups[0]["settings"]), 20)
        self.assertEqual(groups[0]["versus_cold64"]["delay_direction"]["fixed_duration"], "tie")
        for baseline in ("raw64", "legacy4"):
            self.assertEqual(report[baseline]["archive_first_failed_slots"], [39])
            comparison = groups[0]["versus_" + baseline]
            self.assertEqual(comparison["different_failed_slots"], [39])
            self.assertEqual(comparison["failure_delta_bounds"],
                             dict(lower_us=7000, upper_us=7000, v1_delta_ms=5))
        self.assertNotIn("paired_costs", report)

    def test_raw64_fixture_boundary_and_legacy_binary64_tie(self):
        from reversal_lag import baseline_failure_orders

        # With 44 passes left after the fixture, 20 fixture archive failures
        # remain. Four boot failures before the probe drop that count to 16.
        history = [(True, True)] * 44 + [(True, False)] * 4 + [(False, True)]
        slots = list(range(len(history)))
        legacy = baseline_failure_orders(slots, history, 44, 0, "legacy4")
        self.assertEqual(legacy["archive_first_failed_slots"], [44, 45, 46, 47])
        # 5 * (1 / 6) is strictly below 5 / 6 in binary64.
        self.assertEqual(legacy["boot_first_failed_slots"], [48])
        raw = baseline_failure_orders(slots, history, 44, 0, "raw64")
        self.assertEqual(raw["archive_first_failed_slots"], [44, 45, 46])
        self.assertEqual(raw["boot_first_failed_slots"], [47, 48])

    def test_evicted_history_displaces_fixture_without_inventing_outcomes(self):
        from reversal_lag import baseline_failure_orders

        # The hidden outcomes can be decisive for either warm comparator.
        outcomes = [(True, True)] * 19 + [(True, False)]
        raw = baseline_failure_orders(list(range(20)), outcomes, 19, 4, "raw64")
        self.assertEqual(raw["unresolved_failed_slots"], [19])
        legacy = baseline_failure_orders(list(range(5)), [(True, False)] * 5, 0, 4, "legacy4")
        self.assertEqual(legacy["unresolved_failed_slots"], [0, 1, 2, 3])
        self.assertEqual(legacy["boot_first_failed_slots"], [4])

    def test_cold64_drops_oldest_row_after_exact_tie(self):
        from reversal_lag import cold64_failure_orders

        # 5 * (23 + 1) == 24 * (4 + 1). A boot failure at the
        # boundary and eviction of an archive failure break the tie.
        history = [(False, True)] * 23 + [(True, False)] * 4 + [(True, True)] * 37
        orders = cold64_failure_orders(list(range(66)), history + [(True, False)] * 2, 64, 19)
        self.assertEqual(orders, dict(archive_first_failed_slots=[64],
                                      boot_first_failed_slots=[65], unresolved_failed_slots=[]))

    def test_cold64_uses_only_previous_outcomes_and_respects_eviction(self):
        import json
        from reversal_lag import replay_timing_files

        # Slot gaps do not create observations. Four prior archive failures
        # change the fifth choice. The fifth outcome must not change it.
        def snapshot(first, last, failures):
            rows = [dict(id=f"audit-{i * 2}", mode="audit", actualMoneyMovedCents=0,
                         evidence=dict(archive=dict(ok=i not in failures), boot=dict(ok=True)))
                    for i in range(first, last + 1)]
            return json.dumps(dict(schema=1, generation=last, lastSlot=last * 2, receipts=rows)).encode()

        initial = snapshot(1, 5, set(range(1, 6)))
        orders = replay_timing_files(initial, [], bounds_only=True)["cold64"]
        self.assertEqual(orders["boot_first_failed_slots"], [2, 4, 6, 8])
        self.assertEqual(orders["archive_first_failed_slots"], [10])

        # With four evictions the hidden margin can flip the first
        # comparable failure. With one missing row it cannot flip the last.
        current = snapshot(5, 68, {37, 68})
        report = replay_timing_files(current, [], bounds_only=True)
        self.assertEqual(report["cold64"]["unresolved_failed_slots"], [74])
        # At slot 74 cold64 can only tie or lose to legacy4. At 136
        # both 64-event rules add a boot, whose duration could be zero.
        self.assertEqual(report["bounded_best_baselines"],
                         dict(v1=["legacy4"], fixed_duration=None))
        omitted, retained = report["baseline_run_omissions"]
        self.assertEqual(omitted["winners"]["v1"], ["legacy4"])
        self.assertIsNone(omitted["winners"]["fixed_duration"])
        self.assertIsNone(retained["winners"])
        self.assertEqual(report["cold64"]["boot_first_failed_slots"], [136])
        self.assertTrue(all(g["versus_cold64"] is None for g in report["failure_order_groups"]))
        previous = snapshot(1, 64, {37})
        recovered = replay_timing_files(current, [], earlier_checkpoints=[previous],
                                        recover_warmup=True, bounds_only=True)
        self.assertEqual(recovered["cold64"]["boot_first_failed_slots"], [74, 136])
        self.assertEqual(recovered["cold64"]["unresolved_failed_slots"], [])
        self.assertTrue(all(g["versus_cold64"] is not None for g in recovered["failure_order_groups"]))

    def test_winner_proof_with_missing_history_matches_every_hidden_prefix(self):
        import json
        from reversal_lag import replay_timing_files

        # Four missing observations can flip cold64 at the first archive
        # failure. At the second, neither 64-event rule tries archive first.
        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(archive=dict(ok=i not in (37, 68)), boot=dict(ok=True)))
                for i in range(1, 69)]

        def replay(start):
            raw = json.dumps(dict(schema=1, generation=68, lastSlot=68, receipts=rows[4:])).encode()
            if not start:
                return replay_timing_files(raw, [], bounds_only=True)
            old = json.dumps(dict(schema=1, generation=5, lastSlot=5, receipts=rows[:5])).encode()
            return replay_timing_files(raw, [], earlier_checkpoints=[old],
                                       recover_warmup=True, bounds_only=True)

        rows[36]["evidence"]["boot"]["elapsedMs"] = 9
        last = rows[-1]["evidence"]["boot"]
        last["elapsedMs"] = 0.0001
        report = replay(False)
        winner = dict(fixed_duration=["legacy4"], v1=["legacy4"])
        self.assertEqual(report["bounded_best_baselines"], winner)
        self.assertEqual(report["cold64"]["unresolved_failed_slots"], [37])
        self.assertIsNone(report["baseline_run_omissions"][1]["winners"])
        # Check the proof against all 4**4 possible paired histories.
        for prefix in product(product((False, True), repeat=2), repeat=4):
            for row, (a, b) in zip(rows, prefix):
                row["evidence"] = dict(archive=dict(ok=a), boot=dict(ok=b))
            self.assertEqual(replay(True)["bounded_best_baselines"], winner)
        last["elapsedMs"] = 0
        self.assertIsNone(replay(False)["bounded_best_baselines"]["fixed_duration"])
        del last["elapsedMs"]
        last["bootMs"] = 1
        self.assertEqual(replay(False)["bounded_best_baselines"], winner)

    def test_shared_baseline_history_after_fixture_expires(self):
        import json
        from reversal_lag import baseline_failure_orders, replay_timing_files

        # Four evicted receipts can change both 64-event orders. From
        # generation 65 on, neither rule has any fixture left. Use spaced
        # slots so the history boundary cannot be inferred from audit IDs.
        slots = [3 * i for i in range(1, 69)]
        names = ["cold64", "raw64", "legacy4"]
        for first in (64, 65):
            rows = [dict(id=f"audit-{3*i}", mode="audit", actualMoneyMovedCents=0,
                         evidence=dict(archive=dict(ok=True, elapsedMs=1),
                                       boot=dict(ok=i not in (first, 68), elapsedMs=1)))
                    for i in range(5, 69)]
            raw = json.dumps(dict(schema=1, generation=68, lastSlot=204, receipts=rows)).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            for name in names[:2]:
                self.assertEqual(report[name]["unresolved_failed_slots"], [3 * first])

            # Only boot fails. Each archive first costs one extra ms
            # (24 under v1). Enumerate every completion of the prefix.
            possible = set()
            suffix = [(True, i not in (first, 68)) for i in range(5, 69)]
            for prefix in product(product((False, True), repeat=2), repeat=4):
                costs = {n: len(baseline_failure_orders(slots, list(prefix) + suffix, 36, 0, n)
                                ["archive_first_failed_slots"]) for n in names}
                possible.add(tuple(n for n in names if costs[n] == min(costs.values())))
            tied = ("cold64", "raw64")
            if first == 64:
                self.assertEqual(possible, {tied, ("cold64",)})
                self.assertIsNone(report["bounded_best_baselines"])
            else:
                self.assertEqual(possible, {tied})
                winners = dict(fixed_duration=list(tied), v1=list(tied))
                self.assertEqual(report["bounded_best_baselines"], winners)
                self.assertIsNone(report["baseline_run_omissions"][1]["winners"])

    def test_unknown_joint_order_bounds_each_metric_independently(self):
        import json
        from reversal_lag import replay_timing_files

        # The evicted prefix can flip cold64 at 37. At 68 both 64-event
        # rules test boot first, paying for it before archive fails.
        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(archive=dict(ok=i not in (37, 68)), boot=dict(ok=i != 37)))
                for i in range(5, 69)]

        def replay():
            raw = json.dumps(dict(schema=1, generation=68, lastSlot=68, receipts=rows)).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            self.assertEqual(report["cold64"]["unresolved_failed_slots"], [37])
            return report["bounded_best_baselines"]

        joint = rows[37 - 5]["evidence"]
        last = rows[-1]["evidence"]["boot"]
        last["elapsedMs"] = 1.0001
        joint["archive"]["elapsedMs"] = 1
        self.assertIsNone(replay())  # Unpaired joint failure.
        joint["boot"]["elapsedMs"] = 1
        measured = dict(fixed_duration=["legacy4"], v1=None)
        self.assertEqual(replay(), measured)
        joint["archive"]["elapsedMs"] = 0.5
        self.assertEqual(replay(), measured)
        joint["archive"]["elapsedMs"] = 2.0001
        self.assertIsNone(replay())  # A tie is possible.
        last["elapsedMs"] = 1.0002
        self.assertEqual(replay(), measured)

        # Four later boot delays exceed the 19 ms v1 joint advantage.
        # Missing elapsed evidence must still block the fixed ranking.
        del joint["boot"]["elapsedMs"]
        for row in rows[-4:-1]:
            row["evidence"]["archive"]["ok"] = False
        self.assertEqual(replay(), dict(fixed_duration=None, v1=["legacy4"]))

    def test_delay_direction_requires_strict_opposing_preferences(self):
        from fractions import Fraction
        from reversal_lag import delay_direction

        tiny = Fraction(1, 10**18)
        self.assertEqual(delay_direction(19, -1 - tiny, None, 1),
                         dict(v1="slower", fixed_duration="faster", reverses_v1=True))
        self.assertEqual(delay_direction(19, -1, None, 1),
                         dict(v1="slower", fixed_duration="unresolved", reverses_v1=None))
        self.assertEqual(delay_direction(0, tiny, 0, None),
                         dict(v1="tie", fixed_duration="slower", reverses_v1=False))
        self.assertEqual(delay_direction(0, 0, None, None),
                         dict(v1="tie", fixed_duration="unresolved", reverses_v1=None))

    def test_joint_failure_runs_expose_loss_against_best_baseline(self):
        import json
        from reversal_lag import replay_timing_files

        # Two joint failures, one archive failure, two boot failures.
        # cost16p1 starts with archive four times before switching to boot.
        # Against cold64 it loses 3 ms, saves 10, then loses 1. Durations
        # of the three exclusive failures cancel and remain unknown.
        rows = []
        for slot, (archive, boot) in enumerate(((2, 1), (3, 1), (None, 10), (1, None), (12, None)), 1):
            evidence = dict(archive=dict(ok=slot > 3), boot=dict(ok=slot == 3))
            for check, ms in (("archive", archive), ("boot", boot)):
                if ms is not None:
                    evidence[check]["elapsedMs"] = ms
            rows.append(dict(id=f"audit-{slot}", mode="audit", actualMoneyMovedCents=0, evidence=evidence))
        raw = json.dumps(dict(schema=1, generation=5, lastSlot=5, receipts=rows)).encode()
        report = replay_timing_files(raw, [], bounds_only=True)
        self.assertNotIn("paired_costs", report)
        self.assertEqual(report["bounded_best_baselines"]["fixed_duration"], ["cold64", "raw64"])
        group = next(g for g in report["failure_order_groups"] if "cost16p1" in g["settings"])
        for name in ("cold64", "raw64", "legacy4"):
            comparison = group["versus_" + name]
            self.assertEqual(comparison["delay_direction"]["fixed_duration"], "faster")
            burst, = comparison["joint_failure_runs"]
            self.assertEqual((burst["first_slot"], burst["last_slot"]), (1, 2))
            if name == "legacy4":
                self.assertEqual(burst["delay_direction"]["fixed_duration"], "tie")
                self.assertFalse(burst["hidden_loss"]["fixed_duration"])
            else:
                self.assertEqual(comparison["failure_delta_bounds"]["lower_us"], -6000)
                self.assertEqual(burst["failure_delta_bounds"],
                                 dict(lower_us=3000, upper_us=3000, v1_delta_ms=38))
                self.assertEqual(burst["hidden_loss"], dict(fixed_duration=True, v1=False))

    def test_joint_failure_runs_separate_v1_from_full_durations(self):
        import json
        from reversal_lag import replay_timing_files

        # Archive first loses 19 ms on the joint failure in v1 but saves
        # 5 ms on each later failure. With these durations it wins both.
        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(archive=dict(ok=False, elapsedMs=1), boot=dict(ok=i > 1, elapsedMs=2)))
                for i in range(1, 6)]
        raw = json.dumps(dict(schema=1, generation=5, lastSlot=5, receipts=rows)).encode()
        report = replay_timing_files(raw, [], bounds_only=True)
        group = next(g for g in report["failure_order_groups"] if "cost16p1" in g["settings"])
        cold = group["versus_cold64"]
        self.assertEqual(cold["failure_delta_bounds"]["v1_delta_ms"], -1)
        burst, = cold["joint_failure_runs"]
        self.assertEqual(burst["hidden_loss"], dict(fixed_duration=False, v1=True))
        self.assertTrue(burst["delay_direction"]["reverses_v1"])

    def test_joint_failure_runs_split_at_gaps_and_preserve_uncertainty(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(archive=dict(ok=i == 4, elapsedMs=5), boot=dict(ok=i == 4)))
                for i in (1, 3, 4, 5)]
        rows[0]["verifiedAt"] = "1970-01-01T06:00:00.009Z"
        raw = json.dumps(dict(schema=1, generation=4, lastSlot=5, receipts=rows)).encode()
        report = replay_timing_files(raw, [], bounds_only=True)
        group = next(g for g in report["failure_order_groups"] if "cost2p8" in g["settings"])
        bursts = group["versus_legacy4"]["joint_failure_runs"]
        self.assertEqual([(b["first_slot"], b["last_slot"]) for b in bursts], [(1, 1), (3, 3), (5, 5)])
        self.assertEqual(bursts[0]["delay_direction"]["fixed_duration"], "faster")
        self.assertEqual(bursts[1]["delay_direction"]["fixed_duration"], "unresolved")
        self.assertIsNone(bursts[1]["hidden_loss"]["fixed_duration"])

    def test_exclusive_clock_endpoint_across_shared_deadlines(self):
        from reversal_lag import _shared_duration_endpoint

        # The first two rows can add strictly less than 5 ms together.
        # Idle time before the last row clears the backlog, but cannot
        # make that original 5 ms attainable.
        caps = {1: 3, 2: 2, 3: 4}
        timeline = [(1, 0, None), (2, 0, 5), (3, 8, 6)]
        self.assertEqual(_shared_duration_endpoint(caps, timeline), (9, True))
        self.assertEqual(_shared_duration_endpoint(caps, timeline[:2]), (None, False))
        timeline[1] = (2, 0, 6)
        self.assertEqual(_shared_duration_endpoint(caps, timeline), (9, False))
        timeline[2] = (3, 1, 6)
        self.assertEqual(_shared_duration_endpoint(caps, timeline), (7, True))

    def test_exclusive_clock_endpoint_resolves_baseline_ranking(self):
        import json
        from reversal_lag import replay_timing_files

        evidence = dict(order=["archive", "boot"], archive=dict(ok=False, elapsedMs=5),
                        boot=dict(ok=False))
        row = dict(id="audit-1", mode="audit", actualMoneyMovedCents=0, evidence=evidence,
                   verifiedAt="1970-01-01T06:00:00.009Z")

        def replay():
            raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            groups = {s: g for g in report["failure_order_groups"] for s in g["settings"]}
            return report["bounded_best_baselines"]["fixed_duration"], groups

        # Both checks finish strictly before 10 ms. Boot takes less
        # than 5 ms, although the rounded upper delta is zero.
        winners, groups = replay()
        boot = groups["cost2p8"]
        self.assertFalse(boot["single_timing_tie"]["fits_timing_bounds"])
        self.assertEqual(boot["failure_delta_bounds"]["upper_us"], 0)
        self.assertEqual(boot["delay_direction"]["fixed_duration"], "faster")
        self.assertEqual(groups["cost16p1"]["versus_cold64"]["delay_direction"]["fixed_duration"], "slower")
        self.assertEqual(winners, ["cold64", "raw64"])

        # Swap known and unknown. Now archive wins, reversing v1.
        evidence["boot"]["elapsedMs"] = evidence["archive"].pop("elapsedMs")
        winners, groups = replay()
        self.assertEqual(winners, ["legacy4"])
        self.assertTrue(groups["cost2p8"]["delay_direction"]["reverses_v1"])
        row["verifiedAt"] = "1970-01-01T06:00:00.010Z"
        winners, groups = replay()
        self.assertIsNone(winners)
        self.assertEqual(groups["cost2p8"]["delay_direction"]["fixed_duration"], "unresolved")

    def test_exclusive_clock_endpoint_rules_out_unattainable_quarter_gain(self):
        import json
        from reversal_lag import replay_timing_files

        # A boot failure after 9 ms can save 25% only if the passing
        # archive takes at least 3 ms. The recorded finish excludes 12.
        evidence = dict(order=["archive", "boot"], archive=dict(ok=True),
                        boot=dict(ok=False, elapsedMs=9))
        row = dict(id="audit-1", mode="audit", actualMoneyMovedCents=0, evidence=evidence,
                   verifiedAt="1970-01-01T06:00:00.011Z")

        def target():
            raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            group = next(g for g in report["failure_order_groups"] if "cost2p8" in g["settings"])
            self.assertEqual(group["target_25pct"], group["versus_legacy4"]["target_25pct"])
            return group["target_25pct"]

        self.assertEqual(target()["gap_lower_us"], 0)
        self.assertTrue(target()["ruled_out"])
        row["verifiedAt"] = "1970-01-01T06:00:00.012Z"
        evidence["archive"]["elapsedMs"] = 3
        self.assertFalse(target()["ruled_out"])

    def test_single_timing_tie_carries_work_to_next_deadline(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=i != 1, elapsedMs=5),
                                   boot=dict(ok=i != 1))) for i in range(3)]
        # A joint failure followed by a pass. At the tie both failed
        # checks cost 5 ms, then the passing archive takes another 5.
        rows[0]["verifiedAt"] = "1970-01-01T12:00:00.000Z"
        rows[2]["verifiedAt"] = "1970-01-01T12:00:00.014Z"

        def fits():
            raw = json.dumps(dict(schema=1, generation=3, lastSlot=2, receipts=rows)).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            group = next(g for g in report["failure_order_groups"] if "cost2p8" in g["settings"])
            return group["single_timing_tie"]["fits_timing_bounds"]

        self.assertFalse(fits())
        # Starting the joint failure one millisecond earlier frees
        # enough time, including the wait for the last slot to open.
        rows[0]["verifiedAt"] = "1970-01-01T11:59:59.999Z"
        self.assertTrue(fits())
        rows[0]["verifiedAt"] = "1970-01-01T06:00:00.000Z"
        rows[2]["verifiedAt"] = "1970-01-01T12:00:00.005Z"
        self.assertTrue(fits())

    def test_single_timing_tie_on_joint_failure_checks_both_durations(self):
        import json
        from reversal_lag import replay_timing_files

        evidence = dict(order=["archive", "boot"], archive=dict(ok=False), boot=dict(ok=False))
        row = dict(id="audit-1", mode="audit", actualMoneyMovedCents=0, evidence=evidence,
                   verifiedAt="1970-01-01T06:00:00.009Z")

        def groups():
            raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
            report = replay_timing_files(raw, [], bounds_only=True)
            self.assertNotIn("paired_costs", report)
            return {s: g for g in report["failure_order_groups"] for s in g["settings"]}

        self.assertIsNone(groups()["cost2p8"]["single_timing_tie"])
        evidence["archive"]["elapsedMs"] = 5
        # A tie at 5 ms would consume exactly 10 ms for both checks.
        # The completion interval excludes its upper endpoint.
        result = groups()
        expected = dict(id="audit-1", field="bootElapsedMs", tie_ms="5",
                        candidate_faster_when="below", fits_timing_bounds=False)
        self.assertEqual(result["cost2p8"]["single_timing_tie"], expected)
        self.assertEqual(result["cost2p8"]["versus_legacy4"]["single_timing_tie"], expected)
        self.assertIsNone(result["cost2p8"]["versus_cold64"]["single_timing_tie"])
        self.assertEqual(result["cost16p1"]["versus_cold64"]["single_timing_tie"],
                         dict(expected, candidate_faster_when="above"))
        evidence["archive"]["elapsedMs"] = 4.9999
        self.assertEqual(groups()["cost2p8"]["single_timing_tie"],
                         dict(expected, tie_ms="49999/10000", fits_timing_bounds=True))
        evidence["boot"]["elapsedMs"] = 4.9999
        self.assertIsNone(groups()["cost2p8"]["single_timing_tie"])
        del evidence["archive"]["elapsedMs"]
        self.assertEqual(groups()["cost2p8"]["single_timing_tie"],
                         dict(expected, field="archiveElapsedMs", candidate_faster_when="above",
                              tie_ms="49999/10000", fits_timing_bounds=True))

    def test_opposing_timing_tie_uses_full_durations_and_shared_clock(self):
        import json
        from reversal_lag import replay_timing_files

        def audit(slot, archive, boot):
            return dict(id=f"audit-{slot}", mode="audit", actualMoneyMovedCents=0,
                        evidence=dict(order=["archive", "boot"], archive=archive, boot=boot))

        rows = [audit(1, dict(ok=False), dict(ok=True, bootMs=2316)),
                audit(24, dict(ok=True), dict(ok=False))]

        def group():
            data = json.dumps(dict(schema=1, generation=len(rows), lastSlot=24, receipts=rows)).encode()
            report = replay_timing_files(data, [], bounds_only=True)
            self.assertNotIn("paired_costs", report)
            return next(g for g in report["failure_order_groups"] if "cost2p8" in g["settings"])

        result = group()
        pair = result["opposing_timing_tie"]
        self.assertEqual(pair, dict(
            added=dict(id="audit-1", field="bootElapsedMs", minimum_at_tie_ms="4631/2"),
            avoided=dict(id="audit-24", field="archiveElapsedMs", minimum_at_tie_ms="4631/2"),
            added_minus_avoided_ms="0", candidate_faster_when="below", fits_timing_bounds=True,
            upper_at_tie_ms=dict(added="86400000", avoided="86400000", exclusive=False)))
        self.assertIsNone(result["single_timing_tie"])
        self.assertEqual(result["versus_legacy4"]["opposing_timing_tie"], pair)
        self.assertEqual(result["failure_delta_bounds"]["v1_delta_ms"], -19)
        rows[1]["evidence"]["archive"]["elapsedMs"] = 2315.4999
        self.assertNotIn("opposing_timing_tie", group())
        self.assertFalse(group()["single_timing_tie"]["fits_timing_bounds"])

        # Known boot delay shifts the tie. The joint failure must fit
        # both checks before the exclusive timestamp endpoint.
        rows[0]["evidence"]["boot"] = dict(ok=True, elapsedMs=3)
        rows[1] = audit(24, dict(ok=False), dict(ok=False))
        rows[1]["verifiedAt"] = "1970-01-07T00:00:00.002Z"
        pair = group()["opposing_timing_tie"]
        self.assertEqual(pair["added_minus_avoided_ms"], "-3")
        self.assertEqual(pair["avoided"]["minimum_at_tie_ms"], "3")
        self.assertFalse(pair["fits_timing_bounds"])
        self.assertIsNone(pair["upper_at_tie_ms"])
        rows[0]["evidence"]["boot"]["elapsedMs"] = 2.9999
        pair = group()["opposing_timing_tie"]
        self.assertTrue(pair["fits_timing_bounds"])
        self.assertEqual(pair["upper_at_tie_ms"],
                         dict(added="1/20000", avoided="59999/20000", exclusive=True))
        del rows[0]["evidence"]["boot"]["elapsedMs"]
        self.assertNotIn("opposing_timing_tie", group())  # Three unknowns.
        rows[1]["evidence"]["archive"]["elapsedMs"] = 1
        self.assertNotIn("opposing_timing_tie", group())  # Same sign.

    def test_opposing_tie_upper_accounts_for_idle_and_later_deadlines(self):
        from reversal_lag import timing_ties

        def upper(timeline):
            result = timing_ties({1, 2}, set(), {1: (False, True), 2: (True, False)},
                                 {}, {}, timeline)
            return result["opposing_timing_tie"]["upper_at_tie_ms"]

        # Both durations equal x. The second finish requires
        # max(0, x - idle) + x < 9, even without a first timestamp.
        for idle, expected in [(0, "9/2"), (3, "6"), (30, "9")]:
            self.assertEqual(upper([(1, 0, None), (2, idle, 9)]),
                             dict(added=expected, avoided=expected, exclusive=True))
        self.assertEqual(upper([(1, 0, 4), (2, 3, 9)]),
                         dict(added="4", avoided="4", exclusive=True))
        self.assertEqual(upper([(1, 0, None), (2, 3, None), (3, 2, 6)]),
                         dict(added="11/2", avoided="11/2", exclusive=True))
        self.assertEqual(upper([(1, 0, 86_400_000), (2, 0, None)]),
                         dict(added="86400000", avoided="86400000", exclusive=True))

    def test_partial_delay_direction_before_microsecond_rounding(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_files

        # Boot first adds one passing boot and avoids one passing archive.
        # Neither duration of the failing checks is available. The startup
        # floor of 5.5 ms exceeds the avoided time by just 0.0001 ms.
        rows = [dict(id="audit-1", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=False),
                                   boot=dict(ok=True, bootMs=6))),
                dict(id="audit-2", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=True),
                                   boot=dict(ok=False)))]

        def raw():
            return json.dumps(dict(schema=1, generation=2, lastSlot=2, receipts=rows)).encode()

        def compare(archive, boot=None):
            data = raw()
            timings = [dict(id="audit-2", archiveElapsedMs=archive)]
            if boot is not None:
                timings.append(dict(id="audit-1", bootElapsedMs=boot))
            source = json.dumps(dict(model="full-check-elapsed-ms-v1", rows=timings,
                                     checkpointSha256=hashlib.sha256(data).hexdigest())).encode()
            report = replay_timing_files(data, [source], bounds_only=True)
            self.assertNotIn("paired_costs", report)
            self.assertNotIn("failure_pairs", report)
            return next(g for g in report["failure_order_groups"] if "cost2p8" in g["settings"])

        group = compare(5.4999)
        self.assertEqual(group["single_timing_tie"], dict(
            id="audit-1", field="bootElapsedMs", candidate_faster_when="below",
            tie_ms="54999/10000", fits_timing_bounds=False))
        self.assertTrue(compare(5.5)["single_timing_tie"]["fits_timing_bounds"])
        self.assertEqual(group["failure_delta_bounds"],
                         dict(lower_us=0, upper_us=None, v1_delta_ms=-19))
        self.assertEqual(group["delay_direction"],
                         dict(v1="faster", fixed_duration="slower", reverses_v1=True))
        # A lower endpoint of exactly zero still allows a tie.
        for archive, boot, direction, reversal in (
                (5.5, None, "unresolved", None), (6, None, "unresolved", None),
                (5.5, 5.5, "tie", False), (5.5001, 5.5, "faster", False),
                (5.5, 5.5001, "slower", True)):
            self.assertEqual(compare(archive, boot)["delay_direction"],
                             dict(v1="faster", fixed_duration=direction, reverses_v1=reversal))
        del rows[0]["evidence"]["order"]
        self.assertIsNone(compare(5.4999)["delay_direction"])
        self.assertIsNone(compare(5.4999)["single_timing_tie"])

    def test_delta_request_resolves_differences_but_never_scores_partial_pairs(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from reversal_lag import replay_timing_files

        rows = [probe_row(i) for i in range(1, 5)]
        for row, failed in zip(rows, ((), ("archive",), ("boot",), ("archive", "boot"))):
            evidence = row["evidence"]
            evidence["passed"] = not failed
            for check in ("archive", "boot"):
                del evidence[check]["elapsedMs"]
                if check in failed:
                    error = "Archive verification failed" if check == "archive" else "Guest boot verification failed"
                    evidence[check] = dict(ok=False, error=error)
        raw = json.dumps(dict(schema=1, generation=4, lastSlot=4, receipts=rows)).encode()
        digest = hashlib.sha256(raw).hexdigest()
        with TemporaryDirectory() as folder:
            path = Path(folder) / "qa"
            path.write_bytes(raw)
            cmd = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                   "--checkpoint", str(path), "--delta-timing-request"]
            report = json.loads(subprocess.check_output(cmd))
            self.assertEqual(path.read_bytes(), raw)
        self.assertEqual(set(report), {"failed_slots", "timing_request", "timing_source"})
        request = report["timing_request"]
        # On an exclusive failure the failing check cancels. On a joint
        # failure the two orders stop on different checks.
        self.assertEqual(request["rows"], [
            dict(id=f"audit-{i}", receiptIndex=i - 1, checkpointSha256=digest, fields=fields,
                 archiveOk=i == 3, bootOk=i == 2,
                 order=["archive", "boot"],
                 **({"bootMs": 1, "debianVersion": "13.7"} if i == 2 else {}),
                 **({"archiveSha256": rows[2]["evidence"]["archive"]["sha256"]} if i == 3 else {}))
            for i, fields in enumerate((["bootElapsedMs"], ["archiveElapsedMs"],
                                         ["archiveElapsedMs", "bootElapsedMs"]), 2)])
        for row in request["rows"]:
            row.update({field: 7 if field == "bootElapsedMs" else 3 for field in row["fields"]})
        del request["rows"][-1]["bootElapsedMs"]
        partial = json.dumps(request).encode()
        left = replay_timing_files(raw, [partial], request_deltas=True)["timing_request"]
        self.assertEqual(left["rows"], [dict(id="audit-4", receiptIndex=3, order=["archive", "boot"],
                         archiveOk=False, bootOk=False,
                         checkpointSha256=digest, fields=["bootElapsedMs"])])
        left["rows"][0]["bootElapsedMs"] = 7
        files = [partial, json.dumps(left).encode()]
        self.assertEqual(replay_timing_files(raw, files, request_deltas=True)["timing_request"]["rows"], [])
        bounds = replay_timing_files(raw, files, bounds_only=True)
        for group in bounds["failure_order_groups"]:
            archive = group["archive_first_failed_slots"]
            expected = sum(ms for slot, ms in [(2, 7), (3, -3), (4, 4)] if slot not in archive)
            delta = group["failure_delta_bounds"]
            self.assertEqual((delta["lower_us"], delta["upper_us"]), (expected * 1000,) * 2)
        with self.assertRaisesRegex(ValueError, "archive elapsedMs at audit-2"):
            replay_timing_files(raw, files, failure_pairs=True)
        with self.assertRaisesRegex(ValueError, "archive elapsedMs at audit-1"):
            replay_timing_files(raw, files)

    def test_best_baseline_strict_win_and_possible_tie(self):
        from reversal_lag import _best_baseline_delta

        # Differences are boot(2) - 4 and -4. A strict deadline
        # proves a win without supplying the missing duration.
        orders = {"cold64": {"archive_first_failed_slots": [1, 2]},
                  "raw64": {"archive_first_failed_slots": [1, 3]}}
        outcomes = {1: (True, False), 2: (False, True), 3: (True, False)}
        known = {(1, "archive"): 4, (3, "archive"): 0}
        args = (["cost16p1"], set(), orders, set(), outcomes, known, {})
        timeline = [(1, 0, None), (2, 0, 4), (3, 0, None)]
        result = _best_baseline_delta(*args, timeline)
        self.assertIsNone(result["fixed_delta_ms"])
        self.assertEqual(result["upper_bound"], dict(
            delta_ms="0", exclusive=True, baselines=["cold64"]))
        self.assertIsNone(_best_baseline_delta(*args, [])["upper_bound"])

        # A second comparator can attain 0. Its inclusive endpoint
        # rules out the strict win regardless of iteration order.
        orders["raw64"]["archive_first_failed_slots"] = [3]
        for _ in range(2):
            self.assertEqual(_best_baseline_delta(*args, timeline)["upper_bound"], dict(
                delta_ms="0", exclusive=False, baselines=list(orders)))
            items = list(orders.items())
            orders.clear()
            orders.update(reversed(items))

    def test_best_baseline_upper_bound_respects_shared_time(self):
        from fractions import Fraction
        from reversal_lag import _best_baseline_delta

        orders = {"raw64": {"archive_first_failed_slots": [1, 2]}}
        outcomes = {1: (False, True), 2: (False, True)}
        known = {}
        args = (["cost16p1"], set(), orders, set(), outcomes, known, {1: 1})
        timeline = [(1, 0, None), (2, 0, Fraction(7, 2))]
        self.assertEqual(_best_baseline_delta(*args, timeline)["upper_bound"], dict(
            delta_ms="9/2", exclusive=True, baselines=["raw64"]))
        known.update({(1, "boot"): 2, (2, "boot"): Fraction(1, 2)})
        result = _best_baseline_delta(*args, [])
        self.assertEqual(result["fixed_delta_ms"], "5/2")
        for key in ("lower_bound", "upper_bound"):
            self.assertEqual(result[key], dict(
                delta_ms="5/2", exclusive=False, baselines=["raw64"]))

    def test_best_baseline_cannot_use_incompatible_savings(self):
        from reversal_lag import _best_baseline_delta

        # The two differences are 4 - x and 4 - y. Each can be
        # negative alone. With x + y < 8, at least one is positive.
        orders = {"cold64": {"archive_first_failed_slots": [1, 2]},
                  "raw64": {"archive_first_failed_slots": [1, 3]}}
        outcomes = {1: (False, True), 2: (True, False), 3: (True, False)}
        args = (["cost16p1"], set(), orders, set(), outcomes, {(1, "boot"): 4}, {})
        timeline = [(1, 0, None), (2, 0, None), (3, 0, 8)]
        result = _best_baseline_delta(*args, timeline)
        self.assertIsNone(result["fixed_delta_ms"])
        self.assertEqual(result["lower_bound"], dict(
            delta_ms="0", exclusive=True, baselines=["cold64", "raw64"]))
        self.assertIsNone(_best_baseline_delta(*args, [])["lower_bound"])
        timeline[-1] = (3, 0, 9)
        self.assertEqual(_best_baseline_delta(*args, timeline)["lower_bound"]["delta_ms"], "-1/2")

        # Every pair can save 4 ms each under an 11 ms deadline,
        # but the three comparisons together would require 12 ms.
        outcomes[4] = (True, False)
        orders["legacy4"] = {"archive_first_failed_slots": [1, 4]}
        timeline[-1:] = [(3, 0, None), (4, 0, 11)]
        self.assertEqual(_best_baseline_delta(*args, timeline)["lower_bound"], dict(
            delta_ms="1/3", exclusive=True, baselines=list(orders)))
        del orders["legacy4"]

        # A third saving shared by both comparisons counts twice in
        # their sum. Spending 7 ms on it alone makes both differences -3.
        for row in orders.values():
            row["archive_first_failed_slots"].append(4)
        timeline[-1] = (4, 0, 8)
        bound = _best_baseline_delta(*args, timeline)["lower_bound"]
        self.assertEqual(bound["delta_ms"], "-4")
        self.assertTrue(bound["exclusive"])

    def test_best_baseline_maximum_charges_both_checks_to_one_deadline(self):
        from fractions import Fraction
        from reversal_lag import _best_baseline_delta

        # On a joint failure boot first can tie only if boot <= archive.
        # Both checks must finish in strictly less than 8 ms.
        orders = {"raw64": {"archive_first_failed_slots": [1]}}
        args = (["cost16p1"], set(), orders, set(), {1: (False, False)})
        result = _best_baseline_delta(*args, {}, {}, [(1, 0, 8)])
        self.assertEqual(result["maximum_to_match_or_beat"], [
            dict(baseline="raw64", id="audit-1", field="bootElapsedMs",
                 maximum_ms="4", exclusive=True)])
        self.assertIsNone(result["fixed_delta_ms"])
        self.assertEqual(result["v1_delta_ms"], -19)
        self.assertEqual(_best_baseline_delta(*args, {}, {}, [])["maximum_to_match_or_beat"], [])

        # Given an exact archive time, equality is now allowed if both fit.
        known = {(1, "archive"): Fraction(15, 4)}
        resolved = _best_baseline_delta(*args, known, {}, [(1, 0, Fraction(17, 4))])
        self.assertEqual(resolved["maximum_to_match_or_beat"], [
            dict(baseline="raw64", id="audit-1", field="bootElapsedMs",
                 maximum_ms="15/4", exclusive=False)])

    def test_best_baseline_required_duration_respects_shared_deadline(self):
        from reversal_lag import _best_baseline_delta

        # Boot first adds 10 ms at slot 1. Even together, the two
        # archive checks at slots 2 and 3 must take less than 6 ms.
        # To match the baseline, slot 4 must save strictly over 4 ms.
        outcomes = {1: (False, True), 2: (True, False), 3: (True, False), 4: (True, False)}
        orders = {"raw64": {"archive_first_failed_slots": [1, 2, 3, 4]}}
        args = (["cost16p1"], set(), orders, set(), outcomes, {(1, "boot"): 10}, {})
        timeline = [(1, 0, None), (2, 0, None), (3, 0, 6), (4, 20, 20)]
        result = _best_baseline_delta(*args, timeline)
        self.assertEqual(result["required_to_match_or_beat"], [
            dict(baseline="raw64", id="audit-4", field="archiveElapsedMs",
                 minimum_ms="4", exclusive=True)])
        self.assertIsNone(result["fixed_delta_ms"])
        self.assertEqual(_best_baseline_delta(*args, [])["required_to_match_or_beat"], [])

    def test_best_baseline_loss_from_one_missing_archive_measurement(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=i != 39),
                                   boot=dict(ok=i not in (61, 63)))) for i in range(1, 69)]
        rows[38]["evidence"]["boot"]["bootMs"] = 2316

        def snapshot(n):
            return json.dumps(dict(schema=1, generation=n, lastSlot=n, receipts=rows[n-64:n])).encode()

        def replay(files=(), **options):
            return replay_timing_files(snapshot(68), files, earlier_checkpoints=[snapshot(64)],
                                       baseline_context_only=True, **options)

        report = replay(request_best_baseline_deltas=True)
        formula, = report["best_baseline_deltas"]
        self.assertIsNone(formula["fixed_delta_ms"])
        self.assertEqual(formula["required_to_match_or_beat"], [
            dict(baseline="raw64", id="audit-61", field="archiveElapsedMs",
                 minimum_ms="4631/2", exclusive=False)])
        request = report["timing_request"]
        boot, archive = request["rows"]
        for value, loses in ((2315.4999, True), (2315.5, False), (2315.5001, False)):
            data = [json.dumps(dict(request, rows=[dict(archive, archiveElapsedMs=value)])).encode()]
            group, = replay(data, bounds_only=True)["failure_order_groups"]
            direction = group["versus_raw64"]["delay_direction"]["fixed_duration"]
            self.assertEqual(direction == "slower", loses)
            with self.assertRaisesRegex(ValueError, "elapsedMs"):
                replay(data, failure_pairs=True)
        data = [json.dumps(dict(request, rows=[dict(boot, bootElapsedMs=2500.25)])).encode()]
        updated, = replay(data, request_best_baseline_deltas=True)["best_baseline_deltas"]
        self.assertEqual(updated["required_to_match_or_beat"][0]["minimum_ms"], "10001/4")

        # Slot 61 completed before 2,500 ms. Even if every available
        # millisecond went to archive, boot on 39 must cost less to tie.
        rows[60]["verifiedAt"] = "1970-01-16T06:00:02.499Z"
        report = replay(request_best_baseline_deltas=True)
        formula, = report["best_baseline_deltas"]
        self.assertEqual(formula["maximum_to_match_or_beat"], [
            dict(baseline="raw64", id="audit-39", field="bootElapsedMs",
                 maximum_ms="2500", exclusive=True)])
        request = report["timing_request"]
        boot, archive = request["rows"]
        for value, loses in ((2499.9999, False), (2500, True), (2500.0001, True)):
            data = [json.dumps(dict(request, rows=[dict(boot, bootElapsedMs=value)])).encode()]
            group, = replay(data, bounds_only=True)["failure_order_groups"]
            direction = group["versus_raw64"]["delay_direction"]["fixed_duration"]
            self.assertEqual(direction == "slower", loses)
            with self.assertRaisesRegex(ValueError, "elapsedMs"):
                replay(data, failure_pairs=True)

    def test_best_baseline_request_preserves_minimum_but_not_tie_membership(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=i != 39),
                                   boot=dict(ok=i not in (61, 63)))) for i in range(1, 69)]

        def replay(files=(), **options):
            def snapshot(n):
                return json.dumps(dict(schema=1, generation=n, lastSlot=n,
                                       receipts=rows[n-64:n])).encode()
            return replay_timing_files(snapshot(68), files, earlier_checkpoints=[snapshot(64)],
                                       baseline_context_only=True, **options)

        full = replay(request_baseline_deltas=True)["timing_request"]["rows"]
        self.assertEqual(len(full), 3)
        report = replay(request_best_baseline_deltas=True)
        self.assertEqual(report["dominated_by"], {"legacy4": ["raw64"]})
        request = report["timing_request"]
        self.assertEqual(request["rows"], full[:2])
        formula, = report["best_baseline_deltas"]
        self.assertEqual(len(formula["settings"]), 20)
        self.assertEqual(formula["v1_delta_ms"], 0)
        self.assertIsNone(formula["fixed_delta_ms"])
        self.assertEqual(formula["maximum_of"], {
            "cold64": {"constant_ms": "0", "terms": []},
            "raw64": {"constant_ms": "0", "terms": [
                {"id": "audit-39", "field": "bootElapsedMs", "coefficient": 1},
                {"id": "audit-61", "field": "archiveElapsedMs", "coefficient": -1}]}})
        # A partial reply leaves only the archive variable. Rounding
        # to whole microseconds would erase the sign of the final gap.
        partial = json.loads(json.dumps(request))
        partial["rows"].pop()
        partial["rows"][0]["bootElapsedMs"] = 3.0001
        reply = replay([json.dumps(partial).encode()], request_best_baseline_deltas=True)
        updated, = reply["best_baseline_deltas"]
        self.assertIsNone(updated["fixed_delta_ms"])
        self.assertEqual(updated["maximum_of"]["raw64"], {
            "constant_ms": "30001/10000", "terms": formula["maximum_of"]["raw64"]["terms"][1:]})
        partial["rows"].append(dict(request["rows"][1], archiveElapsedMs=3))
        done = replay([json.dumps(partial).encode()], request_best_baseline_deltas=True)
        exact, = done["best_baseline_deltas"]
        self.assertEqual(exact["fixed_delta_ms"], "1/10000")
        self.assertEqual(exact["v1_delta_ms"], 0)
        self.assertEqual(list(exact["maximum_of"]), ["raw64"])

        request["rows"][0]["bootElapsedMs"] = 7
        request["rows"][1]["archiveElapsedMs"] = 3
        files = [json.dumps(request).encode()]
        result = replay(files, bounds_only=True)
        group, = result["failure_order_groups"]
        self.assertEqual(group["best_baseline_delta_bounds"],
                         dict(lower_us=4000, upper_us=4000, v1_delta_ms=0))
        self.assertIsNone(result["bounded_best_baselines"]["fixed_duration"])
        self.assertNotIn("paired_costs", result)
        self.assertEqual(replay(files, request_best_baseline_deltas=True)["timing_request"]["rows"], [])
        with self.assertRaisesRegex(ValueError, "elapsedMs"):
            replay(files, failure_pairs=True)

        # Fill every duration and compare against the independent full
        # replay, including a zero cost tie and a switch to cold64.
        for boot, archive, last in ((7, 3, 0), (7, 3, 4), (3, 7, 1), (3, 3, 0)):
            for row in rows:
                for check in ("archive", "boot"):
                    row["evidence"][check]["elapsedMs"] = 1
            rows[38]["evidence"]["boot"]["elapsedMs"] = boot
            rows[60]["evidence"]["archive"]["elapsedMs"] = archive
            rows[62]["evidence"]["archive"]["elapsedMs"] = last
            paired, = replay()["paired_costs"]["groups"]
            bound, = replay(bounds_only=True)["failure_order_groups"]
            delta = paired["versus_best_baselines"]
            resolved, = replay(request_best_baseline_deltas=True)["best_baseline_deltas"]
            self.assertEqual(resolved["fixed_delta_ms"], str(int(delta["elapsed_delta_ms"])))
            self.assertEqual(resolved["lower_bound"]["delta_ms"], resolved["fixed_delta_ms"])
            self.assertFalse(resolved["lower_bound"]["exclusive"])
            self.assertEqual(resolved["v1_delta_ms"], delta["v1_delta_ms"])
            expected = 1000 * delta["elapsed_delta_ms"]
            self.assertEqual(bound["best_baseline_delta_bounds"], dict(
                lower_us=expected, upper_us=expected, v1_delta_ms=delta["v1_delta_ms"]))
        for row in rows:
            for check in ("archive", "boot"):
                del row["evidence"][check]["elapsedMs"]

        # A joint failure can favor either order, so legacy4 may now
        # be strictly faster. Its two missing terms must both survive.
        rows[62]["evidence"]["archive"]["ok"] = False
        joint = replay(request_best_baseline_deltas=True)
        self.assertEqual(joint["dominated_by"], {})
        joint_formula, = joint["best_baseline_deltas"]
        self.assertEqual(joint_formula["maximum_of"]["legacy4"]["terms"][-2:], [
            {"id": "audit-63", "field": "archiveElapsedMs", "coefficient": -1},
            {"id": "audit-63", "field": "bootElapsedMs", "coefficient": 1}])
        self.assertEqual(joint["timing_request"], replay(request_baseline_deltas=True)["timing_request"])
        self.assertEqual(joint["timing_request"]["rows"][-1]["fields"], ["archiveElapsedMs", "bootElapsedMs"])
        # Equal costs with different decisions must keep at least
        # one baseline. Here each grid rule chooses boot on all three
        # failures. Full pairs still require both checks on each row.
        tied = json.loads(json.dumps(joint["timing_request"]))
        for row in tied["rows"]:
            for field in row["fields"]:
                row[field] = 3
        tie = replay([json.dumps(tied).encode()], request_best_baseline_deltas=True)
        self.assertEqual(tie["timing_request"]["rows"], [])
        self.assertEqual(tie["excluded_by_timing"], {"legacy4": "cold64", "raw64": "cold64"})

        # Synthetic partial replies. Raw costs 7 - 3 = 4 ms more than
        # cold. Legacy can save at most the known joint boot time
        # relative to raw, since the missing archive duration is >= 0.
        partial = joint["timing_request"]
        for row, field, value in zip(partial["rows"],
                                     ("bootElapsedMs", "archiveElapsedMs", "bootElapsedMs"),
                                     (3, 7, 2)):
            row[field] = value
        for boot in (2, 4, 4.0001):
            partial["rows"][-1]["bootElapsedMs"] = boot
            data = [json.dumps(partial).encode()]
            narrowed = replay(data, request_best_baseline_deltas=True)
            remaining = replay(data, request_baseline_deltas=True)["timing_request"]["rows"]
            self.assertEqual([r["fields"] for r in remaining], [["archiveElapsedMs"]])
            self.assertEqual(narrowed["timing_request"]["rows"], [] if boot <= 4 else remaining)
            if boot <= 4:
                self.assertIn("legacy4", narrowed["excluded_by_timing"])
                group, = replay(data, bounds_only=True)["failure_order_groups"]
                self.assertEqual(group["best_baseline_delta_bounds"],
                                 dict(lower_us=0, upper_us=0, v1_delta_ms=0))
            with self.assertRaisesRegex(ValueError, "elapsedMs"):
                replay(data, failure_pairs=True)

        with self.assertRaisesRegex(ValueError, "one timing request scope"):
            replay(request_best_baseline_deltas=True, request_baseline_deltas=True)

    def test_baseline_delta_request_finds_a_term_invisible_to_recorded_order(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["boot", "archive"], archive=dict(ok=i != 39),
                                   boot=dict(ok=True))) for i in range(1, 40)]

        def snapshot():
            return json.dumps(dict(schema=1, generation=39, lastSlot=39, receipts=rows)).encode()

        # All settings follow the recorded order. Only raw64 and legacy4
        # would report this archive failure before paying for boot.
        self.assertEqual(replay_timing_files(snapshot(), [], request_deltas=True)["timing_request"]["rows"], [])
        del rows[-1]["evidence"]["order"]
        raw = snapshot()
        digest = hashlib.sha256(raw).hexdigest()
        with TemporaryDirectory() as folder:
            path = Path(folder) / "qa"
            path.write_bytes(raw)
            report = json.loads(subprocess.check_output([
                sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                "--checkpoint", str(path), "--baseline-delta-request"]))
            self.assertEqual(path.read_bytes(), raw)
        self.assertNotIn("paired_costs", report)
        request = report["timing_request"]
        self.assertEqual(request["rows"], [dict(id="audit-39", receiptIndex=38,
                         archiveOk=False, bootOk=True,
                         checkpointSha256=digest, fields=["bootElapsedMs"])])
        request["rows"][0]["bootElapsedMs"] = 7
        sources = [json.dumps(request).encode()]
        filled = replay_timing_files(raw, sources, request_baseline_deltas=True)
        self.assertEqual(filled["timing_request"]["rows"], [])
        bounds = replay_timing_files(raw, sources, bounds_only=True)
        for group in bounds["failure_order_groups"]:
            for name, us in (("cold64", 0), ("raw64", 7000), ("legacy4", 7000)):
                delta = group["versus_" + name]["failure_delta_bounds"]
                self.assertEqual((delta["lower_us"], delta["upper_us"]), (us, us))
        with self.assertRaises(ValueError):
            replay_timing_files(raw, sources)

    def test_baseline_context_preserves_scored_window_and_duration_requirements(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [probe_row(2*i) for i in range(1, 69)]
        for i in (0, 1, 2, 3, 32, 36):
            rows[i]["evidence"].update(passed=False, archive=dict(
                ok=False, elapsedMs=2, error="Archive verification failed"))
        # Missing time on a warmup failure must not block the original sample.
        del rows[32]["evidence"]["boot"]["elapsedMs"]
        rows[36]["evidence"]["boot"]["elapsedMs"] = 7

        def snapshot(n):
            return json.dumps(dict(schema=1, generation=n, lastSlot=2*n,
                                   receipts=rows[n-64:n])).encode()

        def replay(**options):
            return replay_timing_files(snapshot(68), [], earlier_checkpoints=[snapshot(64)],
                                       baseline_context_only=True, **options)

        original = replay_timing_files(snapshot(68), [], bounds_only=True)
        self.assertEqual(original["cold64"]["unresolved_failed_slots"], [74])
        report = replay()
        self.assertEqual(report["compared_slots"], original["compared_slots"])
        self.assertEqual(report["failed_slots"], [74])
        self.assertEqual(report["paired_costs"]["cases"], 32)
        self.assertEqual(report["timing_source"]["recoveredCases"], 0)
        self.assertTrue(report["timing_source"]["baselineContextOnly"])
        self.assertEqual(replay(bounds_only=True)["cold64"]["archive_first_failed_slots"], [74])
        group = report["paired_costs"]["groups"][0]
        self.assertEqual(group["versus_best_baselines"], dict(elapsed_delta_ms=7, v1_delta_ms=5))
        with self.assertRaisesRegex(ValueError, "mutually exclusive"):
            replay(recover_warmup=True)
        del rows[36]["evidence"]["boot"]["elapsedMs"]
        with self.assertRaisesRegex(ValueError, "boot elapsedMs at audit-74"):
            replay()
        row, = replay(request_baseline_deltas=True)["timing_request"]["rows"]
        self.assertEqual((row["id"], row["receiptIndex"], row["fields"]), ("audit-74", 32, ["bootElapsedMs"]))

    def test_baseline_context_depth_matches_linear_search(self):
        from reversal_lag import BASELINE_WIDTHS, baseline_failure_orders, _baseline_context_depth

        # Reveal the same preceding rows one by one. A restored boot
        # failure may fix several later orders at the same boundary.
        for n in (1, 7, 32, 63):
            for boot in (None, 0, n - 1):
                slots = [3 * i for i in range(1, n + 65)]
                outcomes = [(True, i != boot) for i in range(n)] + [(True, True)] * 64
                for i in (32, 33, 37, 54):
                    outcomes[n + i] = (False, True)
                for name in BASELINE_WIDTHS:
                    def reveal(k):
                        cut = n - k
                        return baseline_failure_orders(slots[cut:], outcomes[cut:],
                                                       32 + k, cut, name)

                    expected = next(k for k in range(n + 1) if reveal(k) == reveal(n))
                    depth = _baseline_context_depth(slots, outcomes, n + 32, n, 0, name)
                    self.assertEqual(depth["receipts"], expected)
                    if expected:
                        self.assertEqual(depth["critical_failed_slots"],
                                         reveal(expected - 1)["unresolved_failed_slots"])
                        self.assertEqual(depth["oldest_slot"], slots[n - expected])

    def _hidden_order_replay(self, g, first="boot", best=True, times=(None, None), prefix=()):
        import json
        from reversal_lag import replay_timing_files

        def snapshot(g, first="boot"):
            rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                         evidence=dict(order=["archive", "boot"],
                                       archive=dict(ok=i != 39 and not (first != "boot" and i == 61)),
                                       boot=dict(ok=i not in (63, 65, 66) and
                                                    (i != 61 or first == "archive"))))
                    for i in range(g - 63, g + 1)]
            if g == 64:
                for row, (archive_ok, boot_ok) in zip(rows, prefix):
                    row["evidence"]["archive"]["ok"] = archive_ok
                    row["evidence"]["boot"]["ok"] = boot_ok
            joint = next(row["evidence"] for row in rows if row["id"] == "audit-61")
            for check, elapsed in zip(("archive", "boot"), times):
                if elapsed is not None:
                    joint[check]["elapsedMs"] = elapsed
            return json.dumps(dict(schema=1, generation=g, lastSlot=g, receipts=rows)).encode()

        return replay_timing_files(
            snapshot(72, first), [], earlier_checkpoints=[snapshot(g, first)],
            baseline_context_only=True, request_best_baseline_deltas=best,
            request_baseline_deltas=not best)

    def test_best_baseline_context_depth_matches_shortest_accepted_suffix(self):
        replay = self._hidden_order_replay
        for mode, pair, expected in (("boot", (None, None), 6), ("archive", (None, None), 8),
                                     ("joint", (24, 5), 6), ("joint", (5, 24), 8),
                                     ("joint", (None, 5), 8)):
            with self.subTest(mode=mode, pair=pair):
                full = replay(64, mode, times=pair)
                depth = full["best_baseline_context_depth"]
                self.assertEqual(depth["receipts"], expected)
                self.assertEqual(depth["oldest_generation"], 9 - expected)
                self.assertEqual(depth["oldest_slot"], 9 - expected)
                self.assertEqual(depth["covered_unresolved"],
                                 {"raw64": ["cold64"]} if expected == 6 else {})
                # Compare with independent calls on shorter overlapping snapshots.
                for keep in range(1, expected):
                    with self.assertRaisesRegex(ValueError, "Unresolved"):
                        replay(72 - keep, mode, times=pair)
                minimal = replay(72 - expected, mode, times=pair)
                self.assertEqual(minimal["best_baseline_context_depth"], depth)
                self.assertEqual(minimal["best_baseline_deltas"], full["best_baseline_deltas"])
        self.assertNotIn("best_baseline_context_depth", replay(64, best=False))

    def test_best_baseline_context_depth_can_be_zero(self):
        import json
        from reversal_lag import replay_timing_files

        def passes(g):
            rows = [dict(id=f"audit-{3*i}", mode="audit", actualMoneyMovedCents=0,
                         evidence=dict(archive=dict(ok=True), boot=dict(ok=True)))
                    for i in range(g - 63, g + 1)]
            return json.dumps(dict(schema=1, generation=g, lastSlot=3*g, receipts=rows)).encode()

        report = replay_timing_files(passes(72), [], earlier_checkpoints=[passes(64)],
                                     baseline_context_only=True, request_best_baseline_deltas=True)
        self.assertEqual(report["best_baseline_context_depth"], dict(receipts=0, covered_unresolved={}))

    def test_best_delta_needs_joint_timings_consistent_with_v1(self):
        replay = self._hidden_order_replay
        # Boot first minimizes v1 on a joint failure. Only an observed
        # pair can establish that it also minimizes measured delay here.
        for times in ((24, 5), (7, 7), (0, 0)):
            with self.subTest(times=times):
                partial = replay(66, "joint", times=times)
                self.assertEqual(partial["covered_unresolved"], {"raw64": ["cold64"]})
                result, = partial["best_baseline_deltas"]
                self.assertEqual(len(result["settings"]), 20)
                self.assertEqual((result["fixed_delta_ms"], result["v1_delta_ms"]), ("0", 0))
                # A revealed raw64 may tie. Compare the minimum cost, not
                # the set of witnesses, over all 16 possible histories.
                for prefix in product(product((True, False), repeat=2), repeat=2):
                    full = replay(64, "joint", times=times, prefix=prefix)
                    known, = full["best_baseline_deltas"]
                    for key in ("settings", "fixed_delta_ms", "v1_delta_ms"):
                        self.assertEqual(known[key], result[key], (key, prefix))
                self.assertEqual(partial["timing_request"]["rows"], [])
        for times in ((5, 24), (5, None), (None, 0)):
            with self.subTest(times=times), self.assertRaisesRegex(ValueError, "Unresolved raw64"):
                replay(66, "joint", times=times)
        with self.assertRaisesRegex(ValueError, "Unresolved raw64"):
            replay(66, "joint", best=False, times=(24, 5))

    def test_best_delta_can_ignore_only_provably_covered_hidden_orders(self):
        replay = self._hidden_order_replay
        # At generation 66 the two unknown rows can flip raw64 at 61.
        # Even its best choice can only tie cold64 on every failure.
        full = replay(64)
        partial = replay(66)
        self.assertEqual(partial["covered_unresolved"], {"raw64": ["cold64"]})
        self.assertEqual(partial["timing_request"]["rows"], [])
        self.assertEqual(partial["best_baseline_deltas"], full["best_baseline_deltas"])
        formula, = partial["best_baseline_deltas"]
        self.assertEqual((formula["fixed_delta_ms"], formula["v1_delta_ms"]), ("0", 0))
        self.assertNotIn("covered_unresolved", full)
        # All comparators still require every order. A joint failure
        # may favor either check, and the grid cannot act as a baseline.
        with self.assertRaisesRegex(ValueError, "Unresolved raw64"):
            replay(66, best=False)
        with self.assertRaisesRegex(ValueError, "Unresolved raw64"):
            replay(66, first="joint")
        # If only archive fails at 61, raw64 could beat cold64 there
        # and beat legacy4 on subsequent boot failures.
        with self.assertRaisesRegex(ValueError, "Unresolved raw64"):
            replay(65, first="archive")
        with self.assertRaisesRegex(ValueError, "Unresolved cold64"):
            replay(67)

    def test_grid_recovery_can_leave_baseline_history_unresolved(self):
        import json
        from reversal_lag import replay_timing_files

        def snapshot(g, failures):
            rows = [dict(id=f"audit-{3*i}", mode="audit", actualMoneyMovedCents=0,
                         evidence=dict(order=["archive", "boot"], archive=dict(ok=i not in failures),
                                       boot=dict(ok=True)))
                    for i in range(max(1, g - 63), g + 1)]
            return json.dumps(dict(schema=1, generation=g, lastSlot=3*g, receipts=rows)).encode()

        def replay(target, earlier, failures, request=False):
            return replay_timing_files(snapshot(target, failures), [],
                earlier_checkpoints=[snapshot(earlier, failures)], recover_warmup=True,
                bounds_only=not request, request_baseline_deltas=request)

        # One extra predecessor leaves the first scored baseline
        # ambiguous without shifting the scored window by one row.
        for earlier, unresolved in ((70, [120]), (64, [])):
            fixed = replay_timing_files(snapshot(71, {39, 40}), [],
                earlier_checkpoints=[snapshot(earlier, {39, 40})],
                baseline_context_only=True, bounds_only=True)
            self.assertEqual(fixed["compared_slots"], list(range(120, 214, 3)))
            self.assertEqual(fixed["failed_slots"], [120])
            self.assertEqual(fixed["cold64"]["unresolved_failed_slots"], unresolved)
            depth = fixed["baseline_context_depth"]
            self.assertEqual(depth["legacy4"], dict(receipts=0, critical_failed_slots=[]))
            if unresolved:
                self.assertIsNone(depth["cold64"])
                self.assertIsNone(depth["raw64"])
            else:
                # Three missing archive failures can still reverse cold64.
                # The fixture makes raw64 choose archive at equality with
                # four missing boot failures. Slots are not generations.
                self.assertEqual(depth["cold64"], dict(
                    receipts=5, oldest_generation=3, oldest_slot=9, critical_failed_slots=[120]))
                self.assertEqual(depth["raw64"], dict(
                    receipts=3, oldest_generation=5, oldest_slot=15, critical_failed_slots=[120]))

        # Generation 70 recovers the grid's 32 predecessors of generation
        # 39. The older six outcomes can still change the cold64 decision.
        partial = replay(71, 70, {39})
        self.assertEqual(partial["failed_slots"], [117])
        self.assertIsNone(partial["bounded_best_baselines"])
        self.assertEqual(partial["baseline_context_recovery"]["cold64"], [
            dict(slot=117, generation=39, first_required_generation=1,
                 checkpoint_range=dict(earliest=8, latest=64))])
        with self.assertRaisesRegex(ValueError, "checkpoint generations 8 through 64"):
            replay(71, 70, {39}, request=True)
        for earlier in (8, 59, 64):
            resolved = replay(71, earlier, {39})
            self.assertNotIn("baseline_context_recovery", resolved)
            self.assertEqual(resolved["cold64"]["boot_first_failed_slots"], [117])
            row, = replay(71, earlier, {39}, request=True)["timing_request"]["rows"]
            self.assertEqual(row["fields"], ["bootElapsedMs"])

        # Even the oldest overlapping snapshot lacks generation one.
        # Three known archive failures put the decision one count from a flip.
        stuck = replay(128, 65, {2, 3, 4, 65})
        self.assertEqual(stuck["baseline_context_recovery"]["cold64"], [
            dict(slot=195, generation=65, first_required_generation=1, checkpoint_range=None)])
        self.assertIsNone(stuck["bounded_best_baselines"])
        with self.assertRaisesRegex(ValueError, "no overlapping checkpoint"):
            replay(128, 65, {2, 3, 4, 65}, request=True)

    def test_baseline_delta_request_rejects_missing_context_and_mixed_scopes(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(archive=dict(ok=i != 37), boot=dict(ok=True)))
                for i in range(5, 69)]
        raw = json.dumps(dict(schema=1, generation=68, lastSlot=68, receipts=rows)).encode()
        with self.assertRaisesRegex(ValueError, "Unresolved cold64 order at audit-37"):
            replay_timing_files(raw, [], request_baseline_deltas=True)
        with self.assertRaisesRegex(ValueError, "Choose one timing request scope"):
            replay_timing_files(raw, [], request_baseline_deltas=True, request_deltas=True)

    def test_delta_request_omits_shared_orders_and_requires_known_order(self):
        import json
        from reversal_lag import replay_timing_files

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["boot", "archive"], archive=dict(ok=True), boot=dict(ok=False)))
                for i in range(1, 11)]

        def snapshot():
            return json.dumps(dict(schema=1, generation=10, lastSlot=10, receipts=rows)).encode()

        raw = snapshot()
        result = replay_timing_files(raw, [], request_deltas=True)
        self.assertIn(10, result["failed_slots"])
        self.assertTrue(result["timing_request"]["rows"])
        self.assertNotIn("audit-10", [r["id"] for r in result["timing_request"]["rows"]])
        for mode in (dict(request_pairs=True), dict(request_failures=True), dict(failure_pairs=True),
                     dict(comparison_scope="within_grid"), dict(bounds_only=True)):
            with self.assertRaises(ValueError):
                replay_timing_files(raw, [], request_deltas=True, **mode)
        del rows[-1]["evidence"]["order"]
        with self.assertRaisesRegex(ValueError, "Missing recorded order"):
            replay_timing_files(snapshot(), [], request_deltas=True)

    def test_partial_file_tightens_bounds_without_admitting_a_score(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from reversal_lag import replay_timing_files

        # Reordering an archive failure adds the passing boot. Its
        # duration alone fixes the difference, never the total delay.
        row = probe_row(1)
        evidence = row["evidence"]
        evidence["archive"] = {"ok": False, "error": "Archive verification failed"}
        evidence["passed"] = False
        del evidence["boot"]["elapsedMs"]
        raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
        digest = hashlib.sha256(raw).hexdigest()
        timing = dict(model="full-check-elapsed-ms-v1", checkpointSha256=digest,
                      rows=[dict(id="audit-1", bootElapsedMs=7)])
        data = json.dumps(timing).encode()

        def added(report):
            self.assertNotIn("paired_costs", report)
            self.assertNotIn("failure_pairs", report)
            return next(group["failure_delta_bounds"] for group in report["failure_order_groups"]
                        if not group["archive_first_failed_slots"])

        with TemporaryDirectory() as folder:
            current, part = Path(folder) / "qa", Path(folder) / "part"
            current.write_bytes(raw)
            part.write_bytes(data)
            cmd = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                   "--checkpoint", str(current), "--timing-bounds"]
            self.assertEqual(added(json.loads(subprocess.check_output(cmd))),
                             dict(lower_us=500, upper_us=None, v1_delta_ms=5))
            cmd.extend(["--timings", str(part)])
            result = json.loads(subprocess.check_output(cmd))
            self.assertEqual(added(result), dict(lower_us=7000, upper_us=7000, v1_delta_ms=5))
            self.assertEqual(result["timing_source"], dict(checkpointSha256=digest,
                             timingsSha256=hashlib.sha256(data).hexdigest()))
            self.assertEqual(current.read_bytes(), raw)
            self.assertEqual(part.read_bytes(), data)
            current.write_bytes(raw + b"\n")
            invalid = subprocess.run(cmd, capture_output=True)
            self.assertNotEqual(invalid.returncode, 0)
            self.assertIn(b"Checkpoint digest mismatch", invalid.stderr)
            self.assertEqual(invalid.stdout, b"")

        for failures in (True, False):
            with self.assertRaisesRegex(ValueError, "archive elapsedMs"):
                replay_timing_files(raw, [data], failure_pairs=failures)
        for mode in (dict(failure_pairs=True), dict(request_pairs=True),
                     dict(comparison_scope="within_grid")):
            with self.assertRaisesRegex(ValueError, "bounds separately"):
                replay_timing_files(raw, [data], bounds_only=True, **mode)
        minimal = dict(id="audit-1", mode="audit", evidence=evidence)
        missing = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[minimal])).encode()
        with self.assertRaisesRegex(ValueError, "Missing audit amount"):
            replay_timing_files(missing, [], bounds_only=True)
        timing["rows"][0]["archiveElapsedMs"] = 4
        complete = json.dumps(timing).encode()
        self.assertEqual(added(replay_timing_files(raw, [complete], bounds_only=True)), added(result))
        self.assertEqual(replay_timing_files(raw, [complete])["paired_costs"]["recorded"],
                         dict(elapsed_ms=4, v1_ms=24))
        timing["rows"][0]["bootElapsedMs"] = 0
        with self.assertRaisesRegex(ValueError, "guest startup"):
            replay_timing_files(raw, [json.dumps(timing).encode()], bounds_only=True)

    def test_comparison_request_tracks_partial_files_without_scoring(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        # Boot failure then archive failure. BB, AB and AA occur in
        # the grid. Against logged AA, only slot 2 alone can help.
        rows = [probe_row(1), probe_row(2)]
        for row, check, error in zip(rows, ("boot", "archive"),
                                     ("Guest boot verification failed", "Archive verification failed")):
            evidence = row["evidence"]
            evidence["passed"] = False
            evidence[check] = {"ok": False, "error": error}
            for name in ("archive", "boot"):
                evidence[name].pop("elapsedMs", None)
        raw = json.dumps(dict(schema=1, generation=2, lastSlot=2, receipts=rows)).encode()
        digest = hashlib.sha256(raw).hexdigest()
        with TemporaryDirectory() as folder:
            current = Path(folder) / "qa"
            current.write_bytes(raw)
            cmd = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                   "--checkpoint", str(current)]

            def request(scope="versus_recorded"):
                result = json.loads(subprocess.check_output(cmd + ["--comparison-timing-request", scope]))
                self.assertEqual(set(result), {"failed_slots", "timing_request", "timing_source",
                                               "comparison_scope", "minimum_timing_recovery"})
                self.assertEqual(result["comparison_scope"], scope)
                return result["timing_request"]

            self.assertEqual([r["id"] for r in request("within_grid")["rows"]], ["audit-1"])
            first = request()
            self.assertEqual(first["rows"], [dict(id="audit-2", receiptIndex=1,
                checkpointSha256=digest, fields=["archiveElapsedMs", "bootElapsedMs"],
                archiveOk=False, bootOk=True,
                order=["archive", "boot"], bootMs=1, debianVersion="13.7")])
            for index, (field, value) in enumerate((("archiveElapsedMs", 3), ("bootElapsedMs", 8))):
                reply = request()
                entry, = reply["rows"]
                if index:
                    self.assertEqual(entry["fields"], ["bootElapsedMs"])
                entry[field] = value
                path = Path(folder) / str(index)
                path.write_text(json.dumps(reply))
                cmd.extend(["--timings", str(path)])

            # A complete contrast still leaves another failure untimed.
            self.assertEqual([r["id"] for r in request()["rows"]], ["audit-1"])
            rejected = subprocess.run(cmd + ["--failure-pairs"], capture_output=True)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn(b"archive elapsedMs at audit-1", rejected.stderr)
            self.assertEqual(rejected.stdout, b"")
            last = request()
            last["rows"][0].update(archiveElapsedMs=4, bootElapsedMs=2)
            path = Path(folder) / "last"
            path.write_text(json.dumps(last))
            cmd.extend(["--timings", str(path)])
            self.assertEqual(request()["rows"], [])
            scored = json.loads(subprocess.check_output(cmd + ["--failure-pairs"]))
            self.assertEqual(scored["failure_pairs"]["recorded"], {"elapsed_ms": 9, "v1_ms": 53})
            self.assertEqual(current.read_bytes(), raw)

    def test_failure_request_rejects_unusable_comparators(self):
        import json
        from reversal_lag import replay_timing_files

        row = probe_row(1)
        row["evidence"].update(passed=False, archive={"ok": False,
            "error": "Archive verification failed"})

        def request():
            raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
            return replay_timing_files(raw, [], request_failures=True)

        row["evidence"]["boot"]["elapsedMs"] = 0
        with self.assertRaisesRegex(ValueError, "boot"):
            request()
        del row["evidence"]["boot"]["elapsedMs"]
        del row["evidence"]["order"]
        with self.assertRaisesRegex(ValueError, "Missing recorded order"):
            request()
        del row["actualMoneyMovedCents"]
        with self.assertRaisesRegex(ValueError, "Missing audit amount"):
            request()

    def test_failure_request_uses_target_indices_after_partial_recovery(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        rows = [probe_row(i * 3) for i in range(1, 97)]
        for i in (0, 32, 95):
            rows[i]["evidence"].update(passed=False, archive={
                "ok": False, "error": "Archive verification failed"})
            del rows[i]["evidence"]["boot"]["elapsedMs"]
        with TemporaryDirectory() as folder:
            old, current, source, reply = (Path(folder) / name for name in
                                           ("old", "current", "source", "reply"))
            for path, end in ((old, 64), (current, 96)):
                path.write_text(json.dumps(dict(schema=1, generation=end, lastSlot=end * 3,
                                                receipts=rows[end-64:end])))
            digest = hashlib.sha256(current.read_bytes()).hexdigest()
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                       "--checkpoint", str(current), "--failure-timing-request"]
            default = json.loads(subprocess.check_output(command))
            self.assertEqual(default["failed_slots"], [288])
            source.write_text(json.dumps(dict(model="full-check-elapsed-ms-v1",
                checkpointSha256=hashlib.sha256(old.read_bytes()).hexdigest(),
                rows=[dict(id="audit-99", receiptIndex=32, archiveElapsedMs=2)])))
            command.extend(["--recover-warmup", "--earlier-checkpoint", str(old),
                            "--timings", str(source)])
            result = json.loads(subprocess.check_output(command))
            self.assertEqual(set(result), {"failed_slots", "timing_request", "timing_source"})
            self.assertEqual(result["failed_slots"], [99, 288])
            self.assertEqual(result["timing_source"]["recoveredCases"], 1)
            request = result["timing_request"]
            self.assertEqual(request, dict(model="full-check-elapsed-ms-v1", checkpointSha256=digest,
                rows=[dict(id="audit-99", receiptIndex=0, checkpointSha256=digest,
                           archiveOk=False, bootOk=True,
                           fields=["bootElapsedMs"], order=["archive", "boot"], bootMs=1, debianVersion="13.7"),
                      dict(id="audit-288", receiptIndex=63, checkpointSha256=digest,
                           archiveOk=False, bootOk=True,
                           fields=["archiveElapsedMs", "bootElapsedMs"], order=["archive", "boot"], bootMs=1, debianVersion="13.7")]))
            # Empty requests are not measurements. Complete the synthetic
            # reply, then compare the same targets with the original v1.
            score = command + ["--timings", str(reply)]
            score[score.index("--failure-timing-request")] = "--failure-pairs"
            reply.write_text(json.dumps(request))
            rejected = subprocess.run(score, capture_output=True)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertEqual(rejected.stdout, b"")
            request["rows"][0]["bootElapsedMs"] = 7
            request["rows"][1].update(archiveElapsedMs=4, bootElapsedMs=8)
            reply.write_text(json.dumps(request))
            scored = json.loads(subprocess.check_output(score))
            self.assertEqual(scored["failure_pairs"]["recorded"], {"elapsed_ms": 6, "v1_ms": 48})
            filled = json.loads(subprocess.check_output(command + ["--timings", str(reply)]))
            self.assertEqual(filled["timing_request"]["rows"], [])
            current.write_bytes(current.read_bytes() + b"\n")
            stale = subprocess.run(score, capture_output=True)
            self.assertNotEqual(stale.returncode, 0)
            self.assertIn(b"Checkpoint digest mismatch", stale.stderr)

    def test_recovery_cli_exposes_a_penalty_hidden_by_the_default_warmup(self):
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        rows = [probe_row(i) for i in range(1, 97)]
        # The first target receipt is the only failure. All 32 prior
        # passes favor boot first, adding 7 measured ms versus 5 in v1.
        rows[32]["evidence"].update(passed=False, archive={
            "ok": False, "error": "Archive verification failed", "elapsedMs": 2})
        rows[32]["evidence"]["boot"]["elapsedMs"] = 7
        with TemporaryDirectory() as folder:
            old, current = (Path(folder) / name for name in ("old.json", "current.json"))
            for path, end in ((old, 64), (current, 96)):
                path.write_text(json.dumps(dict(schema=1, generation=end, lastSlot=end,
                                                receipts=rows[end-64:end])))
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                       "--checkpoint", str(current), "--paired-costs"]
            default = json.loads(subprocess.check_output(command))
            self.assertEqual(default["failed_slots"], [])
            fixed = command + ["--baseline-context-only", "--earlier-checkpoint", str(old)]
            same = json.loads(subprocess.check_output(fixed))
            self.assertEqual(same["compared_slots"], default["compared_slots"])
            self.assertEqual(same["paired_costs"], default["paired_costs"])
            self.assertEqual(same["timing_source"]["recoveredCases"], 0)
            for invalid in (fixed[:-2], fixed + ["--recover-warmup"]):
                rejected = subprocess.run(invalid, capture_output=True)
                self.assertEqual(rejected.returncode, 2)
                self.assertEqual(rejected.stdout, b"")
            command.extend(["--recover-warmup", "--earlier-checkpoint", str(old)])
            report = json.loads(subprocess.check_output(command))
            self.assertEqual(report["failed_slots"], [33])
            self.assertEqual(report["timing_source"]["recoveredCases"], 32)
            self.assertEqual(report["timing_source"]["contextReceipts"], 32)
            self.assertEqual(report["paired_costs"]["cases"], 64)
            for group in report["paired_costs"]["groups"]:
                self.assertEqual((group["elapsed_delta_ms"], group["v1_delta_ms"]), (7, 5))

            restricted = command.copy()
            restricted[restricted.index("--paired-costs")] = "--failure-pairs"
            sparse = json.loads(subprocess.check_output(restricted))
            self.assertEqual(sparse["failure_pairs"]["slots"], [33])
            self.assertEqual(sparse["timing_source"]["recoveredCases"], 1)
            for group in sparse["failure_pairs"]["groups"]:
                self.assertEqual((group["elapsed_delta_ms"], group["v1_delta_ms"]), (7, 5))

            # Explicit recovery cannot silently fall back without context.
            missing = subprocess.run(command[:-2], capture_output=True)
            self.assertNotEqual(missing.returncode, 0)
            self.assertEqual(missing.stdout, b"")

    def test_timing_cli_joins_at_generation_across_slot_gaps(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        rows = [probe_row(i) for i in (5, 9, 21)]
        del rows[0]["evidence"]["archive"]["elapsedMs"]
        del rows[0]["evidence"]["boot"]["elapsedMs"]
        with TemporaryDirectory() as folder:
            root = Path(folder)
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                       "--paired-costs"]
            for count, field in enumerate(("archiveElapsedMs", "bootElapsedMs", None), 1):
                checkpoint = root / f"snapshot{count}.json"
                checkpoint.write_text(json.dumps({"schema": 1, "generation": count,
                    "lastSlot": (5, 9, 21)[count - 1], "receipts": rows[:count]}))
                if field is None:
                    command.extend(["--checkpoint", str(checkpoint)])
                    break
                table = root / f"timing{count}.json"
                table.write_text(json.dumps({"model": "full-check-elapsed-ms-v1",
                    "checkpointSha256": hashlib.sha256(checkpoint.read_bytes()).hexdigest(),
                    "rows": [{"id": "audit-5", field: 7}]}))
                command.extend(["--earlier-checkpoint", str(checkpoint), "--timings", str(table)])
            report = json.loads(subprocess.check_output(command))
            self.assertEqual(report["compared_slots"], [5, 9, 21])
            self.assertEqual(report["paired_costs"]["recorded"], {"elapsed_ms": 18, "v1_ms": 87})
            self.assertEqual(len(report["timing_source"]["earlierCheckpointSha256s"]), 2)

    def test_paired_replay_rejects_ambiguous_checkpoint_metadata(self):
        import hashlib
        import json
        from reversal_lag import replay_grid_orders, replay_timing_file

        def companion(state):
            raw = json.dumps(state).encode()
            timing = {"model": "full-check-elapsed-ms-v1",
                      "checkpointSha256": hashlib.sha256(raw).hexdigest(),
                      "rows": [{"id": state["receipts"][0]["id"], "bootElapsedMs": 1}]}
            return replay_timing_file(raw, json.dumps(timing).encode())

        def single(slot):
            return {"schema": 1, "paused": False, "generation": 1,
                    "lastSlot": slot, "receipts": [probe_row(slot)]}

        # Python compares True == 1 and False == 0. Neither boolean is a
        # schema number or a slot, even when the companion digest matches.
        for state in (dict(single(1), schema=True), dict(single(1), lastSlot=True),
                      dict(single(0), lastSlot=False), dict(single(1), paused=0),
                      dict(single(1), paused="false"), single(2**53)):
            for replay in (lambda s: replay_grid_orders(s, paired_costs=True), companion):
                with self.subTest(state=state, replay=replay), self.assertRaises(ValueError):
                    replay(state)
        for slot in (0, 1, 2**53 - 1):
            state = single(slot)
            self.assertEqual(companion(state)["paired_costs"]["cases"], 1)
            self.assertEqual(replay_grid_orders(state, paired_costs=True)["paired_costs"]["cases"], 1)

    def test_unreadable_replay_inputs_keep_argument_positions_and_hide_paths(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        with TemporaryDirectory() as directory:
            root = Path(directory)
            missing = root / "private-name\nforged-message"
            checkpoint = root / "target"
            snapshot = json.dumps(dict(schema=1, generation=1, lastSlot=1,
                                       receipts=[probe_row(1)])).encode() + b"\n"
            checkpoint.write_bytes(snapshot)
            digest = hashlib.sha256(snapshot).hexdigest()
            reply = root / "reply"
            reply.write_text(json.dumps(dict(model="full-check-elapsed-ms-v1", checkpointSha256=digest,
                                             rows=[dict(id="audit-1", archiveElapsedMs=1)])))
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")), "--checkpoint"]
            joined = [checkpoint, "--paired-costs", "--timings", reply]
            # A complete pair and a repeated reply must not hide an unreadable third input.
            for args, reason in (
                ([missing], "Cannot read checkpoint (ENOENT)"),
                ([missing, "--timing-bounds"], "Cannot read checkpoint (ENOENT)"),
                (joined + ["--earlier-checkpoint", root],
                 f"Cannot read earlier checkpoint 1 (EISDIR) for checkpoint SHA256 {digest}"),
                (joined + ["--timings", reply, "--timings", missing],
                 f"Cannot read timing file 3 (ENOENT) for checkpoint SHA256 {digest}"),
            ):
                with self.subTest(reason=reason):
                    result = subprocess.run(command + args, capture_output=True, text=True)
                    self.assertEqual(result.returncode, 2)
                    self.assertEqual(result.stdout, "")
                    self.assertEqual(result.stderr, reason + "\n")

    def test_replay_parse_errors_identify_exact_input_without_echoing_data(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        def sha(raw):
            return hashlib.sha256(raw).hexdigest()

        snapshot = json.dumps(dict(schema=1, generation=1, lastSlot=1,
                                   receipts=[probe_row(1)])).encode()
        first = json.dumps(dict(model="full-check-elapsed-ms-v1", checkpointSha256=sha(snapshot),
                                rows=[dict(id="audit-1", archiveElapsedMs=1)])).encode()
        with TemporaryDirectory() as directory:
            root = Path(directory)
            good = root / "checkpoint.json"
            good.write_bytes(snapshot)
            reply = root / "first.json"
            reply.write_bytes(first)
            bad = root / "private-input.json"
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")), "--checkpoint"]
            joined = [good, "--paired-costs", "--timings", reply]
            cases = [
                ([bad, "--paired-costs"], "checkpoint", b'{"private":\xff}', "Invalid UTF-8"),
                (joined + ["--earlier-checkpoint", bad], "earlier checkpoint 1",
                 b'{"private":\n', "Invalid JSON"),
            ]
            for raw, error in ((b'{"private":1,"private":2}', "Duplicate checkpoint member"),
                               (b'{"private":NaN}', "Nonfinite JSON number"),
                               (b'{"private":1e999999999999999999999}', "Unrepresentable JSON number")):
                cases.append((joined + ["--timings", bad], "timing file 2", raw, error))
            for args, role, raw, error in cases:
                with self.subTest(role=role, error=error):
                    bad.write_bytes(raw)
                    run = subprocess.run(command + args, capture_output=True, text=True)
                    self.assertEqual(run.returncode, 2)
                    self.assertEqual(run.stdout, "")
                    self.assertEqual(len(run.stderr.splitlines()), 1)
                    self.assertIn(error, run.stderr)
                    self.assertIn(f"{role} SHA256 {sha(raw)}", run.stderr)
                    self.assertNotIn("private", run.stderr)
                    self.assertNotIn(directory, run.stderr)

    def test_rejected_timing_reply_names_exact_file_after_duplicate(self):
        import hashlib
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        def sha(raw):
            return hashlib.sha256(raw).hexdigest()

        row = probe_row(1)
        del row["evidence"]["archive"]["elapsedMs"]
        raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
        header = dict(model="full-check-elapsed-ms-v1", checkpointSha256=sha(raw))

        def reply(**fields):
            claim = dict(id="audit-1", archiveElapsedMs=3)
            claim.update(fields)
            return json.dumps(dict(header, rows=[claim])).encode() + b"\n"

        with TemporaryDirectory() as directory:
            root = Path(directory)
            checkpoint, first, bad = (root / name for name in ("snapshot", "one", "private"))
            checkpoint.write_bytes(raw)
            first.write_bytes(reply(bootElapsedMs=1))
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                       "--checkpoint", checkpoint, "--paired-costs", "--timings", first,
                       "--timings", first, "--timings", bad]
            for data, reason in (
                    (reply(order=["private", "boot"]), "Source mismatch in timing row 0"),
                    (reply(id="private"), "Unknown or duplicate receipt in timing row 0"),
                    (reply(fields=["private"]), "Invalid diagnostic fields in timing row 0"),
                    (reply().replace(sha(raw).encode(), b"private"), "Checkpoint digest mismatch"),
                    (reply().replace(b"full-check-elapsed-ms-v1", b"private"), "Unsupported timing model"),
                    (reply(archiveElapsedMs=True), "Invalid archive duration in timing row 0")):
                with self.subTest(reason=reason):
                    bad.write_bytes(data)
                    result = subprocess.run(command, capture_output=True, text=True)
                    self.assertEqual(result.returncode, 2)
                    self.assertEqual(result.stdout, "")
                    self.assertEqual(result.stderr, f"{reason} in timing file 3 SHA256 {sha(data)}\n")

    def test_bad_duration_traces_old_reply_without_blame_for_incomplete_pairs(self):
        import hashlib
        import json
        from reversal_lag import InvalidAuditRecord, replay_timing_files

        def sha(raw):
            return hashlib.sha256(raw).hexdigest()

        rows = [probe_row(i) for i in range(1, 66)]
        del rows[33]["evidence"]["archive"]["elapsedMs"]
        old = json.dumps(dict(schema=1, generation=64, lastSlot=64, receipts=rows[:-1])).encode()
        now = json.dumps(dict(schema=1, generation=65, lastSlot=65, receipts=rows[1:])).encode()
        header = dict(model="full-check-elapsed-ms-v1", checkpointSha256=sha(old))
        first = json.dumps(dict(header, rows=[dict(id="audit-2", bootElapsedMs=1)])).encode()
        claim = dict(id="audit-34", receiptIndex=33, archiveElapsedMs="duration")
        template = json.dumps(dict(header, rows=[claim])).encode()
        for value in (b"-1", b"86400000.000000001", b"1e-400"):
            reply = template.replace(b'"duration"', value)
            for opts in ({}, dict(request_pairs=True), dict(bounds_only=True)):
                with self.subTest(value=value, options=opts), self.assertRaises(InvalidAuditRecord) as error:
                    replay_timing_files(now, [first, reply], earlier_checkpoints=[old], **opts)
                self.assertEqual(str(error.exception),
                                 f"Invalid archive duration in timing row 0 in timing file 2 SHA256 {sha(reply)}")

        with self.assertRaises(InvalidAuditRecord) as error:
            replay_timing_files(now, [first], earlier_checkpoints=[old])
        self.assertEqual(str(error.exception), "Missing or invalid archive elapsedMs at audit-34")
        valid = template.replace(b'"duration"', b"0")
        result = replay_timing_files(now, [first, valid], earlier_checkpoints=[old])
        self.assertEqual(result["paired_costs"]["cases"], 32)

    def test_embedded_replay_rejects_nonfinite_json_before_scoring(self):
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        state = {"schema": 1, "generation": 1, "lastSlot": 1, "paused": False,
                 "receipts": [probe_row(1)], "extra": float("nan")}
        with TemporaryDirectory() as directory:
            path = Path(directory) / "checkpoint.json"
            path.write_text(json.dumps(state))
            result = subprocess.run([sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                                     "--checkpoint", str(path), "--paired-costs"], capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"Nonfinite JSON number", result.stderr)
            self.assertEqual(result.stdout, b"")

    def test_guest_startup_requires_a_successful_boot_even_without_envelope(self):
        import json
        from reversal_lag import replay_grid_orders, replay_timing_files

        row = dict(id="audit-1", mode="audit", actualMoneyMovedCents=0,
                   verifiedAt="1970-01-01T06:00:00.010Z",
                   evidence=dict(order=["archive", "boot"], archive=dict(ok=False, elapsedMs=5),
                                 boot=dict(ok=False)))
        state = dict(schema=1, generation=1, lastSlot=1, receipts=[row])

        def replay(**options):
            return replay_timing_files(json.dumps(state).encode(), [], **options)

        # With 5 ms spent on archive and an exclusive 11 ms deadline,
        # boot can take 5 ms too. A spurious startup floor used to consume
        # 4.5 ms of slack and turn this into a false boot first win.
        group = next(g for g in replay(bounds_only=True)["failure_order_groups"]
                     if "cost2p1" in g["settings"])
        self.assertTrue(group["single_timing_tie"]["fits_timing_bounds"])
        self.assertEqual(group["delay_direction"]["fixed_duration"], "unresolved")
        self.assertEqual(group["failure_delta_bounds"]["v1_delta_ms"], -19)

        boot = row["evidence"]["boot"]
        for name in ("boot", "archive"):
            diagnostic = row["evidence"][name]
            diagnostic["bootMs"] = 5
            for options in (dict(bounds_only=True), dict(request_pairs=True)):
                with self.subTest(name=name, options=options), self.assertRaisesRegex(
                        ValueError, "startup.*audit-1"):
                    replay(**options)
            boot["elapsedMs"] = 5
            with self.assertRaisesRegex(ValueError, "startup.*audit-1"):
                replay_grid_orders(state, paired_costs=True)
            del boot["elapsedMs"], diagnostic["bootMs"]

        # A measured full duration remains valid on a failed attempt.
        boot["elapsedMs"] = 5
        self.assertEqual(replay_grid_orders(state, paired_costs=True)["paired_costs"]["cases"], 1)
        boot.update(ok=True, bootMs=5)
        self.assertEqual(replay_grid_orders(state, paired_costs=True)["paired_costs"]["cases"], 1)

    def test_timing_artifacts_bind_both_probes_before_any_duration_is_attached(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_files

        row = probe_row(1)
        for check in ("archive", "boot"):
            del row["evidence"][check]["elapsedMs"]

        def timing(**fields):
            return json.dumps(dict(model="full-check-elapsed-ms-v1", checkpointSha256=digest,
                                   rows=[dict(id=row["id"], **fields)])).encode()

        raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
        digest = hashlib.sha256(raw).hexdigest()
        archive_hash = row["evidence"]["archive"]["sha256"]
        pair = timing(archiveElapsedMs=7, bootElapsedMs=11)
        archive = timing(archiveElapsedMs=7, archiveSha256=archive_hash)
        for claim in (dict(archiveSha256="0"*64), dict(debianVersion="13.8"),
                      dict(archiveSha256=None), dict(debianVersion=False)):
            bad = timing(bootElapsedMs=11, **claim)
            for files in ([archive, bad], [pair, bad], [bad, archive]):
                with self.subTest(claim=claim), self.assertRaisesRegex(ValueError, "Source mismatch in timing row 0"):
                    replay_timing_files(raw, files)
        request = replay_timing_files(raw, [archive], request_pairs=True)["timing_request"]
        reply, = request["rows"]
        self.assertEqual(reply["fields"], ["bootElapsedMs"])
        self.assertEqual(reply["archiveSha256"], archive_hash)
        self.assertEqual(reply["debianVersion"], "13.7")
        reply["bootElapsedMs"] = 11
        joined = replay_timing_files(raw, [archive, json.dumps(request).encode()])
        self.assertEqual(joined["paired_costs"], replay_timing_files(raw, [pair])["paired_costs"])
        self.assertEqual(joined["paired_costs"]["recorded"], {"elapsed_ms": 18, "v1_ms": 29})

        # A failed probe cannot establish an artifact for a reply to copy.
        row["evidence"].update(passed=False, archive={"ok": False, "error": "Archive verification failed"},
                               boot={"ok": False, "error": "Guest boot verification failed"})
        raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
        digest = hashlib.sha256(raw).hexdigest()
        pending, = replay_timing_files(raw, [], request_pairs=True)["timing_request"]["rows"]
        for key, value in (("archiveSha256", archive_hash), ("debianVersion", "13.7")):
            self.assertNotIn(key, pending)
            with self.assertRaisesRegex(ValueError, "Source mismatch in timing row 0"):
                replay_timing_files(raw, [timing(archiveElapsedMs=7, bootElapsedMs=11, **{key: value})])

    def test_timing_delivery_must_match_even_on_partial_or_redundant_replies(self):
        import hashlib
        import json
        from reversal_lag import BASELINE_SHA256, replay_timing_files

        row = probe_row(1)
        field_order(row, "archive", "baseline")
        delivery = {"status": "baseline", "digest": BASELINE_SHA256}
        row["evidence"]["delivery"] = delivery
        for check in ("archive", "boot"):
            del row["evidence"][check]["elapsedMs"]
        raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
        digest = hashlib.sha256(raw).hexdigest()

        def timing(**fields):
            return json.dumps(dict(model="full-check-elapsed-ms-v1", checkpointSha256=digest,
                                   rows=[dict(id=row["id"], **fields)])).encode()

        pair = timing(archiveElapsedMs=7, bootElapsedMs=11)
        archive = timing(archiveElapsedMs=7, delivery=delivery)
        for wrong in ({"status": "canary", "digest": "a"*64, "candidate": 2},
                      dict(delivery, digest="b"*64), dict(delivery, status="rollback"),
                      dict(delivery, candidate=0), {"status": "baseline"}, None):
            bad = timing(bootElapsedMs=11, delivery=wrong)
            for files in ([archive, bad], [pair, bad], [bad, archive]):
                with self.subTest(wrong=wrong), self.assertRaisesRegex(ValueError, "Source mismatch in timing row 0"):
                    replay_timing_files(raw, files)
        request = replay_timing_files(raw, [archive], request_pairs=True)["timing_request"]
        reply, = request["rows"]
        self.assertEqual(reply["delivery"], delivery)
        reply["bootElapsedMs"] = 11
        joined = replay_timing_files(raw, [archive, json.dumps(request).encode()])
        self.assertEqual(joined["paired_costs"], replay_timing_files(raw, [pair])["paired_costs"])
        self.assertEqual(joined["paired_costs"]["recorded"], {"elapsed_ms": 18, "v1_ms": 29})

    def test_timing_delivery_rejects_boolean_candidate_aliases(self):
        import json
        from reversal_lag import replay_timing_files

        for candidate in (0, 1):
            row = probe_row(1)
            # Cold history selects boot at width 2 and archive at width 4.
            field_order(row, "archive" if candidate else "boot", "canary", candidate)
            del row["evidence"]["archive"]["elapsedMs"]
            raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
            request = replay_timing_files(raw, [], request_pairs=True)["timing_request"]
            reply, = request["rows"]
            self.assertEqual(reply.get("delivery"), row["evidence"]["delivery"])
            reply["archiveElapsedMs"] = 7
            self.assertEqual(replay_timing_files(raw, [json.dumps(request).encode()])["paired_costs"]["cases"], 1)
            for wrong in (bool(candidate), 1 - candidate):
                reply["delivery"]["candidate"] = wrong
                with self.subTest(wrong=wrong), self.assertRaisesRegex(ValueError, "Source mismatch in timing row 0"):
                    replay_timing_files(raw, [json.dumps(request).encode()])

    def test_returned_timings_match_the_recorded_attempt_before_scoring(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_files

        row = probe_row(1)
        row["verifiedAt"] = "1970-01-01T06:00:01.000Z"
        for check in ("archive", "boot"):
            del row["evidence"][check]["elapsedMs"]
        raw = json.dumps(dict(schema=1, generation=1, lastSlot=1, receipts=[row])).encode()
        digest = hashlib.sha256(raw).hexdigest()

        def timing(**fields):
            return json.dumps(dict(model="full-check-elapsed-ms-v1", checkpointSha256=digest,
                                   rows=[dict(id="audit-1", **fields)])).encode()

        pair = dict(archiveElapsedMs=7, bootElapsedMs=11)
        claim = dict(verifiedAt=row["verifiedAt"], order=["archive", "boot"], bootMs=1,
                     archiveOk=True, bootOk=True)
        legacy = replay_timing_files(raw, [timing(**pair)])
        partial = timing(archiveElapsedMs=7, **claim)
        joined = replay_timing_files(raw, [partial, timing(bootElapsedMs=11, **claim)])
        self.assertEqual(joined["paired_costs"], legacy["paired_costs"])
        self.assertEqual(joined["paired_costs"]["recorded"], {"elapsed_ms": 18, "v1_ms": 29})

        # A matching ID and digest do not resolve a contradictory attempt.
        # Check even a redundant file arriving after a complete pair.
        for change in (dict(verifiedAt="1970-01-01T06:00:01.001Z"), dict(verifiedAt=None),
                       dict(order=["boot", "archive"]), dict(bootMs=2), dict(bootMs=True),
                       dict(archiveOk=False), dict(bootOk=False), dict(archiveOk=1),
                       dict(bootOk=1.0), dict(archiveOk=None), dict(bootOk="true")):
            bad = {**claim, **change}
            with self.subTest(change=change):
                for inputs in ([timing(**pair, **bad)], [partial, timing(bootElapsedMs=11, **bad)],
                               [timing(**pair), timing(archiveElapsedMs=7, **bad)]):
                    with self.assertRaisesRegex(ValueError, "Source mismatch in timing row 0"):
                        replay_timing_files(raw, inputs)

    def test_timing_file_rejects_ambiguous_or_incomplete_pairs(self):
        import hashlib
        import json
        from reversal_lag import replay_timing_file

        row = probe_row(1)
        del row["evidence"]["boot"]["elapsedMs"]
        raw = json.dumps({"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}).encode()
        timing = {"id": "audit-1", "bootElapsedMs": 5}
        source = {"model": "full-check-elapsed-ms-v1", "checkpointSha256": hashlib.sha256(raw).hexdigest()}
        for rows in ([], [timing, timing], [dict(timing, id="audit-2")], [dict(timing, receiptIndex=False)],
                     [dict(timing, checkpointSha256="0" * 64)], [dict(timing, fields=["archiveElapsedMs"])],
                     [dict(timing, fields=["bootElapsedMs"] * 2)], [dict(timing, bootElapsedMs=0.4)],
                     [dict(timing, bootElapsedMs=None)], [dict(timing, archiveElapsedMs=True)],
                     [{"id": "audit-1", "bootMs": 5}]):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                replay_timing_file(raw, json.dumps(dict(source, rows=rows)).encode())
        valid = json.dumps(dict(source, rows=[dict(timing, archiveElapsedMs=1)])).encode()
        replay_timing_file(raw, valid)
        for bad in (valid.replace(b'": 1}', b'": 1.00000000000000001}'),
                    valid.replace(b'"bootElapsedMs": 5', b'"bootElapsedMs": 3, "bootElapsedMs": 5'),
                    valid.replace(b'-ms-v1', b'-ms-v2'),
                    valid.replace(b'"model"', b'"extra": NaN, "model"')):
            with self.assertRaises(ValueError):
                replay_timing_file(raw, bad)

        for broken in (None, {}, {"boot": None}, {"boot": {}, "archive": False}):
            changed = json.dumps({"receipts": [dict(row, evidence=broken)]}).encode()
            data = dict(source, checkpointSha256=hashlib.sha256(changed).hexdigest(),
                        rows=[dict(timing, archiveElapsedMs=1)])
            with self.subTest(broken=broken), self.assertRaisesRegex(ValueError, "Missing diagnostic"):
                replay_timing_file(changed, json.dumps(data).encode())

    def test_paired_cli_preserves_decimal_ties_and_direction(self):
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        # Both checks fail twice. Archive first costs 10.3 + 10, and
        # boot first costs 10.1 + 10.2. Only the signed delta can retain
        # differences smaller than the output precision of either total.
        rows = [{"id": f"audit-{i}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "evidence": {"order": ["archive", "boot"],
                              "archive": {"ok": False, "elapsedMs": archive},
                              "boot": {"ok": False, "elapsedMs": boot}}}
                for i, (archive, boot) in enumerate([(10.3, 10.1), (10, 10.2)])]
        data = json.dumps({"schema": 1, "generation": 2, "lastSlot": 1, "receipts": rows})
        with TemporaryDirectory() as directory:
            path = Path(directory) / "checkpoint.json"
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                       "--checkpoint", str(path), "--paired-costs"]
            for duration, expected in (("10.2", 0), ("10.2000000000000001", 1e-16),
                                       ("10.1999999999999999", -1e-16)):
                with self.subTest(duration=duration):
                    path.write_text(data.replace("10.2", duration))
                    costs = json.loads(subprocess.check_output(command))["paired_costs"]
                    group = next(g for g in costs["groups"] if "cost2p8" in g["settings"])
                    self.assertEqual(group["elapsed_delta_ms"], expected)
                    self.assertEqual(group["v1_delta_ms"], -38)

            path.write_text(data.replace("10.2", "10.2" + "0" * 330 + "1"))
            result = subprocess.run(command, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"difference too small", result.stderr)
            self.assertEqual(result.stdout, b"")

    def test_paired_cost_cli_rejects_missing_or_rounded_evidence(self):
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        with TemporaryDirectory() as directory:
            path = Path(directory) / "checkpoint.json"
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                       "--checkpoint", str(path), "--paired-costs"]
            row = {"id": "audit-1", "mode": "audit", "actualMoneyMovedCents": 0,
                   "evidence": {"order": ["archive", "boot"], "archive": {"ok": False, "elapsedMs": 3},
                                "boot": {"ok": True, "bootMs": 10, "elapsedMs": 9.5}}}
            data = json.dumps({"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]})
            path.write_text(data)
            costs = json.loads(subprocess.check_output(command))["paired_costs"]
            self.assertEqual(costs["recorded"], {"elapsed_ms": 3, "v1_ms": 24})
            for bad in (data.replace(', "elapsedMs": 9.5', ''),
                        data.replace('9.5', '9.49999999999999999'),
                        data.replace('9.5', '86400000.000000001'),
                        data.replace('"elapsedMs": 3', '"elapsedMs": 1e-400')):
                path.write_text(bad)
                result = subprocess.run(command, capture_output=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b"")

    def test_partial_history_bounds_require_feasible_timings(self):
        from reversal_lag import replay_grid_orders

        evidence = {"order": ["archive", "boot"], "archive": {"ok": False},
                    "boot": {"ok": True, "bootMs": 2316}}
        row = {"id": "audit-1", "mode": "audit", "actualMoneyMovedCents": 0,
               "verifiedAt": "1970-01-01T06:00:00.010Z", "evidence": evidence}
        checkpoint = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}
        # Startup alone cannot fit. Neither full duration is available.
        with self.assertRaisesRegex(ValueError, "completion.*audit-1"):
            replay_grid_orders(checkpoint)
        row["verifiedAt"] = "1970-01-01T06:00:02.315Z"
        report = replay_grid_orders(checkpoint)
        self.assertNotIn("paired_costs", report)
        with self.assertRaisesRegex(ValueError, "archive elapsedMs"):
            replay_grid_orders(checkpoint, paired_costs=True)
        # The known archive and review work share the remaining 0.5 ms.
        evidence["archive"]["elapsedMs"] = 0.25
        evidence["review"] = {"version": 1, "steps": [{"latencyMs": 0.25}]}
        with self.assertRaisesRegex(ValueError, "completion.*audit-1"):
            replay_grid_orders(checkpoint)
        evidence["review"]["steps"][0]["latencyMs"] = 0.125
        # Reserve the 375 us of known work from the upper endpoint only.
        changed = next(g for g in report["failure_order_groups"] if "cost2p8" in g["settings"])
        self.assertEqual(changed["failure_delta_bounds"]["upper_us"], 2316000)
        changed["failure_delta_bounds"]["upper_us"] = 2315625
        # The 250 us archive also raises the gap floor by 62.5 us for
        # every group. The 125 us review is outside reporting time.
        for group in report["failure_order_groups"]:
            target = group["target_25pct"]
            self.assertEqual(target["gap_lower_us"], group["failure_delta_bounds"]["lower_us"])
            target["gap_lower_us"] += 62
            target["ruled_out"] = True
        # The partial archive timing leaves just the boot duration missing.
        failure, = report["failure_replay_window"]
        self.assertEqual(failure["missing_checks"], ["archive", "boot"])
        failure["missing_checks"] = ["boot"]
        for coverage in report["failure_pair_coverage"].values():
            gap, = coverage["missing_by_slot"]
            self.assertEqual(gap["missing_checks"], ["archive", "boot"])
            gap["missing_checks"] = ["boot"]
            coverage["minimum_timing_recovery"]["missing_durations"] = 1
        self.assertEqual(replay_grid_orders(checkpoint), report)
        evidence["archive"]["elapsedMs"] = False
        with self.assertRaisesRegex(ValueError, "archive elapsedMs"):
            replay_grid_orders(checkpoint)

    def test_partial_cli_preserves_fractional_completion_boundary(self):
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        with TemporaryDirectory() as directory:
            path = Path(directory) / "checkpoint.json"
            command = [sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                       "--checkpoint", str(path)]
            row = {"id": "audit-1", "mode": "audit", "verifiedAt": "1970-01-01T06:00:00.009Z",
                   "evidence": {"order": ["archive", "boot"], "archive": {"ok": False, "elapsedMs": 0.5},
                                "boot": {"ok": True, "bootMs": 10}}}
            data = json.dumps({"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]})
            path.write_text(data.replace("0.5", "0.499999999999999999"))
            self.assertNotIn("paired_costs", json.loads(subprocess.check_output(command)))
            path.write_text(data)
            result = subprocess.run(command, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"completion interval at audit-1", result.stderr)
            self.assertEqual(result.stdout, b"")

    def test_paired_timeline_reserves_both_probes_and_review_after_failure(self):
        from decimal import Decimal
        from reversal_lag import replay_grid_orders

        evidence = {"order": ["archive", "boot"], "archive": {"ok": False, "elapsedMs": 7},
                    "boot": {"ok": True, "elapsedMs": 3}}
        row = {"id": "audit-1", "mode": "audit", "actualMoneyMovedCents": 0,
               "verifiedAt": "1970-01-01T06:00:00.010Z", "evidence": evidence}
        checkpoint = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}

        def replay():
            return replay_grid_orders(checkpoint, paired_costs=True)["paired_costs"]

        # The first failure reports at 7 ms. Both probes and review must
        # finish strictly before 11 ms, even for very small decimal margins.
        evidence["boot"]["elapsedMs"] = 4
        with self.assertRaisesRegex(ValueError, "completion"):
            replay()
        evidence["boot"]["elapsedMs"] = Decimal("3.999999999999999999")
        self.assertEqual(replay()["recorded"]["elapsed_ms"], 7)
        evidence["review"] = {"version": 1, "steps": [{"latencyMs": 0}, {"latencyMs": Decimal("1e-18")}]}
        with self.assertRaisesRegex(ValueError, "completion"):
            replay()
        del evidence["review"]
        for stamp in (None, "1970-01-01T06:00:00Z", "1970-01-01T05:59:59.999Z"):
            row["verifiedAt"] = stamp
            with self.assertRaises(ValueError):
                replay()

    def test_paired_timeline_shares_fractional_slack_across_receipts(self):
        from reversal_lag import replay_grid_orders

        def replay(rows):
            return replay_grid_orders({"schema": 1, "generation": len(rows),
                                       "lastSlot": len(rows) - 1, "receipts": rows}, paired_costs=True)

        # Three completions in one millisecond. Only the first audit can
        # spend time before that millisecond. A missing middle timestamp
        # does not free the time spent running its probes.
        rows = [{"id": f"audit-{i}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "verifiedAt": "1970-01-01T12:00:00.000Z",
                 "evidence": {"order": ["boot", "archive"], "archive": {"ok": True, "elapsedMs": 0.25},
                              "boot": {"ok": False, "elapsedMs": 0.25}}} for i in range(3)]
        with self.assertRaisesRegex(ValueError, "completion"):
            replay(rows)
        del rows[1]["verifiedAt"]
        with self.assertRaisesRegex(ValueError, "completion"):
            replay(rows)
        rows[2]["verifiedAt"] = "1970-01-01T12:00:00.001Z"
        self.assertEqual(replay(rows)["paired_costs"]["cases"], 3)

    def test_eviction_requires_distinct_slots_before_the_retained_window(self):
        import hashlib
        import json
        from reversal_lag import replay_grid_orders, replay_timing_file

        # A late gap cannot supply a missing predecessor before slot zero.
        rows = [probe_row(i) for i in range(63)] + [probe_row(100)]
        del rows[0]["evidence"]["archive"]["elapsedMs"]
        state = {"schema": 1, "generation": 64, "lastSlot": 100, "receipts": rows}
        with self.assertRaisesRegex(ValueError, "archive elapsedMs"):
            replay_grid_orders(state, paired_costs=True)
        # A fictitious eviction would turn the incomplete pair into warmup.
        state["generation"] = 65
        raw = json.dumps(state).encode()
        timing = json.dumps({"model": "full-check-elapsed-ms-v1",
                             "checkpointSha256": hashlib.sha256(raw).hexdigest(),
                             "rows": []}).encode()
        with self.assertRaisesRegex(ValueError, "evicted"):
            replay_timing_file(raw, timing)
        # Slot zero is available for one real predecessor, but never two.
        for i, row in enumerate(rows[:-1], 1):
            row["id"] = f"audit-{i}"
        report = replay_grid_orders(state, paired_costs=True)
        self.assertEqual(report["paired_costs"]["cases"], 32)
        state["generation"] = 66
        with self.assertRaisesRegex(ValueError, "evicted"):
            replay_grid_orders(state, paired_costs=True)

    def test_last_warmup_completion_constrains_first_scored_pair(self):
        from reversal_lag import replay_grid_orders

        rows = [{"id": f"audit-{i + 1}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "evidence": {"order": ["archive", "boot"], "archive": {"ok": True},
                              "boot": {"ok": True}}} for i in range(64)]
        for row in rows[32:]:
            for name in ("archive", "boot"):
                row["evidence"][name]["elapsedMs"] = 1
        checkpoint = {"schema": 1, "generation": 65, "lastSlot": 64, "receipts": rows}
        rows[31]["verifiedAt"] = "1970-01-09T06:00:00.010Z"
        rows[32]["verifiedAt"] = "1970-01-09T06:00:00.011Z"
        with self.assertRaisesRegex(ValueError, "completion"):
            replay_grid_orders(checkpoint, paired_costs=True)
        rows[32]["verifiedAt"] = "1970-01-09T06:00:00.012Z"
        costs = replay_grid_orders(checkpoint, paired_costs=True)["paired_costs"]
        self.assertEqual(costs["cases"], 32)
        self.assertEqual(costs["recorded"], {"elapsed_ms": 64, "v1_ms": 32 * 29})

    def test_warmup_verdict_cannot_manufacture_a_paired_improvement(self):
        from reversal_lag import replay_grid_orders

        # Three recent archive failures leave cost16p1 on boot first.
        # A fourth flips the first scored choice, skipping 99 ms of boot
        # before the archive failure. Later scored receipts all pass.
        rows = [{"id": f"audit-{i+1}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "evidence": {"order": ["boot", "archive"], "passed": i not in (28, 29, 30, 32),
                              "archive": {"ok": i not in (28, 29, 30, 32)}, "boot": {"ok": True}}}
                for i in range(64)]
        for i, row in enumerate(rows[32:], 32):
            row["evidence"]["archive"]["elapsedMs"] = 1
            row["evidence"]["boot"]["elapsedMs"] = 99 if i == 32 else 1
        checkpoint = {"schema": 1, "generation": 65, "lastSlot": 64, "receipts": rows}

        def delta():
            costs = replay_grid_orders(checkpoint, paired_costs=True)["paired_costs"]
            self.assertEqual(costs["recorded"]["elapsed_ms"], 162)
            return next(g["elapsed_delta_ms"] for g in costs["groups"] if "cost16p1" in g["settings"])

        self.assertEqual(delta(), 0)
        last = rows[31]["evidence"]
        last["archive"]["ok"] = False
        last["passed"] = False
        self.assertEqual(delta(), -99)
        for invalid in (True, 0, None, "false"):
            last["passed"] = invalid
            for paired in (False, True):
                with self.subTest(invalid=invalid, paired=paired), self.assertRaisesRegex(ValueError, "audit-32"):
                    replay_grid_orders(checkpoint, paired_costs=paired)

    def test_partial_envelope_cannot_bypass_internal_evidence_checks(self):
        import json
        from reversal_lag import replay_grid_orders, replay_timing_files

        for omitted in ("provider", "version"):
            row = probe_row(1)
            del row[omitted]
            state = dict(schema=1, generation=1, lastSlot=1, receipts=[row])
            # Older records can omit either identifier if evidence is complete.
            report = replay_grid_orders(state, paired_costs=True)
            self.assertEqual(report["paired_costs"]["cases"], 1)
            evidence = row["evidence"]
            del evidence["passed"]
            with self.assertRaisesRegex(ValueError, "audit-1"):
                replay_grid_orders(state, paired_costs=True)
            with self.assertRaisesRegex(ValueError, "audit-1"):
                replay_timing_files(json.dumps(state).encode(), [], request_pairs=True)

            # A startup bound and two elapsed times cannot replace probe results.
            evidence.update(passed=True, archive=dict(ok=True, elapsedMs=1),
                            boot=dict(ok=True, bootMs=1, elapsedMs=1))
            with self.assertRaisesRegex(ValueError, "audit-1"):
                replay_grid_orders(state, paired_costs=True)

            # A partial receipt cannot pass through warmup without a zero amount.
            rows = [probe_row(i) for i in range(1, 65)]
            del rows[0][omitted], rows[0]["actualMoneyMovedCents"]
            with self.assertRaisesRegex(ValueError, "audit-1$"):
                replay_grid_orders(dict(schema=1, generation=65, lastSlot=64, receipts=rows))

    def test_internal_audit_history_requires_consistent_verdict_and_zero_amounts(self):
        from reversal_lag import replay_grid_orders

        rows = [probe_row(slot) for slot in range(1, 65)]
        checkpoint = {"schema": 1, "generation": 65, "lastSlot": 64, "receipts": rows}
        for row in (rows[31], rows[32]):
            del row["evidence"]["passed"]
            with self.assertRaisesRegex(ValueError, row["id"]):
                replay_grid_orders(checkpoint, paired_costs=True)
            row["evidence"]["passed"] = True
            for field, invalid in (("provider", "other"), ("version", True), ("version", 2)):
                original = row[field]
                row[field] = invalid
                with self.assertRaisesRegex(ValueError, row["id"]):
                    replay_grid_orders(checkpoint, paired_costs=True)
                row[field] = original
            del row["actualMoneyMovedCents"]
            with self.assertRaisesRegex(ValueError, row["id"]):
                replay_grid_orders(checkpoint, paired_costs=True)
            for field in ("actualMoneyMovedCents", "simulatedNetCents", "simulatedCostCents"):
                for value in (1, False):
                    row[field] = value
                    with self.assertRaisesRegex(ValueError, row["id"]):
                        replay_grid_orders(checkpoint, paired_costs=True)
                row[field] = 0
        self.assertEqual(replay_grid_orders(checkpoint, paired_costs=True)["paired_costs"]["cases"], 32)

    def test_probe_errors_cannot_be_erased_by_flipping_verdicts(self):
        from reversal_lag import replay_grid_orders

        for check, error in (("archive", "Archive verification failed"),
                             ("boot", "Guest boot verification failed")):
            row = probe_row(1)
            state = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}
            evidence = row["evidence"]
            evidence[check] = {"ok": False, "elapsedMs": 1, "error": error}
            evidence["passed"] = False
            for paired in (False, True):
                self.assertEqual(replay_grid_orders(state, paired_costs=paired)["failed_slots"], [1])
            evidence[check]["ok"] = evidence["passed"] = True
            for paired in (False, True):
                with self.assertRaisesRegex(ValueError, "audit-1"):
                    replay_grid_orders(state, paired_costs=paired)

    def test_probe_fields_still_checked_without_envelope(self):
        from reversal_lag import replay_grid_orders

        row = probe_row(1)
        del row["version"], row["provider"]
        state = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}
        evidence = row["evidence"]
        evidence["passed"] = False
        evidence["boot"] = {"ok": False, "elapsedMs": 1}
        for detail in ({}, {"error": "Archive verification failed"}, {"error": "unknown"}):
            evidence["boot"].update(detail)
            with self.assertRaisesRegex(ValueError, "boot probe evidence at audit-1"):
                replay_grid_orders(state)

    def test_probe_payload_checked_before_warmup_and_scoring(self):
        from reversal_lag import replay_grid_orders

        rows = [probe_row(slot) for slot in range(1, 65)]
        state = {"schema": 1, "generation": 65, "lastSlot": 64, "receipts": rows}
        for slot, paired in product((32, 33), (False, True)):
            for check, patch in (("archive", {"sha256": "0" * 64}),
                                 ("archive", {"bytes": 4459465}),
                                 ("archive", {"runtime": "other"}),
                                 ("boot", {"debianVersion": "13.7x"}),
                                 ("boot", {"error": None}),
                                 ("boot", {"ok": False, "error": "Guest boot verification failed"})):
                evidence = rows[slot - 1]["evidence"]
                evidence[check].update(patch)
                evidence["passed"] = evidence[check]["ok"]
                with self.subTest(slot=slot, paired=paired, patch=patch):
                    with self.assertRaisesRegex(ValueError, f"audit-{slot}"):
                        replay_grid_orders(state, paired_costs=paired)
                rows[slot - 1] = probe_row(slot)
            del rows[slot - 1]["evidence"]["boot"]["bootMs"]
            with self.assertRaisesRegex(ValueError, f"audit-{slot}"):
                replay_grid_orders(state, paired_costs=paired)
            rows[slot - 1] = probe_row(slot)

    def test_hidden_suffix_scores_match_explicit_grid_histories(self):
        from reversal_lag import grid_archive_first, validate_field_orders

        pairs = list(product((False, True), repeat=2))
        orders = (["archive", "boot"], ["boot", "archive"])
        # Change settings between decisions so the requested suffixes
        # can grow as well as shrink. Enumerate every possible claim.
        for candidate in range(20):
            ids = (candidate, (candidate + 1) % 20, (candidate + 4) % 20)
            rows = [{"id": f"audit-{i}", "evidence": {
                "delivery": {"status": "canary", "candidate": c, "digest": f"{i:064x}"}}}
                    for i, c in enumerate(ids)]
            for evicted in range(4):
                for observed in product(pairs, repeat=2):
                    feasible = set()
                    for prefix in product(pairs, repeat=evicted):
                        decisions = []
                        for i, c in enumerate(ids):
                            width, prior = WIDTHS[c % 5], PRIORS[c // 5]
                            history = (prefix + observed[:i])[-width:]
                            decisions.append(grid_archive_first(history, width, prior))
                        feasible.add(tuple(decisions))
                    for claim in product((True, False), repeat=3):
                        for row, first in zip(rows, claim, strict=True):
                            row["evidence"]["order"] = orders[0 if first else 1]
                        try:
                            validate_field_orders(rows, observed, evicted)
                        except ValueError as error:
                            self.assertIn("field order", str(error))
                            accepted = False
                        else:
                            accepted = True
                        self.assertEqual(accepted, claim in feasible, (ids, evicted, observed, claim))

    def test_active_predecessor_must_still_be_visible(self):
        from reversal_lag import validate_field_orders
        outcomes = [(False, True)] * 3 + [(True, True)] * 61
        rows = [{"id": f"audit-{100 + 4*i}", "evidence": {"passed": all(pair)}}
                for i, pair in enumerate(outcomes)]

        def field(i, digest, status, candidate, order):
            rows[i]["evidence"].update(order=order, delivery={
                "status": status, "digest": digest * 64, "candidate": candidate})

        # Width four requires a fourth archive failure immediately before
        # retention. At index 63 that is the only evicted row still visible.
        field(3, "a", "canary", 1, ["archive", "boot"])
        field(63, "b", "active", 0, ["boot", "archive"])
        with self.assertRaisesRegex(ValueError, "field order"):
            validate_field_orders(rows, outcomes, 2)
        # At 62 the older pass is visible. Its successor at 63 can then
        # rely on the retained success at 62, even across gaps in slots.
        field(62, "b", "active", 0, ["boot", "archive"])
        validate_field_orders(rows, outcomes, 2)
        for status, candidate in (("canary", 0), ("active", 1)):
            field(63, "b", status, candidate, ["boot", "archive"])
            with self.assertRaisesRegex(ValueError, "Conflicting field order"):
                validate_field_orders(rows, outcomes, 2)
        field(63, "b", "active", 0, ["boot", "archive"])
        rows[62]["evidence"]["passed"] = False
        outcomes[62] = (True, False)
        with self.assertRaisesRegex(ValueError, "Fenced field order"):
            validate_field_orders(rows, outcomes, 2)
        rows[62]["evidence"].update(passed=True, order=["archive", "boot"],
                                    delivery={"status": "rollback", "digest": "b" * 64})
        outcomes[62] = (True, True)
        with self.assertRaisesRegex(ValueError, "Fenced field order"):
            validate_field_orders(rows, outcomes, 2)

    def test_timing_join_checks_field_order_against_recovered_outcomes(self):
        import hashlib
        import json
        from reversal_lag import replay_grid_orders, replay_timing_files

        rows = [probe_row(3*i) for i in range(1, 67)]
        # Only generation 3 is in both windows. Its timing comes from
        # the old file. The first field decision is in generation 4.
        del rows[2]["evidence"]["boot"]["elapsedMs"]
        current = {"schema": 1, "generation": 66, "lastSlot": 198, "receipts": rows[2:]}

        def replay():
            old = json.dumps({"schema": 1, "generation": 3, "lastSlot": 9, "receipts": rows[:3]}).encode()
            data = json.dumps({"model": "full-check-elapsed-ms-v1",
                               "checkpointSha256": hashlib.sha256(old).hexdigest(),
                               "rows": [{"id": "audit-9", "bootElapsedMs": 1}]}).encode()
            return replay_timing_files(json.dumps(current).encode(), [data], earlier_checkpoints=[old])

        # With two unknown predecessors, boot first is possible. But
        # three known passes force cost8p1 to pick archive first.
        field_order(rows[3], "boot", "canary")
        replay_grid_orders(current, paired_costs=True)
        with self.assertRaisesRegex(ValueError, "field order history at audit-12"):
            replay()
        field_order(rows[3], "archive", "canary")
        self.assertEqual(replay()["paired_costs"]["cases"], 32)

        # A previously unknown pass cannot stand in for this digest
        # when the recovered receipt shows no trial of that policy.
        field_order(rows[3], "archive", "active")
        replay_grid_orders(current, paired_costs=True)
        with self.assertRaisesRegex(ValueError, "successful predecessors"):
            replay()
        field_order(rows[0], "archive", "canary")
        self.assertEqual(replay()["paired_costs"]["cases"], 32)

        rows[0] = probe_row(3)
        rows[0]["evidence"].update(passed=False, boot={
            "ok": False, "elapsedMs": 1, "error": "Guest boot verification failed"})
        field_order(rows[3], "boot", "canary")
        self.assertEqual(replay()["paired_costs"]["cases"], 32)

    def test_joined_admission_uses_only_the_previous_64_receipts(self):
        from reversal_lag import validate_field_orders
        rows = [probe_row(2*i) for i in range(66)]
        outcomes = [(True, True)] * len(rows)
        field_order(rows[0], "boot", "canary", 0)
        field_order(rows[64], "boot", "active", 0)
        validate_field_orders(rows, outcomes, 0)
        # One more observation removes the only successful predecessor.
        rows[64] = probe_row(128)
        field_order(rows[65], "boot", "active", 0)
        with self.assertRaisesRegex(ValueError, "successful predecessors"):
            validate_field_orders(rows, outcomes, 0)
        field_order(rows[65], "boot", "canary", 0)
        validate_field_orders(rows, outcomes, 0)
        field_order(rows[0], "archive", "rollback")
        rows[0]["evidence"]["delivery"] = {"status": "rollback", "digest": "a"*64}
        validate_field_orders(rows, outcomes, 0)
        field_order(rows[64], "boot", "canary", 0)
        with self.assertRaisesRegex(ValueError, "Fenced field order"):
            validate_field_orders(rows, outcomes, 0)

    def test_field_orders_must_share_one_evicted_history(self):
        from reversal_lag import replay_grid_orders

        rows = [probe_row(100 + 3*i) for i in range(64)]
        state = {"schema": 1, "generation": 65, "lastSlot": 289, "receipts": rows}

        def record(i, first):
            field_order(rows[i], first, "active" if i else "canary")

        # cost8p1 can start with either order. The first retained pair passes.
        # Boot first requires a hidden boot failure, while archive first on
        # the very next generation requires that same hidden boot to pass.
        record(0, "boot")
        record(1, "archive")
        for paired in (False, True):
            with self.assertRaisesRegex(ValueError, "field order"):
                replay_grid_orders(state, paired_costs=paired)
        for first in ("boot", "archive"):
            record(0, first)
            record(1, first)
            self.assertEqual(replay_grid_orders(state, paired_costs=True)["paired_costs"]["cases"], 32)
        # The sole evicted receipt must have passed for this digest to
        # start active. A boot failure there would have forced rollback.
        record(0, "boot")
        record(1, "boot")
        rows[0]["evidence"]["delivery"]["status"] = "active"
        for paired in (False, True):
            with self.assertRaisesRegex(ValueError, "field order"):
                replay_grid_orders(state, paired_costs=paired)
        # Two evicted receipts can supply a pass and a separate failure.
        state["generation"] = 66
        replay_grid_orders(state, paired_costs=True)
        # A second active digest needs its own prior pass. The same
        # success cannot also serve as the second digest's predecessor.
        rows[1]["evidence"]["delivery"]["digest"] = "b" * 64
        with self.assertRaisesRegex(ValueError, "field order"):
            replay_grid_orders(state)
        state["generation"] = 67
        replay_grid_orders(state)
        state["generation"] = 65
        record(0, "archive")
        record(1, "archive")
        # Once the evicted receipt leaves the window, only paired passes remain.
        record(8, "archive")
        with self.assertRaisesRegex(ValueError, "field order"):
            replay_grid_orders(state)
        record(8, "boot")
        replay_grid_orders(state)
        for invalid in (True, -1, 20, "2", None):
            rows[8]["evidence"]["delivery"]["candidate"] = invalid
            with self.assertRaisesRegex(ValueError, "candidate"):
                replay_grid_orders(state)

    def test_failure_contrast_rank_on_a_two_audit_reversal(self):
        from reversal_lag import replay_grid_orders

        # Boot fails, then archive fails. The frozen grid produces three
        # traces: BB, AB and AA. The BB to AA difference is the sum of
        # the other two, even though all three comparisons are distinct.
        rows = [{"id": f"audit-{i}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "evidence": {"order": ["archive", "boot"],
                              "archive": {"ok": i == 0, "elapsedMs": 3},
                              "boot": {"ok": i == 1, "elapsedMs": 2}}}
                for i in range(2)]
        state = {"schema": 1, "generation": 2, "lastSlot": 1, "receipts": rows}
        full = replay_grid_orders(state, paired_costs=True)["failure_pair_coverage"]
        grid = full["within_grid"]
        self.assertEqual(grid["fully_paired_disagreements"], 119)
        self.assertEqual(grid["distinct_contrasts"], 3)
        self.assertEqual(grid["contrast_rank"], 2)
        self.assertEqual(grid["fully_paired_rank"], 2)
        self.assertEqual(full["versus_recorded"]["fully_paired_rank"], 2)

        del rows[1]["evidence"]["boot"]["elapsedMs"]
        partial = replay_grid_orders(state)["failure_pair_coverage"]
        self.assertEqual(partial["within_grid"]["contrast_rank"], 2)
        self.assertEqual(partial["within_grid"]["fully_paired_rank"], 1)
        with self.assertRaisesRegex(ValueError, "audit-1"):
            replay_grid_orders(state, paired_costs=True)

    def test_failure_contrast_rank_preserves_sign_over_the_rationals(self):
        from reversal_lag import failure_pair_coverage

        # The three pair sums have determinant 2. Modulo two they would
        # have rank two. Against each other they span just two differences.
        groups = {(1, 2): ["A"], (1, 3): ["B"], (2, 3): ["C"]}
        times = {(i, check): 0 for i in (1, 2, 3) for check in ("archive", "boot")}
        full = failure_pair_coverage(groups, times, set())
        self.assertEqual(full["versus_recorded"]["fully_paired_rank"], 3)
        self.assertEqual(full["within_grid"]["fully_paired_rank"], 2)

    def test_failure_contrasts_cancel_shared_orders_and_keep_relative_sign(self):
        from reversal_lag import failure_pair_coverage

        # A and B differ only on 1, as do C and D in reverse. The two
        # diagonals both differ on 1 and 2, but sum and difference are
        # distinct contrasts. Losing relative sign would count only three.
        groups = {(): ["A"], (1,): ["B"], (1, 2): ["C"], (2,): ["D"]}
        times = {(1, "archive"): 0, (1, "boot"): 4, (2, "boot"): 4}
        grid = failure_pair_coverage(groups, times, set())["within_grid"]
        self.assertEqual(grid["fully_paired_disagreements"], 2)
        self.assertEqual(grid["distinct_contrasts"], 4)
        self.assertEqual(grid["fully_paired_contrasts"], 1)
        self.assertEqual(grid["distinct_failure_slots_compared"], 2)
        times[2, "archive"] = 0
        full = failure_pair_coverage(groups, times, set())
        self.assertEqual(full["within_grid"]["fully_paired_contrasts"], 4)
        self.assertEqual(full["versus_recorded"]["fully_paired_contrasts"], 3)
        self.assertEqual(full, failure_pair_coverage(dict(reversed(groups.items())), times, set()))

    def test_equal_recovery_cost_prefers_more_independent_contrasts(self):
        from reversal_lag import failure_pair_coverage

        # Slot 1 covers three copies of the same comparison. Slot 2
        # covers two distinct directions because slot 3 is already timed.
        groups = {(1,): ["A", "B", "C"], (2,): ["D"], (2, 3): ["E"]}
        times = {(1, "archive"): 1, (2, "boot"): 1, (3, "archive"): 2, (3, "boot"): 2}
        report = failure_pair_coverage(groups, times, set())["versus_recorded"]
        self.assertEqual(report["minimum_timing_recovery"], {
            "slots": [2], "missing_durations": 1, "additional_comparisons": 2, "additional_rank": 2})

    def test_minimum_timing_recovery_agrees_with_exhaustive_subsets(self):
        from reversal_lag import failure_pair_coverage

        # Every incomplete comparison against the log lacks two pairs.
        # Recovering just the most frequent slot enables nothing.
        groups = {(1, 2): ["A", "B", "C"], (1, 3): ["D"], (1, 3, 4): ["E"], (4,): ["F"]}
        times = {(1, "archive"): 1, (3, "boot"): 2, (4, "archive"): 3, (4, "boot"): 4}
        missing = [(1, "boot"), (2, "archive"), (2, "boot"), (3, "archive")]
        report = failure_pair_coverage(groups, times, set())
        # The slot 4 contrast is already covered. Adding slots 1 and 3
        # gives two comparisons but just one extra dimension.
        self.assertEqual(report["versus_recorded"]["minimum_timing_recovery"], {
            "slots": [1, 3], "missing_durations": 2, "additional_comparisons": 2, "additional_rank": 1})

        for mask in range(1 << len(missing)):
            known = dict(times)
            known.update((key, 0) for i, key in enumerate(missing) if mask & (1 << i))
            absent = [key for key in missing if key not in known]
            before = failure_pair_coverage(groups, known, set())
            for scope, counts in before.items():
                choices = []
                for size in range(1, len(absent) + 1):
                    for subset in combinations(absent, size):
                        filled = known | dict.fromkeys(subset, 0)
                        after = failure_pair_coverage(groups, filled, set())[scope]
                        gain = after["fully_paired_rank"] - counts["fully_paired_rank"]
                        added = after["fully_paired_disagreements"] - counts["fully_paired_disagreements"]
                        if added:
                            choices.append((size, -gain, -added, sorted({s for s, _ in subset})))
                    if choices:
                        break
                expected = None
                if choices:
                    size, rank, count, slots = min(choices)
                    expected = {"slots": slots, "missing_durations": size,
                                "additional_comparisons": -count, "additional_rank": -rank}
                self.assertEqual(counts["minimum_timing_recovery"], expected, (mask, scope))

    def test_failure_pair_coverage_counts_comparisons_not_rows(self):
        from reversal_lag import failure_pair_coverage

        # Four settings, three distinct traces. One complete disagreement
        # cannot compensate for a missing pair on another slot.
        groups = {(): ["A", "B"], (1, 3): ["C"], (1, 2): ["D"]}
        times = {(1, "archive"): 0, (3, "archive"): 2, (3, "boot"): 1}
        coverage = failure_pair_coverage(groups, times, None)
        self.assertIsNone(coverage["versus_recorded"])
        self.assertEqual(coverage["within_grid"], {
            "same_failure_order": 1, "fully_paired_disagreements": 0,
            "distinct_contrasts": 3, "fully_paired_contrasts": 0, "distinct_failure_slots_compared": 3,
            "contrast_rank": 2, "fully_paired_rank": 0,
            "minimum_timing_recovery": {"slots": [1], "missing_durations": 1,
                                        "additional_comparisons": 2, "additional_rank": 1},
            "comparisons_missing_timings": 5, "missing_by_slot": [
                {"slot": 1, "missing_checks": ["boot"], "affected": 4, "sole_missing_pair_for": 2},
                {"slot": 2, "missing_checks": ["archive", "boot"], "affected": 3, "sole_missing_pair_for": 1}]})
        times[1, "boot"] = 5
        grid = failure_pair_coverage(groups, times, set())["within_grid"]
        self.assertEqual(grid["fully_paired_disagreements"], 2)
        self.assertEqual(grid["missing_by_slot"][0]["sole_missing_pair_for"], 3)

    def test_passing_disagreements_do_not_imply_failure_coverage(self):
        import json
        from reversal_lag import replay_grid_orders, replay_timing_files

        rows = [probe_row(i) for i in range(40)]
        state = {"schema": 1, "generation": 40, "lastSlot": 39, "receipts": rows}
        for row in rows:
            for check in ("archive", "boot"):
                del row["evidence"][check]["elapsedMs"]
        # Initial orders differ on successful checks only. After 39 passes
        # all twenty settings choose boot on the only archive failure.
        evidence = rows[-1]["evidence"]
        evidence.update(passed=False, archive={"ok": False, "error": "Archive verification failed"})
        report = replay_grid_orders(state)
        self.assertGreater(len(report["groups"]), 1)
        coverage = report["failure_pair_coverage"]
        self.assertEqual(coverage["within_grid"]["same_failure_order"], 190)
        self.assertEqual(coverage["within_grid"]["distinct_contrasts"], 0)
        self.assertEqual(coverage["versus_recorded"]["distinct_contrasts"], 1)
        self.assertEqual(coverage["versus_recorded"]["distinct_failure_slots_compared"], 1)
        self.assertEqual(coverage["versus_recorded"]["fully_paired_contrasts"], 0)
        self.assertEqual(coverage["within_grid"]["missing_by_slot"], [])
        self.assertEqual(coverage["versus_recorded"]["missing_by_slot"], [
            {"slot": 39, "missing_checks": ["archive", "boot"], "affected": 20, "sole_missing_pair_for": 20}])
        raw = json.dumps(state).encode()
        grid = replay_timing_files(raw, [], comparison_scope="within_grid")
        self.assertIsNone(grid["minimum_timing_recovery"])
        self.assertEqual(grid["timing_request"]["rows"], [])
        logged = replay_timing_files(raw, [], comparison_scope="versus_recorded")
        self.assertEqual(logged["minimum_timing_recovery"]["additional_comparisons"], 20)
        self.assertEqual(logged["timing_request"]["rows"][0]["id"], "audit-39")
        with self.assertRaisesRegex(ValueError, "audit-39"):
            replay_grid_orders(state, failure_pairs=True)
        evidence["archive"]["elapsedMs"] = 1
        evidence["boot"]["elapsedMs"] = 2
        complete = replay_grid_orders(state, failure_pairs=True)
        against_log = complete["failure_pair_coverage"]["versus_recorded"]
        self.assertEqual(against_log["fully_paired_disagreements"], 20)
        self.assertEqual(against_log["fully_paired_contrasts"], 1)
        with self.assertRaisesRegex(ValueError, "audit-0"):
            replay_grid_orders(state, paired_costs=True)
        del evidence["order"]
        unknown = replay_grid_orders(state)["failure_pair_coverage"]
        self.assertIsNone(unknown["versus_recorded"])
        self.assertEqual(unknown["within_grid"], coverage["within_grid"])

    def test_hidden_boot_bounds_match_nested_boot_requirements(self):
        from reversal_lag import minimum_suffix_boot_failures

        # Newest first. Enumerate every placement of boot failures. For
        # boot-only requirements the smallest count is attainable with
        # all archives passing. Include ties and adjacent thresholds.
        histories = list(product((0, 1), repeat=5))
        for size in range(1, 6):
            for threshold in (1, 0, -23, -24, -25, -48):
                constraints = {5: [(-24, False, "later")]}
                constraints.setdefault(size, []).append((threshold, False, "earlier"))
                valid = [h for h in histories if -24 * sum(h[:size]) < threshold
                         and -24 * sum(h) < -24]
                if valid:
                    expected = [min(sum(h[:k]) for h in valid) for k in range(6)]
                    self.assertEqual(minimum_suffix_boot_failures(constraints, 5),
                                     expected, (size, threshold))

    def test_pass_floor_matches_distinct_predecessor_placements(self):
        from collections import Counter
        from itertools import combinations_with_replacement, permutations
        from reversal_lag import minimum_suffix_passes

        # Position 1 is the newest hidden receipt. Enumerate assignments
        # independently of the forward and backward bounds in the replay.
        for size in range(7):
            positions = range(1, size + 1)
            for count in range(size + 1):
                for deadlines in combinations_with_replacement(positions, count):
                    valid = [p for p in permutations(positions, count)
                             if all(x <= d for x, d in zip(p, deadlines, strict=True))]
                    if valid:
                        expected = [min(sum(x <= k for x in p) for p in valid)
                                    for k in range(size + 1)]
                        self.assertEqual(minimum_suffix_passes(Counter(deadlines), size),
                                         expected, (size, deadlines))

    def test_active_pass_cannot_also_reverse_incumbent(self):
        from reversal_lag import BASELINE_SHA256, replay_grid_orders

        rows = [probe_row(100 + 3*i) for i in range(64)]
        state = {"schema": 1, "generation": 65, "lastSlot": 289, "receipts": rows}
        field_order(rows[0], "boot", "active", 0)
        # Three train and two holdout boot failures force boot first if
        # the sole evicted outcome passed, as the active digest requires.
        for i in (1, 2, 3, 6, 8):
            rows[i]["evidence"].update(passed=False, boot={
                "ok": False, "elapsedMs": 1, "error": "Guest boot verification failed"})
        target = rows[32]
        target["evidence"].update(passed=False,
                                  archive={"ok": False, "elapsedMs": 100, "error": "Archive verification failed"},
                                  boot={"ok": False, "elapsedMs": 1, "error": "Guest boot verification failed"})
        for delivery in ({"status": "baseline", "digest": BASELINE_SHA256},
                         {"status": "rejected"}, {"status": "rollback", "digest": "b"*64}):
            state["generation"] = 65
            field_order(target, "archive", delivery["status"])
            target["evidence"]["delivery"] = delivery
            # An impossible archive-first comparator used to turn a tie
            # into a 99 ms saving for every setting in the grid.
            for options in ({}, {"paired_costs": True}, {"failure_pairs": True}):
                with self.subTest(delivery=delivery, options=options):
                    with self.assertRaisesRegex(ValueError, "incumbent.*audit-196"):
                        replay_grid_orders(state, **options)
            # A second evicted row can supply an independent archive failure.
            state["generation"] = 66
            replay_grid_orders(state, paired_costs=True)
            state["generation"] = 65
            field_order(target, "boot", delivery["status"])
            target["evidence"]["delivery"] = delivery
            costs = replay_grid_orders(state, paired_costs=True)["paired_costs"]
            self.assertEqual([g["elapsed_delta_ms"] for g in costs["groups"]], [0])

    def test_incumbent_shares_nested_pass_deadlines_with_later_active_orders(self):
        from reversal_lag import validate_field_orders

        rows = [probe_row(100 + 3*i) for i in range(64)]
        outcomes = [(True, True)] * 64
        for i in (1, 2, 6, 8):
            outcomes[i] = (True, False)
        # A missing training failure is needed at 62. At 63 only the
        # newest hidden row can supply this active digest's earlier pass.
        field_order(rows[62], "boot", "rejected")
        rows[62]["evidence"]["delivery"] = {"status": "rejected"}
        field_order(rows[63], "boot", "active", 0)
        with self.assertRaisesRegex(ValueError, "incumbent.*audit-286"):
            validate_field_orders(rows, outcomes, 1)
        validate_field_orders(rows, outcomes, 2)
        # A different digest with an earlier, wider deadline now needs
        # the second pass. It may fall out of the later 2-row suffix.
        field_order(rows[0], "boot", "active", 0)
        rows[0]["evidence"]["delivery"]["digest"] = "c"*64
        with self.assertRaisesRegex(ValueError, "incumbent.*audit-286"):
            validate_field_orders(rows, outcomes, 2)
        validate_field_orders(rows, outcomes, 3)

    def test_field_boot_failure_cannot_supply_an_incumbent_archive_only_failure(self):
        from reversal_lag import BASELINE_SHA256, replay_grid_orders

        rows = [probe_row(100 + 3*i) for i in range(64)]
        state = {"schema": 1, "generation": 65, "lastSlot": 289, "receipts": rows}
        # Five boot failures in each cohort. One unseen archive-only
        # failure could erase a margin of five. A joint failure costs four.
        for i in (1, 2, 3, 4, 5, 0, 6, 8, 12, 15):
            rows[i]["evidence"].update(passed=False, boot={
                "ok": False, "elapsedMs": 1, "error": "Guest boot verification failed"})
        rows[32]["evidence"].update(passed=False,
            archive={"ok": False, "elapsedMs": 100, "error": "Archive verification failed"},
            boot={"ok": False, "elapsedMs": 1, "error": "Guest boot verification failed"})

        for delivery in ({"status": "baseline", "digest": BASELINE_SHA256},
                         {"status": "rejected"}, {"status": "rollback", "digest": "b"*64}):
            field_order(rows[32], "archive", delivery["status"])
            rows[32]["evidence"]["delivery"] = delivery
            # cost8p1 choosing boot requires the missing boot to have
            # failed. Scoring archive first here used to invent 99 ms
            # of savings for every rule on the first scored failure.
            field_order(rows[0], "boot", "canary", 2)
            for mode in ({}, {"paired_costs": True}, {"failure_pairs": True}):
                with self.subTest(delivery=delivery, mode=mode):
                    with self.assertRaisesRegex(ValueError, "incumbent.*audit-196"):
                        replay_grid_orders(state, **mode)

            # A missing joint failure can erase a margin of four.
            saved = rows[15]
            rows[15] = probe_row(145)
            replay_grid_orders(state, paired_costs=True)
            rows[15] = saved
            # A field archive choice permits the missing archive-only failure.
            field_order(rows[0], "archive", "canary", 2)
            replay_grid_orders(state, paired_costs=True)

    def test_incumbent_cannot_switch_on_passes_with_the_same_hidden_history(self):
        from reversal_lag import BASELINE_SHA256, replay_grid_orders

        rows = [probe_row(100 + 3*i) for i in range(64)]
        state = {"schema": 1, "generation": 65, "lastSlot": 289, "receipts": rows}
        # Three training and two holdout boot failures. One unseen
        # archive failure could flip either decision, but must affect both.
        for i in (1, 2, 3, 6, 8):
            rows[i]["evidence"].update(passed=False, boot={
                "ok": False, "elapsedMs": 1, "error": "Guest boot verification failed"})
        rows[32]["evidence"].update(passed=False,
            archive={"ok": False, "elapsedMs": 100, "error": "Archive verification failed"},
            boot={"ok": False, "elapsedMs": 1, "error": "Guest boot verification failed"})

        def incumbent(i, first, status):
            field_order(rows[i], first, status)
            delivery = {"status": status}
            if status == "baseline":
                delivery["digest"] = BASELINE_SHA256
            if status == "rollback":
                delivery["digest"] = "b" * 64
            rows[i]["evidence"]["delivery"] = delivery

        # The first scored audit formerly credited all 20 settings with a
        # 99 ms saving against an impossible recorded archive-first order.
        for status in ("baseline", "rollback", "rejected"):
            for first, second in (("boot", "archive"), ("archive", "boot")):
                incumbent(29, first, "baseline")
                incumbent(32, second, status)
                for mode in ({}, {"paired_costs": True}, {"failure_pairs": True}):
                    with self.subTest(status=status, first=first, mode=mode):
                        with self.assertRaisesRegex(ValueError, "incumbent"):
                            replay_grid_orders(state, **mode)
                incumbent(32, first, status)
                replay_grid_orders(state, paired_costs=True)

        # The current joint failure is visible only to the next order.
        incumbent(29, "boot", "baseline")
        incumbent(32, "boot", "baseline")
        incumbent(33, "archive", "baseline")
        replay_grid_orders(state, paired_costs=True)

    def test_incumbent_switch_can_follow_eviction_of_a_hidden_failure(self):
        from reversal_lag import validate_field_orders

        rows = [probe_row(100 + 3*i) for i in range(64)]
        outcomes = [(True, True)] * 64
        for i in (1, 2, 3, 6, 8):
            outcomes[i] = (True, False)
        for i, first in ((62, "archive"), (63, "boot")):
            rows[i]["evidence"].update(order=[first, "boot" if first == "archive" else "archive"],
                                       delivery={"status": "rejected"})
        # The first of two hidden rows can be an archive failure that
        # expires at the second decision. With only one it cannot expire.
        validate_field_orders(rows, outcomes, 2)
        with self.assertRaisesRegex(ValueError, "incumbent"):
            validate_field_orders(rows, outcomes, 1)
        # Conversely, one of the two required holdout failures can expire.
        outcomes[8] = (True, True)
        for i in (62, 63):
            rows[i]["evidence"]["order"].reverse()
        validate_field_orders(rows, outcomes, 2)
        with self.assertRaisesRegex(ValueError, "incumbent"):
            validate_field_orders(rows, outcomes, 1)

        # With six holdout boots even a hidden archive failure cannot
        # break that cohort. A new training boot at 62 replaces at least
        # what the training cohort could lose from one hidden eviction.
        for i in (0, 8, 12, 15, 17, 62):
            outcomes[i] = (True, False)
        with self.assertRaisesRegex(ValueError, "incumbent"):
            validate_field_orders(rows, outcomes, 2)

    def test_impossible_incumbent_cannot_create_savings(self):
        from reversal_lag import BASELINE_SHA256, replay_grid_orders

        row = probe_row(1)
        state = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}
        row["evidence"].update(passed=False,
                               archive={"ok": False, "elapsedMs": 1, "error": "Archive verification failed"},
                               boot={"ok": False, "elapsedMs": 100, "error": "Guest boot verification failed"})
        for delivery in ({"status": "baseline", "digest": BASELINE_SHA256},
                         {"status": "rollback", "digest": "b" * 64}, {"status": "rejected"}):
            for first in ("archive", "boot"):
                field_order(row, first, delivery["status"])
                row["evidence"]["delivery"] = delivery
                for options in ({}, {"paired_costs": True}, {"failure_pairs": True}):
                    with self.subTest(first=first, delivery=delivery, options=options):
                        if first == "archive":
                            replay_grid_orders(state, **options)
                        else:
                            # No prior failures. An invented boot-first comparator
                            # would credit archive-first policies with 99 ms.
                            with self.assertRaisesRegex(ValueError, "incumbent.*audit-1"):
                                replay_grid_orders(state, **options)

    def test_incumbent_cohorts_retention_and_recent_reversion(self):
        import hashlib
        from reversal_lag import validate_field_orders

        rows = [probe_row(3*i) for i in range(66)]
        train, holdout = [], []
        for i, row in enumerate(rows[:60]):
            bucket = hashlib.sha256(row["id"].encode()).digest()[0] % 4
            (train if bucket else holdout).append(i)

        def check(i, first, evicted=0):
            row = rows[i]
            field_order(row, first, "rejected")
            row["evidence"]["delivery"] = {"status": "rejected"}
            try:
                validate_field_orders(rows[:i+1], outcomes[:i+1], evicted)
            finally:
                rows[i] = probe_row(3*i)

        outcomes = [(True, True)] * len(rows)
        for i in train[:3] + holdout[:2]:
            outcomes[i] = (True, False)
        check(64, "boot")
        with self.assertRaisesRegex(ValueError, "incumbent"):
            check(64, "archive")
        # At 65 the oldest failure has left the 64 receipt history.
        check(65, "archive")
        with self.assertRaisesRegex(ValueError, "incumbent"):
            check(65, "boot")
        # One hidden outcome might supply a missing holdout failure.
        outcomes[holdout[1]] = (True, True)
        check(63, "boot", 1)
        check(63, "archive", 1)
        with self.assertRaisesRegex(ValueError, "incumbent"):
            check(63, "boot")
        # The same evicted row cannot fill both cohort deficits.
        outcomes[train[2]] = (True, True)
        with self.assertRaisesRegex(ValueError, "incumbent"):
            check(63, "boot", 1)
        # A joint failure costs four in its cohort. A tie is insufficient.
        for i in train[:6] + holdout[:4]:
            outcomes[i] = (True, False)
        outcomes[holdout[6]] = (False, False)
        check(64, "archive")
        with self.assertRaisesRegex(ValueError, "incumbent"):
            check(64, "boot")
        outcomes[holdout[4]] = (True, False)
        check(64, "boot")
        # With a hidden archive failure a margin of five can disappear,
        # but margins of six in both cohorts guarantee boot first.
        outcomes[holdout[6]] = (True, True)
        check(63, "archive", 1)
        outcomes[holdout[5]] = (True, False)
        with self.assertRaisesRegex(ValueError, "incumbent"):
            check(63, "archive", 1)
        outcomes[:61] = [(True, False)] * 61
        outcomes[61:64] = [(False, True), (True, True), (False, True)]
        check(64, "archive")
        with self.assertRaisesRegex(ValueError, "incumbent"):
            check(64, "boot")
        outcomes[61] = (True, True)
        check(64, "boot")

    def test_intermediate_status_cannot_hide_an_impossible_field_order(self):
        from reversal_lag import replay_grid_orders

        row = probe_row(1)
        field_order(row, "archive", "canary", 0)
        evidence = row["evidence"]
        evidence.update(passed=False,
                        archive={"ok": False, "elapsedMs": 100, "error": "Archive verification failed"},
                        boot={"ok": False, "elapsedMs": 1, "error": "Guest boot verification failed"})
        state = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}
        # cost2p1 must choose boot first. Relabeling a canary as the
        # verifier's intermediate result used to permit a false 99 ms saving.
        for status in ("canary", "eligible", "unknown"):
            evidence["delivery"]["status"] = status
            for options in ({}, {"paired_costs": True}, {"failure_pairs": True}):
                with self.subTest(status=status, options=options):
                    with self.assertRaisesRegex(ValueError, "audit-1"):
                        replay_grid_orders(state, **options)

    def test_delivery_records_match_the_pinned_selector_before_scoring(self):
        from reversal_lag import replay_grid_orders

        baseline = "3bbeb813e1d42da5f2a11c59e1f580e20611621133e1a6b4fafbc7b7fd0ddd4e"
        rows = [probe_row(i + 1) for i in range(64)]
        state = {"schema": 1, "generation": 65, "lastSlot": 64, "receipts": rows}
        for i in (31, 32):  # Last warmup and first scored audit.
            field_order(rows[i], "boot", "canary", 0)
            evidence = rows[i]["evidence"]
            for delivery in ({"status": "baseline", "digest": baseline}, {"status": "rejected"},
                             {"status": "rollback", "digest": "a" * 64}, evidence["delivery"]):
                field_order(rows[i], "boot" if delivery["status"] == "canary" else "archive", delivery["status"])
                evidence["delivery"] = delivery
                replay_grid_orders(state, paired_costs=True)
            for delivery in (None, {}, {"status": "baseline"},
                             {"status": "baseline", "digest": "b" * 64},
                             {"status": "rejected", "digest": "a" * 64},
                             {"status": "rollback", "digest": "a" * 64, "candidate": 0},
                             {"status": "canary", "candidate": 0, "digest": baseline}):
                evidence["delivery"] = delivery
                with self.subTest(slot=i + 1, delivery=delivery):
                    with self.assertRaisesRegex(ValueError, f"audit-{i + 1}"):
                        replay_grid_orders(state, paired_costs=True)
            rows[i] = probe_row(i + 1)

    def test_review_latency_matches_js_number_format_without_rounding_input(self):
        from decimal import Decimal
        from reversal_lag import review_latency_json

        for spelling in ("0", "1", "1e-7", "0.000001", "0.01121699999998782",
                         "100000000000000000000", "1e+21"):
            for value in (Decimal(spelling), float(spelling)):
                self.assertEqual(review_latency_json(value, "audit-1"), spelling)
        for value in (True, Decimal("1e-500"), Decimal("1.00000000000000001")):
            with self.assertRaisesRegex(ValueError, "audit-1"):
                review_latency_json(value, "audit-1")

    def test_relinked_reviews_must_match_diagnostic_and_approval(self):
        import hashlib
        from reversal_lag import replay_grid_orders

        for first, candidate in (("archive", 2), ("boot", 0)):
            row = probe_row(1)
            field_order(row, first, "canary", candidate)
            state = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}
            replay_grid_orders(state, paired_costs=True)
            steps = row["evidence"]["review"]["steps"]
            # Relink every edit so a valid chain alone cannot pass the test.
            for i, step in enumerate(steps):
                changes = {"outputHash": hashlib.sha256(b'{"allowed":false,"reason":"denied"}').hexdigest()}
                if i < 2:
                    changes["inputHash"] = steps[1 - i]["inputHash"]
                else:
                    changes["outputHash"] = steps[0]["outputHash"]
                for field, wrong in changes.items():
                    original = step[field]
                    step[field] = wrong
                    link_steps(steps)
                    with self.subTest(first=first, step=step["step"], field=field):
                        with self.assertRaisesRegex(ValueError, "payload.*audit-1"):
                            replay_grid_orders(state, paired_costs=True)
                    step[field] = original
                    link_steps(steps)

    def test_review_chain_binds_latency_before_paired_scoring(self):
        from reversal_lag import replay_grid_orders

        row = probe_row(1)
        field_order(row, "boot", "canary", 0)
        row["verifiedAt"] = "1970-01-01T06:00:00.002Z"
        steps = row["evidence"]["review"]["steps"]
        state = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}

        def replay():
            return replay_grid_orders(state, paired_costs=True)

        # Two 1 ms probes fit before 3 ms only without the 1 ms review.
        steps[-1]["latencyMs"] = 1
        link_steps(steps)
        with self.assertRaisesRegex(ValueError, "completion"):
            replay()
        steps[-1]["latencyMs"] = 0
        with self.assertRaisesRegex(ValueError, "audit-1"):
            replay()
        # Relink the complete fixture, then splice a valid suffix from
        # a different timing history with the same run and plan.
        link_steps(steps)
        replay()
        old_last = steps[-1].copy()
        steps[0]["latencyMs"] = 1
        row["verifiedAt"] = "1970-01-01T06:00:00.003Z"
        link_steps(steps)
        replay()
        steps[-1] = old_last
        with self.assertRaisesRegex(ValueError, "audit-1"):
            replay()
        link_steps(steps)
        for step in steps:
            for field in ("prevHash", "thisHash", "inputHash", "outputHash"):
                original = step.pop(field)
                with self.subTest(field=field), self.assertRaisesRegex(ValueError, "audit-1"):
                    replay()
                step[field] = original

    def test_paired_replay_requires_consistent_charter_and_review_costs(self):
        import hashlib
        import json
        from decimal import Decimal
        from reversal_lag import replay_grid_orders, replay_timing_file

        row = probe_row(1)
        field_order(row, "boot", "canary", 0)
        row["purposeSha256"] = "45d7822c8b37f08ee4bce080347bef2a58321980a28385f51d5616f8217d9cec"
        checkpoint = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}
        replay_grid_orders(checkpoint, paired_costs=True)
        for step in row["evidence"]["review"]["steps"]:
            for key, bad in (("model", "other"), ("costUsd", False), ("costUsd", 0.01),
                             ("costUsd", Decimal("1e-500")), ("costUsd", None), ("model", None)):
                original = step.pop(key)
                if bad is not None:
                    step[key] = bad
                with self.subTest(step=step["step"], key=key, bad=bad), self.assertRaisesRegex(
                        ValueError, "audit-1"):
                    replay_grid_orders(checkpoint, paired_costs=True)
                step[key] = original

        # A correctly bound timing file cannot repair a foreign charter.
        del row["evidence"]["boot"]["elapsedMs"]

        def paired():
            raw = json.dumps(checkpoint).encode()
            timing = {"model": "full-check-elapsed-ms-v1",
                      "checkpointSha256": hashlib.sha256(raw).hexdigest(),
                      "rows": [{"id": "audit-1", "bootElapsedMs": 5}]}
            return replay_timing_file(raw, json.dumps(timing).encode())

        paired()
        row["purposeSha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "audit-1"):
            paired()
        del row["purposeSha256"], row["evidence"]["review"], row["evidence"]["delivery"]
        self.assertEqual(paired()["paired_costs"]["cases"], 1)

        # Stripping the envelope cannot turn a billed step into a timing fixture.
        del row["provider"], row["version"]
        row["evidence"]["review"] = {"version": 1, "steps": [{"latencyMs": 0, "costUsd": 1}]}
        with self.assertRaisesRegex(ValueError, "audit-1"):
            paired()

    def test_partial_review_cannot_masquerade_as_latency_only(self):
        import hashlib
        import json
        from reversal_lag import replay_grid_orders, replay_timing_files

        evidence = {"order": ["archive", "boot"], "archive": {"ok": True, "elapsedMs": 1},
                    "boot": {"ok": False, "elapsedMs": 1}}
        row = {"id": "audit-1", "mode": "audit", "actualMoneyMovedCents": 0, "evidence": evidence}
        state = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}

        def replay_file(**options):
            snapshot = json.loads(json.dumps(state))
            del snapshot["receipts"][0]["evidence"]["boot"]["elapsedMs"]
            raw = json.dumps(snapshot).encode()
            timing = {"model": "full-check-elapsed-ms-v1",
                      "checkpointSha256": hashlib.sha256(raw).hexdigest(),
                      "rows": [{"id": "audit-1", "bootElapsedMs": 1}]}
            return replay_timing_files(raw, [json.dumps(timing).encode()], **options)

        expected = replay_grid_orders(state, paired_costs=True)["paired_costs"]
        self.assertEqual(expected["recorded"], {"elapsed_ms": 2, "v1_ms": 29})
        evidence["review"] = {"version": 1, "steps": [{"latencyMs": 0}]}
        self.assertEqual(replay_file()["paired_costs"], expected)

        # A partial reviewer record may retain only one decision field.
        for claim in ({"verdict": "gated"}, {"step": "boot"}, {"agent": "rGi"},
                      {"runId": "audit-2"}, {"inputHash": "0" * 64}, {"outputHash": "0" * 64}):
            evidence["review"]["steps"] = [{"latencyMs": 0}, {"latencyMs": 0, **claim}]
            with self.subTest(claim=claim), self.assertRaisesRegex(ValueError, "audit-1"):
                replay_grid_orders(state, paired_costs=True)

        evidence["review"]["steps"] = [{"latencyMs": 0, "step": "boot", "verdict": "gated"}]
        for options in ({}, {"failure_pairs": True}, {"request_pairs": True}, {"request_failures": True}):
            with self.subTest(options=options), self.assertRaisesRegex(ValueError, "audit-1"):
                replay_file(**options)

        # Unsupported versions cannot remove review work from the timeline.
        for version in (True, 2, "1"):
            evidence["review"] = {"version": version, "steps": [{"latencyMs": 1}]}
            with self.subTest(version=version), self.assertRaisesRegex(ValueError, "audit-1"):
                replay_grid_orders(state)

    def test_reviewed_order_cannot_turn_a_tie_into_a_false_saving(self):
        from reversal_lag import replay_grid_orders

        # Both checks fail. A boot-first policy ties at 1 ms, but changing
        # only the recorded order would inflate the comparator to 100 ms.
        order = ["boot", "archive"]
        steps = [{"runId": "audit-1", "step": name, "agent": agent,
                  "model": "deterministic", "costUsd": 0,
                  "verdict": "pass", "latencyMs": 0}
                 for name, agent in (("boot", "rGi"), ("archive", "rGi"),
                                     ("admit-reorder", "autogenous-wasm"))]
        link_steps(steps)
        review = {"version": 1, "steps": steps,
                  "policyDigest": "b00a48aafd1b1d70ed968085b57eaa171cb2294cd69925143a665d269b33a5a5",
                  "planHash": "2649cf698659f8584c3d7e08d8bd6bafcc576958aef2adb8464d0ca44d96856d"}
        evidence = {"order": order, "passed": False, "review": review,
                    "delivery": {"status": "canary", "candidate": 0, "digest": "a" * 64},
                    "archive": {"ok": False, "elapsedMs": 100, "error": "Archive verification failed"},
                    "boot": {"ok": False, "elapsedMs": 1, "error": "Guest boot verification failed"}}
        row = {"version": 1, "id": "audit-1", "mode": "audit", "provider": "internal",
               "actualMoneyMovedCents": 0, "evidence": evidence}
        checkpoint = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}
        costs = replay_grid_orders(checkpoint, paired_costs=True)["paired_costs"]
        boot = next(g for g in costs["groups"] if "cost2p8" in g["settings"])
        self.assertEqual(costs["recorded"], {"elapsed_ms": 1, "v1_ms": 5})
        self.assertEqual((boot["elapsed_delta_ms"], boot["v1_delta_ms"]), (0, 0))
        for obj, field, value in (
                (evidence, "order", order[::-1]), (review, "planHash", "0" * 64),
                (review, "policyDigest", "0" * 64), (review, "version", True),
                (review, "steps", steps[:2]), (review, "steps", steps + steps[:1]),
                (review, "steps", [steps[1], steps[0], steps[2]]),
                (steps[0], "runId", "audit-2"), (steps[1], "verdict", "gated"),
                (steps[2], "agent", "rGi"), (steps[2], "verdict", "gated")):
            original = obj[field]
            obj[field] = value
            for paired in (False, True):
                with self.subTest(field=field, value=value, paired=paired):
                    with self.assertRaisesRegex(ValueError, "audit-1"):
                        replay_grid_orders(checkpoint, paired_costs=paired)
            obj[field] = original
        del evidence["review"]
        with self.assertRaisesRegex(ValueError, "audit-1"):
            replay_grid_orders(checkpoint, paired_costs=True)

        # A missing envelope must not hide a contradictory plan hash.
        del evidence["delivery"], row["provider"], row["version"]
        evidence["review"] = review
        evidence["order"] = order[::-1]
        with self.assertRaisesRegex(ValueError, "audit-1"):
            replay_grid_orders(checkpoint, paired_costs=True)

    def test_incomplete_audit_identifies_source_without_scoring(self):
        import json
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from reversal_lag import replay_grid_orders, replay_timing_files

        rows = [probe_row(i) for i in range(1, 66)]
        target = dict(schema=1, generation=65, lastSlot=65, receipts=rows[1:])
        raw = json.dumps(target).encode()
        earlier = dict(schema=1, generation=64, lastSlot=64, receipts=rows[:64])
        del rows[0]["evidence"]["boot"]
        prior = json.dumps(earlier).encode()
        reason = "Invalid boot outcome at audit-1 in checkpoint 64, index 0"
        with self.assertRaisesRegex(ValueError, reason):
            replay_timing_files(raw, [], earlier_checkpoints=[prior],
                                recover_warmup=True, request_pairs=True)

        with TemporaryDirectory() as directory:
            path = Path(directory) / "history.json"
            path.write_bytes(prior)
            run = subprocess.run([sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                                  "--checkpoint", str(path), "--timing-bounds"],
                                 capture_output=True, text=True)
            self.assertEqual(run.returncode, 2)
            self.assertEqual(run.stdout, "")
            self.assertEqual(run.stderr, reason + "\n")

        for bad in (None, {}, dict(id=[]), dict(probe_row(2), evidence=None)):
            target["receipts"][0] = bad
            with self.assertRaisesRegex(ValueError, "checkpoint 65, index 0"):
                replay_grid_orders(target, paired_costs=True)
        for name in ("archive", "boot"):
            for bad in (None, [], {}, {"ok": 1}):
                target["receipts"][0] = row = probe_row(2)
                row["evidence"][name] = bad
                with self.assertRaisesRegex(ValueError, f"Invalid {name} outcome at audit-2"):
                    replay_grid_orders(target, paired_costs=True)

    def test_checkpoint_cli_rejects_conflicting_outcomes(self):
        import subprocess
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory

        with TemporaryDirectory() as directory:
            path = Path(directory) / "checkpoint.json"
            path.write_text(r'{"schema":1,"generation":1,"lastSlot":1,"receipts":['
                            r'{"id":"audit-1","mode":"audit","evidence":{'
                            r'"archive":{"ok":true,"o\u006b":false},"boot":{"ok":true}}}]}')
            run = subprocess.run([sys.executable, str(Path(__file__).with_name("reversal_lag.py")),
                                  "--checkpoint", str(path)], capture_output=True, text=True)
            self.assertNotEqual(run.returncode, 0)
            self.assertEqual(run.stdout, "")
            self.assertIn("Duplicate checkpoint member", run.stderr)

    def test_recorded_orders_use_only_known_prior_outcomes(self):
        from reversal_lag import replay_grid_orders
        rows = [{"id": f"audit-{100 + 2*i}", "mode": "audit",
                 "evidence": {"archive": {"ok": i % 5 == 0}, "boot": {"ok": i % 17 != 0}}}
                for i in range(80)]
        snapshot = {"schema": 1, "generation": 80, "lastSlot": 258, "receipts": rows[-64:]}
        result = replay_grid_orders(snapshot)
        self.assertEqual(result["warmup_receipts"], 32)
        self.assertEqual(result["compared_slots"], list(range(196, 259, 2)))
        for width, prior in product(WIDTHS, PRIORS):
            archive, boot = (1 << 23) - 1, 0
            expected = []
            mask = (1 << width) - 1
            for i, row in enumerate(rows):
                if i >= 48 and 5*(prior + (archive & mask).bit_count()) >= 24*(prior + (boot & mask).bit_count()):
                    expected.append(100 + 2*i)
                archive = archive * 2 + (not row["evidence"]["archive"]["ok"])
                boot = boot * 2 + (not row["evidence"]["boot"]["ok"])
            actual, = [g for g in result["groups"] if f"cost{width}p{prior}" in g["settings"]]
            self.assertEqual(list(actual["archive_first_slots"]), expected)
        initial = dict(snapshot, generation=1, receipts=rows[:1], lastSlot=100)
        groups = replay_grid_orders(initial)["groups"]
        self.assertIn("cost16p1", next(g for g in groups if g["archive_first_slots"])["settings"])
        rows[0]["evidence"]["boot"]["ok"] = 1
        with self.assertRaises(ValueError):
            replay_grid_orders(initial)

    def test_failure_order_groups_ignore_only_passed_costs(self):
        from reversal_lag import replay_grid_orders
        rows = [{"id": f"audit-{i}", "mode": "audit",
                 "evidence": {"archive": {"ok": True}, "boot": {"ok": True}}}
                for i in range(12)]
        checkpoint = {"schema": 1, "generation": 12, "lastSlot": 11, "receipts": rows}
        passed = replay_grid_orders(checkpoint)
        self.assertGreater(len(passed["groups"]), 1)
        self.assertEqual(len(passed["failure_order_groups"]), 1)
        self.assertEqual(passed["failed_slots"], [])
        rows[2]["evidence"]["archive"]["ok"] = False
        rows[4]["evidence"]["boot"]["ok"] = False
        rows[7]["evidence"] = {"archive": {"ok": False}, "boot": {"ok": False}}
        report = replay_grid_orders(checkpoint)
        self.assertEqual(report["failed_slots"], [2, 4, 7])
        # Distinct synthetic costs ensure every decision on a failure can be
        # distinguished, including which diagnostic ran first on joint failure.
        groups_by_cost = {}
        for group in report["groups"]:
            total = 0
            for i, row in enumerate(rows):
                first = "archive" if i in group["archive_first_slots"] else "boot"
                second = "boot" if first == "archive" else "archive"
                duration = {"archive": 4**i, "boot": 2 * 4**i}
                total += duration[first]
                if row["evidence"][first]["ok"]:
                    total += duration[second]
            groups_by_cost.setdefault(total, set()).update(group["settings"])
        expected = {frozenset(names) for names in groups_by_cost.values()}
        actual = {frozenset(g["settings"]) for g in report["failure_order_groups"]}
        self.assertGreater(len(expected), 1)
        self.assertEqual(actual, expected)

    def test_duration_independent_dominance_matches_direct_reporting_delay(self):
        from reversal_lag import replay_grid_orders
        pairs = [(True, True), (False, True), (True, False), (False, False)]
        # All durations zero except one diagnostic on one receipt. Reporting
        # delay is linear, so these basis cases cover every nonnegative sum.
        comparisons = set()
        for outcomes in product(pairs, repeat=3):
            rows = [{"id": f"audit-{i}", "mode": "audit",
                     "evidence": {"archive": {"ok": a}, "boot": {"ok": b}}}
                    for i, (a, b) in enumerate(outcomes)]
            report = replay_grid_orders({"schema": 1, "generation": 3, "lastSlot": 2,
                                         "receipts": rows})
            costs = {}
            for group in report["groups"]:
                coefficients = []
                for i, pair in enumerate(outcomes):
                    first = 0 if i in group["archive_first_slots"] else 1
                    ran_before_report = {first}
                    if pair[first]:
                        ran_before_report.add(1 - first)
                    coefficients.extend(check in ran_before_report for check in (0, 1))
                for name in group["settings"]:
                    costs[name] = coefficients
            for group in report["failure_order_groups"]:
                for name in group["settings"]:
                    expected = set()
                    for peer, other in costs.items():
                        deltas = [a - b for a, b in zip(costs[name], other)]
                        comparisons.add((min(deltas), max(deltas)))
                        if max(deltas) <= 0 and min(deltas) < 0:
                            expected.add(peer)
                    self.assertEqual(set(group["weakly_dominates_settings"]), expected)
        self.assertTrue({(0, 0), (-1, 0), (-1, 1)} <= comparisons)

    def test_recorded_order_agreement_excludes_unknown_and_warmup(self):
        from reversal_lag import replay_grid_orders
        rows = [{"id": f"audit-{i + 1}", "mode": "audit",
                 "evidence": {"archive": {"ok": True}, "boot": {"ok": True}}}
                for i in range(64)]
        for i, row in enumerate(rows):
            if i % 3:
                row["evidence"]["order"] = (["archive", "boot"] if i % 2
                                            else ["boot", "archive"])
        checkpoint = {"schema": 1, "generation": 65, "lastSlot": 64, "receipts": rows}
        report = replay_grid_orders(checkpoint)
        unknown = [i + 1 for i in range(32, 64) if i % 3 == 0]
        self.assertEqual(report["unknown_order_slots"], unknown)
        for group in report["groups"]:
            expected = []
            for i in range(32, 64):
                if i + 1 not in unknown:
                    first = "archive" if i + 1 in group["archive_first_slots"] else "boot"
                    expected.append(first == rows[i]["evidence"]["order"][0])
            self.assertEqual(group["recorded_order_matches"], expected.count(True))
            self.assertEqual(group["recorded_order_mismatches"], expected.count(False))
        for invalid in (None, ["boot"], ["boot", "boot"], ["archive", "other"]):
            rows[-1]["evidence"]["order"] = invalid
            with self.assertRaises(ValueError):
                replay_grid_orders(checkpoint)

    def test_failure_comparison_against_recorded_order(self):
        from reversal_lag import replay_grid_orders
        # cost2p8 always chooses boot. Passing runs have no order effect.
        pairs = [(True, True), (True, False), (False, True), (False, False),
                 (True, False), (False, False)]
        rows = [{"id": f"audit-{i}", "mode": "audit",
                 "evidence": {"archive": {"ok": a}, "boot": {"ok": b},
                              "order": ["archive", "boot"]}}
                for i, (a, b) in enumerate(pairs)]
        del rows[4]["evidence"]["order"]
        rows[5]["evidence"]["order"] = ["boot", "archive"]
        report = replay_grid_orders({"schema": 1, "generation": 6, "lastSlot": 5, "receipts": rows})
        group = next(g for g in report["failure_order_groups"] if "cost2p8" in g["settings"])
        self.assertEqual(group["versus_recorded_failure_order"], {
            "passing_check_avoided_slots": [1], "passing_check_added_slots": [2],
            "joint_failure_reordered_slots": [3], "unknown_order_slots": [4],
            "same_order_slots": [5]})

    def test_partial_bounds_contain_full_paired_replay(self):
        from reversal_lag import replay_grid_orders

        # Enumerate both logged orders and every pair of outcomes. Hide
        # each subset of the four durations after computing the full score.
        checks = ("archive", "boot")
        for a, b, c, d, first, second in product((False, True), repeat=6):
            rows = [{"id": f"audit-{i}", "mode": "audit", "actualMoneyMovedCents": 0,
                     "evidence": {"order": list(checks if forward else checks[::-1]),
                                  "archive": {"ok": archive, "elapsedMs": 7 + i},
                                  "boot": {"ok": boot, "elapsedMs": 11 + i}}}
                    for i, (archive, boot, forward) in enumerate(((a, b, first), (c, d, second)))]
            state = {"schema": 1, "generation": 2, "lastSlot": 1, "receipts": rows}
            paired = replay_grid_orders(state, paired_costs=True)["paired_costs"]
            full = paired["groups"]
            for mask in product((False, True), repeat=4):
                for i, visible in enumerate(mask):
                    entry = rows[i // 2]["evidence"][checks[i % 2]]
                    if visible:
                        entry["elapsedMs"] = (7, 11)[i % 2] + i // 2
                    else:
                        entry.pop("elapsedMs", None)
                partial = replay_grid_orders(state)["failure_order_groups"]
                for group, score in zip(partial, full, strict=True):
                    self.assertEqual(group["settings"], score["settings"])
                    target = group["target_25pct"]
                    gap = score["elapsed_ms"] * 1000 - paired["recorded"]["elapsed_ms"] * 750
                    v1_gap = score["v1_ms"] * 1000 - paired["recorded"]["v1_ms"] * 750
                    self.assertEqual(target["v1_gap_us"], v1_gap)
                    if target["gap_lower_us"] is not None:
                        self.assertLessEqual(target["gap_lower_us"], gap)
                    if target["ruled_out"]:
                        self.assertGreater(gap, 0)
                    if all(mask):
                        self.assertEqual(target["gap_lower_us"], gap)
                        self.assertEqual(target["ruled_out"], gap > 0)
                    bound = group["failure_delta_bounds"]
                    self.assertEqual(bound["v1_delta_ms"], score["v1_delta_ms"])
                    delta = score["elapsed_delta_ms"] * 1000
                    if bound["lower_us"] is not None:
                        self.assertLessEqual(bound["lower_us"], delta)
                    if bound["upper_us"] is not None:
                        self.assertGreaterEqual(bound["upper_us"], delta)
                    if all(mask):
                        self.assertEqual((bound["lower_us"], bound["upper_us"]), (delta, delta))

    def test_failure_run_omissions_bound_partial_timings_and_split_at_gaps(self):
        from reversal_lag import replay_grid_orders

        def replay(rows):
            state = {"schema": 1, "generation": len(rows), "receipts": rows,
                     "lastSlot": int(rows[-1]["id"][6:])}
            groups = replay_grid_orders(state)["failure_order_groups"]
            return next(g for g in groups if "cost2p8" in g["settings"])

        # Only the passing check is timed on each exclusive failure.
        # Boot first saves 10 ms twice, then costs 6 ms after a pass.
        rows = [{"id": f"audit-{i}", "mode": "audit", "evidence": {
            "order": ["archive", "boot"],
            "archive": {"ok": True, "elapsedMs": 10} if i < 2 else {"ok": i == 2},
            "boot": {"ok": True, "elapsedMs": 6} if i == 3 else {"ok": i == 2}}}
            for i in range(4)]
        group = replay(rows)
        self.assertEqual(group["failure_delta_bounds"]["upper_us"], -14000)
        first, last = group["failure_run_omissions"]
        self.assertEqual((first["first_slot"], first["last_slot"], first["remaining_cases"]), (0, 1, 2))
        self.assertEqual(first["failure_delta_bounds"],
                         {"lower_us": 6000, "upper_us": 6000, "v1_delta_ms": 5})
        self.assertTrue(first["target_25pct"]["ruled_out"])
        self.assertEqual(last["failure_delta_bounds"]["lower_us"], -20000)

        # Removing the only run leaves no comparison. An unknown order
        # blocks only those comparisons that still include that failure.
        empty, = replay(rows[:2])["failure_run_omissions"]
        self.assertEqual(empty["remaining_cases"], 0)
        self.assertIsNone(empty["failure_delta_bounds"])
        self.assertIsNone(empty["target_25pct"])
        del rows[0]["evidence"]["order"]
        missing, retained = replay(rows)["failure_run_omissions"]
        self.assertEqual(missing, first)
        self.assertIsNone(retained["failure_delta_bounds"])
        self.assertIsNone(retained["target_25pct"])
        rows[0]["evidence"]["order"] = ["archive", "boot"]
        for i in (1, 2, 3):
            rows[i]["id"] = f"audit-{i + 1}"
        split = replay(rows)["failure_run_omissions"]
        self.assertEqual([(o["first_slot"], o["failure_delta_bounds"]["upper_us"]) for o in split],
                         [(0, -4000), (2, -4000), (4, -20000)])

    def test_omitted_mixed_failure_run_still_constrains_prior_boot(self):
        from reversal_lag import replay_grid_orders

        pairs = [(True, True), (False, True), (True, True), (False, False), (True, False)]
        rows = [{"id": f"audit-{i}", "mode": "audit", "evidence": {
            "order": ["archive", "boot"],
            "archive": {"ok": archive, "elapsedMs": 2},
            "boot": {"ok": boot, "elapsedMs": 1}}}
            for i, (archive, boot) in enumerate(pairs)]
        del rows[1]["evidence"]["boot"]["elapsedMs"]
        rows[0]["verifiedAt"] = "1970-01-02T00:00:00.000Z"
        rows[4]["verifiedAt"] = "1970-01-02T00:00:00.017Z"
        state = {"schema": 1, "generation": 5, "lastSlot": 4, "receipts": rows}
        groups = replay_grid_orders(state)["failure_order_groups"]
        group = next(g for g in groups if "cost2p8" in g["settings"])
        _, mixed = group["failure_run_omissions"]
        self.assertEqual((mixed["first_slot"], mixed["last_slot"]), (3, 4))
        # Four audits share under 18 ms. All four archives and three
        # known boots consume 11 ms, even with the last two scores omitted.
        self.assertEqual(mixed["failure_delta_bounds"],
                         {"lower_us": 0, "upper_us": 7000, "v1_delta_ms": 5})

    def test_target_gap_accounts_for_avoided_time_in_recorded_total(self):
        from decimal import Decimal
        from reversal_lag import replay_grid_orders

        # Boot first saves the archive. The window leaves under 2 ms for
        # it, so even the best possible saving is under 20% of the total.
        evidence = {"order": ["archive", "boot"], "archive": {"ok": True},
                    "boot": {"ok": False, "elapsedMs": 8}}
        row = {"id": "audit-1", "mode": "audit", "evidence": evidence,
               "verifiedAt": "1970-01-01T06:00:00.009Z"}
        state = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [row]}

        def target():
            groups = replay_grid_orders(state)["failure_order_groups"]
            return next(g["target_25pct"] for g in groups if "cost2p8" in g["settings"])

        self.assertEqual(target(), {"gap_lower_us": 500, "ruled_out": True, "v1_gap_us": -16750})
        del row["verifiedAt"]
        self.assertIsNone(target()["gap_lower_us"])
        self.assertIsNone(target()["ruled_out"])
        evidence["boot"]["elapsedMs"] = 9
        evidence["archive"]["elapsedMs"] = 3
        self.assertEqual(target()["gap_lower_us"], 0)
        self.assertFalse(target()["ruled_out"])
        # Compare before rounding a positive fraction of a microsecond.
        evidence["archive"]["elapsedMs"] = Decimal("2.9999")
        self.assertEqual(target()["gap_lower_us"], 0)
        self.assertTrue(target()["ruled_out"])
        del evidence["order"]
        self.assertIsNone(target())

    def test_target_gap_excludes_warmup_and_counts_passes_without_order(self):
        from reversal_lag import replay_grid_orders

        rows = [{"id": f"audit-{i + 1}", "mode": "audit", "evidence": {
            "archive": {"ok": True, "elapsedMs": 100 if i < 32 else 1},
            "boot": {"ok": True, "bootMs": 2}}} for i in range(64)]
        state = {"schema": 1, "generation": 65, "lastSlot": 64, "receipts": rows}
        group, = replay_grid_orders(state)["failure_order_groups"]
        # Each scored pass costs at least 1 + 1.5 ms in either order.
        self.assertEqual(group["target_25pct"],
                         {"gap_lower_us": 20000, "ruled_out": True, "v1_gap_us": 232000})

    def test_failure_delta_shares_later_deadline_across_missing_boot_timings(self):
        from reversal_lag import replay_grid_orders

        rows = [{"id": f"audit-{i}", "mode": "audit", "evidence": {
            "order": ["archive", "boot"], "archive": {"ok": i == 0, "elapsedMs": 2},
            "boot": {"ok": True, "bootMs": 4}}} for i in range(3)]
        state = {"schema": 1, "generation": 3, "lastSlot": 2, "receipts": rows}
        rows[0]["verifiedAt"] = "1970-01-01T12:00:00.000Z"
        rows[2]["verifiedAt"] = "1970-01-01T12:00:00.019Z"
        rows[1]["evidence"]["review"] = {"version": 1, "steps": [{"latencyMs": 0.25}]}

        def bounds():
            groups = replay_grid_orders(state)["failure_order_groups"]
            return next(g["failure_delta_bounds"] for g in groups if "cost2p8" in g["settings"])

        # Two archive failures share less than 20 ms after the previous
        # receipt. Reserve both archives and the review exactly once.
        self.assertEqual(bounds(), {"lower_us": 7000, "upper_us": 15750, "v1_delta_ms": 10})
        rows[1]["verifiedAt"] = "1970-01-01T12:00:00.009Z"
        self.assertEqual(bounds()["upper_us"], 15750)
        del rows[2]["verifiedAt"]
        self.assertIsNone(bounds()["upper_us"])
        # A fully timed later receipt can constrain the first swap even
        # when that swap already has its own completion timestamp.
        rows[2]["evidence"]["boot"]["elapsedMs"] = 4
        self.assertEqual(bounds()["upper_us"], 11750)
        rows[2]["verifiedAt"] = "1970-01-01T12:00:00.015Z"
        rows[2]["evidence"]["archive"]["elapsedMs"] = 2.5
        self.assertEqual(bounds()["upper_us"], 11250)

    def test_failure_delta_respects_slot_opening_and_joint_work(self):
        from decimal import Decimal
        from reversal_lag import replay_grid_orders

        rows = [{"id": f"audit-{i}", "mode": "audit", "evidence": {
            "order": ["archive", "boot"], "archive": {"ok": False},
            "boot": {"ok": False, "elapsedMs": Decimal("2.0001")}}} for i in (1, 2)]
        state = {"schema": 1, "generation": 2, "lastSlot": 2, "receipts": rows}
        rows[0]["verifiedAt"] = "1970-01-01T06:00:00.009Z"
        rows[1]["verifiedAt"] = "1970-01-01T12:00:00.009Z"
        groups = replay_grid_orders(state)["failure_order_groups"]
        bounds = next(g["failure_delta_bounds"] for g in groups if "cost2p8" in g["settings"])
        # Each slot provides 10 ms including the measured boot. Across
        # both swaps, 4.0002 minus 15.9998 rounds down to -12000 us.
        self.assertEqual(bounds, {"lower_us": -12000, "upper_us": 4001, "v1_delta_ms": -38})

    def test_partial_failure_delta_cancels_common_work_only(self):
        from reversal_lag import replay_grid_orders

        # cost2p8 puts boot first. Add a passing boot on the archive
        # failure, avoid a passing archive on the boot failure.
        rows = [{"id": f"audit-{i}", "mode": "audit", "actualMoneyMovedCents": 0,
                 "evidence": {"order": ["archive", "boot"],
                              "archive": {"ok": i != 1}, "boot": {"ok": i != 2}}}
                for i in (1, 2)]
        state = {"schema": 1, "generation": 2, "lastSlot": 2, "receipts": rows}

        def bounds():
            groups = replay_grid_orders(state)["failure_order_groups"]
            group = next(g for g in groups if "cost2p8" in g["settings"])
            return group["failure_delta_bounds"]

        boot = rows[0]["evidence"]["boot"]
        archive = rows[1]["evidence"]["archive"]
        boot["bootMs"] = 11
        self.assertEqual(bounds(), {"lower_us": None, "upper_us": None, "v1_delta_ms": -19})
        archive["elapsedMs"] = 7
        self.assertEqual(bounds(), {"lower_us": 3500, "upper_us": None, "v1_delta_ms": -19})
        boot["elapsedMs"] = 12
        self.assertEqual(bounds(), {"lower_us": 5000, "upper_us": 5000, "v1_delta_ms": -19})
        # The failed checks cancel from this difference but are still
        # mandatory for a paired cost score.
        with self.assertRaisesRegex(ValueError, "archive elapsedMs"):
            replay_grid_orders(state, paired_costs=True)
        del rows[1]["evidence"]["order"]
        self.assertIsNone(bounds())

    def test_joint_failure_delta_rounds_outward_and_reverses_sign(self):
        from decimal import Decimal
        from reversal_lag import replay_grid_orders

        evidence = {"order": ["archive", "boot"], "archive": {"ok": False},
                    "boot": {"ok": False, "elapsedMs": Decimal("1.0001")}}
        state = {"schema": 1, "generation": 1, "lastSlot": 1, "receipts": [
            {"id": "audit-1", "mode": "audit", "actualMoneyMovedCents": 0, "evidence": evidence}]}

        def bounds(name):
            groups = replay_grid_orders(state)["failure_order_groups"]
            return next(g["failure_delta_bounds"] for g in groups if name in g["settings"])

        self.assertEqual(bounds("cost2p8"), {"lower_us": None, "upper_us": 1001, "v1_delta_ms": -19})
        evidence["archive"]["elapsedMs"] = 1
        self.assertEqual(bounds("cost2p8"), {"lower_us": 0, "upper_us": 1, "v1_delta_ms": -19})
        evidence["order"].reverse()
        self.assertEqual(bounds("cost16p1"), {"lower_us": -1, "upper_us": 0, "v1_delta_ms": 19})
        self.assertEqual(bounds("cost2p8"), {"lower_us": 0, "upper_us": 0, "v1_delta_ms": 0})

    def test_archive_failure_boot_exposure_for_each_grid_order(self):
        from reversal_lag import replay_grid_orders

        rows = [{"id": f"audit-{i}", "mode": "audit", "evidence": {
            "archive": {"ok": True}, "boot": {"ok": True, "bootMs": 2316},
            "order": ["archive", "boot"]}} for i in range(33)]
        checkpoint = {"schema": 1, "generation": len(rows), "lastSlot": 32, "receipts": rows}
        last = rows[-1]["evidence"]
        last["archive"]["ok"] = False

        def exposures():
            return {setting: group["archive_failure_boot_exposure"]
                    for group in replay_grid_orders(checkpoint)["failure_order_groups"]
                    for setting in group["settings"]}

        # After 32 healthy observations every frozen setting puts boot first.
        result = exposures()
        self.assertEqual(len(result), 20)
        for entries in result.values():
            self.assertEqual(entries, [{"slot": 32, "passing_boot": "added",
                                        "guest_startup_lower_ms": 2315.5, "v1_boot_ms": 5}])
        last["boot"]["elapsedMs"] = 2315.49
        with self.assertRaises(ValueError):
            exposures()
        last["boot"]["elapsedMs"] = 2500
        self.assertEqual(exposures(), result)
        del last["boot"]["elapsedMs"]
        del last["boot"]["bootMs"]
        self.assertIsNone(exposures()["cost16p1"][0]["guest_startup_lower_ms"])
        last["boot"]["bootMs"] = 0
        self.assertEqual(exposures()["cost16p1"][0]["guest_startup_lower_ms"], 0)
        for invalid in (-1, True, 1.5, "2316", None, 86400001):
            last["boot"]["bootMs"] = invalid
            with self.assertRaises(ValueError):
                exposures()

        last["boot"]["bootMs"] = 2316
        last["order"] = ["boot", "archive"]
        self.assertFalse(any(exposures().values()))
        for row in rows[:-1]:
            row["evidence"]["archive"]["ok"] = False
            row["evidence"].pop("order")
        self.assertEqual(exposures()["cost16p1"], [
            {"slot": 32, "passing_boot": "avoided", "guest_startup_lower_ms": 2315.5,
             "v1_boot_ms": 5}])
        last["boot"] = {"ok": False}
        self.assertFalse(any(exposures().values()))

    def test_reordered_pass_savings_needed_to_offset_failure_delay(self):
        from reversal_lag import replay_grid_orders

        # After 32 clear audits all settings delay the same archive failure.
        # Their different choices on passes give different break even points.
        rows = [{"id": f"audit-{i}", "mode": "audit", "evidence": {
            "archive": {"ok": i != 32}, "boot": {"ok": True, "bootMs": 2316},
            "order": ["archive", "boot"]}} for i in range(33)]

        def bounds():
            report = replay_grid_orders({"schema": 1, "generation": len(rows),
                                         "lastSlot": len(rows) - 1, "receipts": rows})
            return {setting: group["pass_savings_needed"]
                    for group in report["groups"] for setting in group["settings"]}

        result = bounds()
        self.assertEqual(result["cost2p8"], {"failure_penalty_lower_ms": 2315.5,
                                           "reordered_passes": 32, "mean_lower_us": 72359,
                                           "target_25pct_mean_lower_us": 651234,
                                           "target_25pct_peak_lower_us": 651234})
        self.assertEqual(result["cost16p1"]["reordered_passes"], 19)
        self.assertEqual(result["cost16p1"]["mean_lower_us"], 121868)
        # Unknown order, a potential offsetting win or a joint failure
        # prevents inferring net cost from the gross boot exposure.
        first = rows[0]["evidence"]
        del first["order"]
        self.assertIsNone(bounds()["cost2p8"])
        first["order"] = ["archive", "boot"]
        first["boot"] = {"ok": False}
        self.assertIsNone(bounds()["cost2p8"])
        first["archive"]["ok"] = False
        self.assertIsNone(bounds()["cost2p8"])
        # An unchanged joint failure contributes zero. No changed passes
        # remain to recover the penalty, so a mean would be undefined.
        for row in rows[:-1]:
            row["evidence"]["order"] = ["boot", "archive"]
        self.assertEqual(bounds()["cost2p8"], {"failure_penalty_lower_ms": 2315.5,
                                              "reordered_passes": 0, "mean_lower_us": None,
                                              "target_25pct_mean_lower_us": None,
                                              "target_25pct_peak_lower_us": None})
        del rows[-1]["evidence"]["boot"]["bootMs"]
        self.assertIsNone(bounds()["cost2p8"])

    def test_target_requires_savings_on_passes_that_can_change(self):
        from reversal_lag import replay_grid_orders

        # cost2p8 always puts boot first. Only the middle pass can save time.
        rows = [{"id": f"audit-{i + 1}", "mode": "audit", "evidence": {
            "archive": {"ok": i != 2}, "boot": {"ok": True, "bootMs": ms},
            "order": ["archive", "boot"] if i else ["boot", "archive"]}}
            for i, ms in enumerate((12, 1, 4))]

        def target(generation=3):
            report = replay_grid_orders({"schema": 1, "generation": generation,
                                         "lastSlot": len(rows), "receipts": rows})
            group = next(g for g in report["groups"] if "cost2p8" in g["settings"])
            return group["pass_savings_needed"]["target_25pct_mean_lower_us"]

        # Counting just the startup floors would suggest 6.5 ms. Even if
        # the reordered pass takes zero, (11.5 + 3.5) / (11.5 + 8.5) = 75%.
        self.assertEqual(target(), 8500)
        boot = rows[1]["evidence"]["boot"]
        boot["bootMs"] = 21
        self.assertEqual(target(), 11500)  # 3.5 + (11.5 + 20.5) / 4
        del boot["bootMs"]
        self.assertEqual(target(), 8500)
        # Warmup times cannot inflate the target for a truncated history.
        rows[:0] = [{"mode": "audit", "evidence": {
            "archive": {"ok": True}, "boot": {"ok": True, "bootMs": 9000 if i < 32 else 0},
            "order": ["boot", "archive"]}} for i in range(61)]
        for i, row in enumerate(rows):
            row["id"] = f"audit-{i + 1}"
        self.assertEqual(target(65), 8500)

    def test_fewest_failure_runs_to_erase_preference(self):
        from decimal import Decimal
        from reversal_lag import replay_grid_orders

        def replay(second=2, last_cost=6, mode="paired_costs"):
            # cost2p8 always chooses boot. Against archive first, the
            # three failure deltas are +8, +7, -6 ms versus +5, +5, -24.
            rows = []
            for slot in (0, second, 3, 4):
                evidence = {"order": ["archive", "boot"],
                            "archive": {"ok": slot >= 3, "elapsedMs": last_cost},
                            "boot": {"ok": slot != 4, "elapsedMs": 8 if slot == 0 else 7}}
                if mode == "failure_pairs" and slot == 3:
                    for check in ("boot", "archive"):
                        del evidence[check]["elapsedMs"]
                rows.append({"id": f"audit-{slot}", "mode": "audit",
                             "actualMoneyMovedCents": 0, "evidence": evidence})
            state = {"schema": 1, "generation": 4, "lastSlot": 4, "receipts": rows}
            groups = replay_grid_orders(state, **{mode: True})[mode]["groups"]
            return next(g["minimum_run_omissions"] for g in groups if "cost2p8" in g["settings"])

        result = replay()
        self.assertEqual(result, {
            "failure_runs": 3,
            "elapsed": {"omitted_starts": [0, 2], "remaining_delta_ms": -6},
            "v1": {"omitted_starts": [4], "remaining_delta_ms": 10}})
        self.assertEqual(replay(mode="failure_pairs"), result)
        # Joining the archive failures changes the minimum, not the total.
        joined = replay(second=1)
        self.assertEqual(joined["failure_runs"], 2)
        self.assertEqual(joined["elapsed"], {"omitted_starts": [0], "remaining_delta_ms": -6})
        self.assertEqual(replay(last_cost=15)["elapsed"], {"omitted_starts": [], "remaining_delta_ms": 0})
        self.assertEqual(replay(last_cost=7)["elapsed"], {"omitted_starts": [0], "remaining_delta_ms": 0})
        # Rounding to binary64 before the subtraction would drop the second run.
        near = replay(last_cost=Decimal("6.9999999999999999999"))
        self.assertEqual(near["elapsed"]["omitted_starts"], [0, 2])

    def test_target_can_depend_on_one_run_even_if_preference_survives(self):
        from decimal import Decimal
        from reversal_lag import replay_grid_orders

        def replay(first=3, mode="paired_costs"):
            rows = []
            for slot, archive in enumerate((first, 8, 4)):
                evidence = {"order": ["archive", "boot"],
                            "archive": {"ok": True, "elapsedMs": archive},
                            "boot": {"ok": slot == 1, "elapsedMs": 2}}
                rows.append({"id": f"audit-{slot}", "mode": "audit",
                             "actualMoneyMovedCents": 0, "evidence": evidence})
            state = {"schema": 1, "generation": 3, "lastSlot": 2, "receipts": rows}
            groups = replay_grid_orders(state, **{mode: True})[mode]["groups"]
            return next(g for g in groups if "cost2p8" in g["settings"])

        # Boot first costs 14 vs 21 ms. Without slot 2 it still wins
        # 12 vs 15, but misses 25%. With v1 either single run suffices.
        group = replay()
        self.assertEqual(group["minimum_run_omissions"]["elapsed"]["omitted_starts"], [2, 0])
        target = group["minimum_target_omissions"]
        self.assertEqual(target["elapsed"], {"omitted_starts": [2], "remaining_meets_25pct": False})
        self.assertEqual(target["v1"], {"omitted_starts": [0, 2], "remaining_meets_25pct": False})
        self.assertNotIn("minimum_target_omissions", replay(mode="failure_pairs"))
        # Equality survives. Rounding to a float before ranking would tie the runs.
        self.assertEqual(replay(4)["minimum_target_omissions"]["elapsed"]["omitted_starts"], [0, 2])
        near = replay(Decimal("3.9999999999999999999"))
        self.assertEqual(near["minimum_target_omissions"]["elapsed"]["omitted_starts"], [2])

    def test_target_vs_best_distinguishes_no_denominator_from_a_miss(self):
        from reversal_lag import replay_grid_orders

        rows = [dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(order=["archive", "boot"], archive=dict(ok=True, elapsedMs=0),
                                   boot=dict(ok=True, elapsedMs=0))) for i in range(2)]

        def result():
            state = dict(schema=1, generation=2, lastSlot=1, receipts=rows)
            groups = replay_grid_orders(state, paired_costs=True)["paired_costs"]["groups"]
            return next(g["minimum_target_omissions_vs_best"]
                        for g in groups if "cost4p1" in g["settings"])

        # No elapsed time. Both passes still contribute their full v1 cost.
        self.assertIsNone(result()["elapsed"]["meets_25pct"])
        self.assertFalse(result()["v1"]["meets_25pct"])
        # One consecutive run accounts for all measured time. Once omitted,
        # every baseline ties and the remaining percentage is undefined.
        rows[0]["evidence"].update(archive=dict(ok=False, elapsedMs=0),
                                  boot=dict(ok=False, elapsedMs=4))
        rows[1]["evidence"].update(archive=dict(ok=True, elapsedMs=4),
                                  boot=dict(ok=False, elapsedMs=0))
        elapsed = result()["elapsed"]
        self.assertTrue(elapsed["meets_25pct"])
        self.assertEqual(elapsed["omitted_starts"], [0])
        self.assertCountEqual(elapsed["remaining_best_baselines"], ["cold64", "raw64", "legacy4"])
        self.assertIsNone(elapsed["remaining_meets_25pct"])

    def test_target_omission_switches_fastest_baseline_before_rounding(self):
        from decimal import Decimal
        from reversal_lag import replay_grid_orders

        def replay(last, mode="paired_costs"):
            rows = []
            for i, (a, b, archive, boot) in enumerate((
                    (False, True, 1, 3), (False, False, 1, 4),
                    (True, False, 7, 1), (True, False, Decimal(last), 1))):
                rows.append(dict(id=f"audit-{2*i}", mode="audit", actualMoneyMovedCents=0,
                                 evidence=dict(order=["boot", "archive"],
                                               archive=dict(ok=a, elapsedMs=archive),
                                               boot=dict(ok=b, elapsedMs=boot))))
            state = dict(schema=1, generation=4, lastSlot=6, receipts=rows)
            result = replay_grid_orders(state, **{mode: True})[mode]
            self.assertEqual(result["best_baselines"]["elapsed"], ["cold64", "raw64"])
            return next(g for g in result["groups"] if "cost4p1" in g["settings"])

        # 4 vs 10 overall. Dropping slot 4 leaves 3 vs 9 for both
        # winners, but legacy4 now costs just below 4. Display rounds
        # the latter to 4, which would incorrectly preserve the target.
        key = "minimum_target_omissions_vs_best"
        group = replay("0.9999999999999999999")
        self.assertEqual(group["minimum_target_omissions"]["elapsed"]["omitted_starts"], [0, 2])
        self.assertEqual(group[key]["elapsed"], {
            "meets_25pct": True, "omitted_starts": [4],
            "remaining_best_baselines": ["legacy4"], "remaining_meets_25pct": False})
        self.assertFalse(group[key]["v1"]["meets_25pct"])
        self.assertEqual(group[key]["v1"]["omitted_starts"], [])
        self.assertEqual(len(replay("1")[key]["elapsed"]["omitted_starts"]), 2)
        self.assertNotIn(key, replay("1", "failure_pairs"))

    def test_minimum_target_witness_matches_exhaustive_run_removal(self):
        from reversal_lag import minimum_target_omissions

        # Include zero baseline, exact equality, and opposing contributions.
        for pairs in product(((0, 0), (0, 1), (4, 3), (5, 1), (1, 5)), repeat=4):
            runs = [(i, base, cost) for i, (base, cost) in enumerate(pairs)]
            for passing in (0, 2):
                base = passing + sum(b for _, b, _ in runs)
                cost = passing + sum(c for _, _, c in runs)

                def remaining(indices):
                    b = base - sum(pairs[i][0] for i in indices)
                    c = cost - sum(pairs[i][1] for i in indices)
                    return 4*c <= 3*b if b else None

                expected = next(k for k in range(5) if any(
                    remaining(indices) is not True for indices in combinations(range(4), k)))
                result = minimum_target_omissions(base, cost, runs)
                starts = result["omitted_starts"]
                self.assertEqual(len(set(starts)), expected)
                self.assertEqual(len(starts), expected)
                self.assertIs(result["remaining_meets_25pct"], remaining(starts))
                self.assertIsNot(remaining(starts), True)

    def test_delay_after_pass_can_reverse_v1_ranking(self):
        from reversal_lag import replay_grid_orders

        # After 32 clear slots, cost16p1 misses the first four archive
        # failures. The recorded order misses only the last three, but
        # the final boot takes 100 ms. The initial match hides that cost.
        rows = []
        for slot in range(37):
            order = ["archive", "boot"] if slot < 34 else ["boot", "archive"]
            evidence = {"order": order, "archive": {"ok": slot < 32, "elapsedMs": 3},
                        "boot": {"ok": True, "elapsedMs": 100 if slot == 36 else 1}}
            rows.append({"id": f"audit-{slot}", "mode": "audit",
                         "actualMoneyMovedCents": 0, "evidence": evidence})
        state = {"schema": 1, "generation": len(rows), "lastSlot": 36, "receipts": rows}

        def replay(mode):
            groups = replay_grid_orders(state, **{mode: True})[mode]["groups"]
            group = next(g for g in groups if "cost16p1" in g["settings"])
            self.assertEqual(group["reversal_delay"], [])
            return group["after_both_passed_delay"]

        run, = replay("paired_costs")
        self.assertEqual((run["start_slot"], run["observations"], run["end_reason"]),
                         (32, 5, "checkpoint_end"))
        self.assertEqual(run["candidate"], {"first_match_lag": 4, "extra_elapsed_ms": 4,
                                            "extra_v1_ms": 20})
        self.assertEqual(run["recorded"]["first_match_lag"], 0)
        self.assertEqual(run["misses_after_first_match"]["recorded"], 3)
        self.assertEqual(run["run_delta"], {"elapsed_delta_ms": -98, "v1_delta_ms": 5})
        for row in rows[:32]:
            for check in ("archive", "boot"):
                del row["evidence"][check]["elapsedMs"]
        self.assertEqual(replay("failure_pairs"), [run])
        # A missing predecessor prevents attributing an onset to a pass.
        for i in range(32, 37):
            rows[i]["id"] = f"audit-{i + 1}"
        state["lastSlot"] = 37
        self.assertEqual(replay("failure_pairs"), [])
        del rows[-1]["evidence"]["boot"]["elapsedMs"]
        with self.assertRaisesRegex(ValueError, "audit-37"):
            replay("failure_pairs")

    def test_paired_reversal_delay_stops_at_first_match_or_gap(self):
        from reversal_lag import replay_grid_orders

        def replay(joint=True, gap=False, reverse=False):
            old, new = ("archive", "boot") if reverse else ("boot", "archive")
            failures = [old] * 16 + (["both"] if joint else []) + [new] * 16
            rows = []
            onset = len(failures) - 16
            for i, failure in enumerate(failures):
                j = i - onset
                slot = i + int(gap and j >= 2)
                # Logged order misses once, matches, then misses again.
                order = [new, old] if j == 1 else [old, new]
                evidence = {"order": order,
                            old: {"ok": j >= 0, "elapsedMs": 100 + j},
                            new: {"ok": failure == old, "elapsedMs": 3}}
                rows.append({"id": f"audit-{slot}", "mode": "audit",
                             "actualMoneyMovedCents": 0, "evidence": evidence})
            report = replay_grid_orders({"schema": 1, "generation": len(rows),
                                         "lastSlot": slot, "receipts": rows}, paired_costs=True)
            group = next(g for g in report["paired_costs"]["groups"] if "cost16p1" in g["settings"])
            run, = group["reversal_delay"]
            return run

        run = replay()
        self.assertEqual((run["start_slot"], run["failed_check"], run["prior_joint_observations"]),
                         (17, "archive", 1))
        self.assertEqual(run["candidate"], {"first_match_lag": 14, "extra_elapsed_ms": 1491,
                                            "extra_v1_ms": 70})
        self.assertEqual(run["recorded"], {"first_match_lag": 1, "extra_elapsed_ms": 100,
                                           "extra_v1_ms": 5})
        # The recorded order matches earlier but misses 14 more checks.
        # Across the full reversal it pays 1619 ms compared with 1491 ms.
        self.assertEqual(run["run_delta"], {"elapsed_delta_ms": -128, "v1_delta_ms": -5})
        self.assertEqual(run["misses_after_first_match"], {"candidate": 0, "recorded": 14})
        partial = replay(gap=True)
        self.assertEqual(partial["end_reason"], "missing_slot")
        self.assertEqual(partial["run_delta"], {"elapsed_delta_ms": 101, "v1_delta_ms": 5})
        self.assertEqual(partial["misses_after_first_match"], {"candidate": None, "recorded": 0})
        self.assertEqual(partial["observations"], 2)
        self.assertEqual(partial["candidate"], {"first_match_lag": None, "extra_elapsed_ms": 201,
                                                "extra_v1_ms": 10})
        direct = replay(joint=False, reverse=True)
        self.assertEqual(direct["prior_joint_observations"], 0)
        self.assertEqual(direct["recorded"]["extra_v1_ms"], 24)
        self.assertEqual(direct["candidate"]["extra_elapsed_ms"], 303)
        self.assertEqual(direct["run_delta"], {"elapsed_delta_ms": -1316, "v1_delta_ms": -288})

    def test_failure_pairs_preserve_reversal_and_joint_recovery_intervals(self):
        from reversal_lag import replay_grid_orders

        # A reversal through a joint failure, then a return to the same
        # failure. Untimed passes must still break runs between the two.
        sequence = ("boot", "both", "archive", "pass", "boot", "pass",
                    "archive", "both", "archive", "pass")
        rows = []
        for slot, failure in enumerate(sequence):
            evidence = {"order": ["archive", "boot"],
                        "archive": {"ok": failure in ("pass", "boot"), "elapsedMs": 7},
                        "boot": {"ok": failure in ("pass", "archive"),
                                 "elapsedMs": 2 if failure == "both" else 11}}
            rows.append({"id": f"audit-{slot}", "mode": "audit",
                         "actualMoneyMovedCents": 0, "evidence": evidence})
        state = {"schema": 1, "generation": len(rows), "lastSlot": 9, "receipts": rows}
        full = replay_grid_orders(state, paired_costs=True)["paired_costs"]
        for slot, failure in enumerate(sequence):
            if failure == "pass":
                for check in ("archive", "boot"):
                    del rows[slot]["evidence"][check]["elapsedMs"]
        sparse = replay_grid_orders(state, failure_pairs=True)["failure_pairs"]
        self.assertNotIn("pass_savings_capacity", sparse)
        for group, expected in zip(sparse["groups"], full["groups"], strict=True):
            self.assertNotIn("joint_burst_sensitivity", group)
            for key in ("settings", "reversal_delay", "after_both_passed_delay",
                        "joint_recovery", "joint_reversal"):
                self.assertEqual(group[key], expected[key])
        group = next(g for g in sparse["groups"] if "cost2p8" in g["settings"])
        reversal, = group["reversal_delay"]
        self.assertEqual((reversal["start_slot"], reversal["end_reason"]), (2, "both_passed"))
        self.assertEqual(reversal["candidate"], {"first_match_lag": None, "extra_elapsed_ms": 11,
                                                 "extra_v1_ms": 5})
        recovery, = group["joint_recovery"]
        self.assertEqual(recovery["recovery_slot"], 8)
        self.assertEqual(recovery["combined"], {"elapsed_delta_ms": 6, "v1_delta_ms": -14})

    def test_joint_after_pass_separates_burst_saving_from_recovery_loss(self):
        from reversal_lag import replay_grid_orders

        # Both pass, both fail, then only archive fails for four slots.
        # Boot first saves 115 ms during the burst but loses 8 ms after it.
        # The v1 model gives the opposite overall preference.
        sequence = [(True, True, 1, 1), (False, False, 120, 5)] + [(False, True, 1, 2)] * 4
        rows = []
        for i, (a, b, archive, boot) in enumerate(sequence):
            rows.append(dict(id=f"audit-{i}", mode="audit", actualMoneyMovedCents=0,
                             evidence=dict(order=["archive", "boot"],
                                           archive=dict(ok=a, elapsedMs=archive),
                                           boot=dict(ok=b, elapsedMs=boot))))

        def replay(mode):
            state = dict(schema=1, generation=len(rows), lastSlot=len(rows)-1, receipts=rows)
            groups = replay_grid_orders(state, **{mode: True})[mode]["groups"]
            group = next(g for g in groups if "cost2p8" in g["settings"])
            for name in ("joint_recovery", "joint_reversal", "reversal_delay", "after_both_passed_delay"):
                self.assertEqual(group[name], [])
            return group["joint_after_both_passed"]

        burst, = replay("paired_costs")
        self.assertEqual(burst["joint"], dict(elapsed_delta_ms=-115, v1_delta_ms=-19))
        self.assertEqual(burst["recovery"], dict(elapsed_delta_ms=8, v1_delta_ms=20))
        self.assertEqual(burst["combined"], dict(elapsed_delta_ms=-107, v1_delta_ms=1))
        self.assertEqual((burst["start_slot"], burst["recovery_slot"], burst["observations"]),
                         (1, 2, 4))
        for check in ("archive", "boot"):
            del rows[0]["evidence"][check]["elapsedMs"]
        self.assertEqual(replay("failure_pairs"), [burst])
        del rows[3]["evidence"]["boot"]["elapsedMs"]
        with self.assertRaisesRegex(ValueError, "boot elapsedMs"):
            replay("failure_pairs")

    def test_joint_after_pass_requires_continuity_and_scored_burst(self):
        from reversal_lag import replay_grid_orders

        def replay(end, gap=None):
            rows = []
            for i in range(64):
                slot = i + 1 + int(gap is not None and i >= gap)
                a, b = i < 30 or i >= end, i < 30 or i >= end + 3
                evidence = dict(order=["archive", "boot"], archive=dict(ok=a), boot=dict(ok=b))
                if i >= 32 and not b:
                    evidence["archive"]["elapsedMs"] = 2 if not a else 7
                    evidence["boot"]["elapsedMs"] = 30
                rows.append(dict(id=f"audit-{slot}", mode="audit", actualMoneyMovedCents=0,
                                 evidence=evidence))
            state = dict(schema=1, generation=65, lastSlot=slot, receipts=rows)
            groups = replay_grid_orders(state, failure_pairs=True)["failure_pairs"]["groups"]
            return next(g["joint_after_both_passed"] for g in groups if "cost2p8" in g["settings"])

        # Warmup establishes the previous pass and first two joint failures.
        # Only the two scored joint failures and three boot failures count.
        burst, = replay(34)
        self.assertEqual((burst["joint_observations"], burst["scored_joint_observations"]), (4, 2))
        self.assertEqual(burst["combined"], dict(elapsed_delta_ms=35, v1_delta_ms=-110))
        self.assertEqual(replay(32), [])
        for gap in (30, 32, 34):
            self.assertEqual(replay(34, gap), [])
        clipped, = replay(34, 36)
        self.assertEqual((clipped["end_reason"], clipped["observations"]), ("missing_slot", 2))
        self.assertEqual(clipped["combined"], dict(elapsed_delta_ms=42, v1_delta_ms=-86))

    def test_joint_cost_can_outweigh_an_immediate_reversal_match(self):
        from reversal_lag import replay_grid_orders

        def replay(onset, length, *, gap=None, truncated=False):
            rows = []
            for i in range(64 if truncated else onset + length + 1):
                slot = i + int(truncated) + int(gap is not None and i >= gap)
                joint = onset <= i < onset + length
                evidence = {"order": ["archive", "boot"],
                            "archive": {"ok": i >= onset + length, "elapsedMs": 2 if joint else 7},
                            "boot": {"ok": i < onset, "elapsedMs": 30}}
                rows.append({"id": f"audit-{slot}", "mode": "audit",
                             "actualMoneyMovedCents": 0, "evidence": evidence})
            state = {"schema": 1, "generation": 65 if truncated else len(rows),
                     "lastSlot": slot, "receipts": rows}
            report = replay_grid_orders(state, failure_pairs=True)["failure_pairs"]
            return next(g for g in report["groups"] if "cost2p8" in g["settings"])

        # Archive fails, both fail, boot fails. Boot first saves 7 ms on
        # the last audit but loses 28 ms on the preceding joint failure.
        group = replay(1, 1)
        self.assertEqual(group["joint_recovery"], [])
        reversal, = group["reversal_delay"]
        self.assertEqual(reversal["candidate"]["first_match_lag"], 0)
        burst, = group["joint_reversal"]
        self.assertEqual(burst["joint"], {"elapsed_delta_ms": 28, "v1_delta_ms": -19})
        self.assertEqual(burst["recovery"], reversal["run_delta"])
        self.assertEqual(burst["combined"], {"elapsed_delta_ms": 21, "v1_delta_ms": -43})

        # Missing context on either side of the burst prevents attribution.
        for gap in (1, 2):
            self.assertEqual(replay(1, 1, gap=gap)["joint_reversal"], [])
        self.assertEqual(replay(30, 2, truncated=True)["joint_reversal"], [])
        clipped, = replay(30, 4, gap=36, truncated=True)["joint_reversal"]
        self.assertEqual((clipped["joint_observations"], clipped["scored_joint_observations"]),
                         (4, 2))
        self.assertEqual((clipped["observations"], clipped["end_reason"]), (2, "missing_slot"))
        self.assertEqual(clipped["combined"], {"elapsed_delta_ms": 42, "v1_delta_ms": -86})

    def test_failure_pairs_measure_burst_dependence_without_pass_times(self):
        from reversal_lag import replay_grid_orders

        def replay(sequence):
            rows = []
            for slot, outcome in enumerate(sequence):
                if outcome == "gap":
                    continue
                evidence = {"order": ["archive", "boot"],
                            "archive": {"ok": outcome == "pass", "elapsedMs": 10},
                            "boot": {"ok": outcome != "both", "elapsedMs": 1 if outcome == "both" else 5}}
                rows.append({"id": f"audit-{slot}", "mode": "audit",
                             "actualMoneyMovedCents": 0, "evidence": evidence})
            state = {"schema": 1, "generation": len(rows), "lastSlot": slot, "receipts": rows}
            full = replay_grid_orders(state, paired_costs=True)["paired_costs"]
            for row in rows:
                if row["evidence"]["archive"]["ok"]:
                    for check in ("archive", "boot"):
                        del row["evidence"][check]["elapsedMs"]
            sparse = replay_grid_orders(state, failure_pairs=True)["failure_pairs"]
            for group, reference in zip(sparse["groups"], full["groups"], strict=True):
                self.assertEqual(group["settings"], reference["settings"])
                expected = [{key: item[key] for key in ("first_slot", "last_slot",
                                                         "elapsed_delta_ms", "v1_delta_ms")}
                            for item in reference["joint_burst_sensitivity"]["omissions"]]
                self.assertEqual(group["joint_burst_omissions"], expected)
                self.assertNotIn("joint_burst_sensitivity", group)
            return next(g for g in sparse["groups"] if "cost2p8" in g["settings"])

        # Boot first saves 9 ms twice but loses 5 ms on the archive failure.
        group = replay(["pass", "both", "both", "archive"])
        self.assertEqual(group["elapsed_delta_ms"], -13)
        self.assertEqual(group["joint_burst_omissions"], [
            {"first_slot": 1, "last_slot": 2, "elapsed_delta_ms": 5, "v1_delta_ms": 5}])
        for separator in ("pass", "gap"):
            split = replay(["both", separator, "both", "archive"])["joint_burst_omissions"]
            self.assertEqual([(o["first_slot"], o["last_slot"], o["elapsed_delta_ms"])
                              for o in split], [(0, 0, -4), (2, 2, -4)])
        self.assertEqual(replay(["pass", "archive"])["joint_burst_omissions"], [])
        only, = replay(["both", "both", "pass"])["joint_burst_omissions"]
        self.assertEqual((only["elapsed_delta_ms"], only["v1_delta_ms"]), (0, 0))

    def test_one_joint_burst_can_hide_a_loss_despite_single_case_checks(self):
        from decimal import Decimal
        from reversal_lag import replay_grid_orders

        def replay(slots, tail=None, setting="cost2p8"):
            rows = [{"id": f"audit-{s}", "mode": "audit", "actualMoneyMovedCents": 0,
                     "evidence": {"order": ["archive", "boot"],
                                  "archive": {"ok": False, "elapsedMs": 10},
                                  "boot": {"ok": False, "elapsedMs": 1}}} for s in slots]
            if tail is not None:
                rows[-1]["evidence"].update(archive={"ok": tail[0], "elapsedMs": tail[1]},
                                            boot={"ok": tail[2], "elapsedMs": tail[3]})
            checkpoint = {"schema": 1, "lastSlot": slots[-1], "receipts": rows,
                          "generation": len(rows)}
            costs = replay_grid_orders(checkpoint, paired_costs=True)["paired_costs"]
            group = next(g for g in costs["groups"] if setting in g["settings"])
            return group["joint_burst_sensitivity"]

        # Logged 21 vs 8. Either single omission gives 11 vs 7, still
        # above 25% savings. Removing the entire burst gives 1 vs 6.
        tail = (False, 1, True, 5)
        result = replay([1, 2, 3], tail)
        self.assertTrue(result["elapsed_meets_25pct"])
        self.assertTrue(result["v1_meets_25pct"])
        self.assertEqual(result["omissions"], [
            {"first_slot": 1, "last_slot": 2, "elapsed_delta_ms": 5, "v1_delta_ms": 5,
             "elapsed_meets_25pct": False, "v1_meets_25pct": False}])
        split = replay([1, 3, 4], tail)["omissions"]
        self.assertEqual([r["first_slot"] for r in split], [1, 3])
        self.assertTrue(all(r["elapsed_meets_25pct"] for r in split))
        # No remaining observations, or zero elapsed comparator.
        self.assertIsNone(replay([1, 2])["omissions"][0]["elapsed_meets_25pct"])
        zero, = replay([1, 2], (False, 0, True, 1))["omissions"]
        self.assertIsNone(zero["elapsed_meets_25pct"])
        self.assertFalse(zero["v1_meets_25pct"])
        for duration, expected in [(3, True), (Decimal("3.000000000000000001"), False)]:
            omitted, = replay([1, 2], (True, 1, False, duration))["omissions"]
            self.assertIs(omitted["elapsed_meets_25pct"], expected)
        # cost8p1 starts archive first but the two joint failures induce
        # boot first on the tail. Omit scores only, never policy history.
        retained, = replay([1, 2, 3], tail, "cost8p1")["omissions"]
        self.assertEqual(retained["elapsed_delta_ms"], 5)

    def test_paired_joint_savings_can_be_lost_during_recovery(self):
        from reversal_lag import replay_grid_orders

        def replay(gap_at=None, warmup=False, persistent="archive", onset=16):
            other = "boot" if persistent == "archive" else "archive"
            rows = []
            for i in range(64 if warmup else 39):
                # In a truncated ledger the first 32 observations are unscored.
                joint = onset <= i < onset + 7
                slot = i + int(warmup) + int(gap_at is not None and i >= gap_at)
                evidence = {"order": [persistent, other],
                            persistent: {"ok": False, "elapsedMs": 24},
                            other: {"ok": not joint, "elapsedMs": 6}}
                rows.append({"id": f"audit-{slot}", "mode": "audit",
                             "actualMoneyMovedCents": 0, "evidence": evidence})
            report = replay_grid_orders({"schema": 1, "generation": 65 if warmup else len(rows),
                                         "lastSlot": slot, "receipts": rows}, paired_costs=True)
            return next(g for g in report["paired_costs"]["groups"] if "cost16p1" in g["settings"])

        # Four faster reports while both fail, then fourteen delayed reports.
        group = replay()
        run, = group["joint_recovery"]
        self.assertEqual(run, {
            "start_slot": 16, "joint_observations": 7, "scored_joint_observations": 7,
            "recovery_slot": 23, "failed_check": "archive", "observations": 16,
            "end_reason": "checkpoint_end",
            "joint": {"elapsed_delta_ms": -72, "v1_delta_ms": -76},
            "recovery": {"elapsed_delta_ms": 84, "v1_delta_ms": 70},
            "combined": {"elapsed_delta_ms": 12, "v1_delta_ms": -6}})
        self.assertEqual(group["elapsed_delta_ms"], 12)
        self.assertEqual(group["v1_delta_ms"], -6)
        partial, = replay(gap_at=25)["joint_recovery"]
        self.assertEqual((partial["end_reason"], partial["observations"]), ("missing_slot", 2))
        self.assertEqual(partial["combined"]["elapsed_delta_ms"], -60)
        self.assertEqual(replay(gap_at=23)["joint_recovery"], [])
        self.assertEqual(replay(warmup=True, onset=25)["joint_recovery"], [])
        clipped, = replay(warmup=True, onset=29)["joint_recovery"]
        self.assertEqual((clipped["joint_observations"], clipped["scored_joint_observations"]), (7, 4))
        self.assertEqual(clipped["combined"], run["combined"])
        reverse, = replay(persistent="boot")["joint_recovery"]
        self.assertEqual(reverse["failed_check"], "boot")
        self.assertEqual(reverse["combined"], {"elapsed_delta_ms": 0, "v1_delta_ms": 0})

    def test_archive_recovery_lag_after_joint_failures(self):
        from reversal_lag import replay_grid_orders
        # A truncated ledger ends warmup with joint failures. Archive keeps
        # failing as boot recovers. A gap later breaks the second transition.
        pairs = [(False, False)] * 32 + [(False, True)] * 16
        pairs += [(True, True), (False, False)] + [(True, False)] * 14
        rows = [{"id": f"audit-{100 + i + int(i >= 50)}", "mode": "audit",
                 "evidence": {"archive": {"ok": a}, "boot": {"ok": b}}}
                for i, (a, b) in enumerate(pairs)]
        report = replay_grid_orders({"schema": 1, "generation": 65, "lastSlot": 164, "receipts": rows})
        group = next(g for g in report["failure_order_groups"] if "cost16p1" in g["settings"])
        self.assertEqual(group["exclusive_failure_reversals"], [])
        self.assertEqual(group["after_joint_failure"], [
            {"start_slot": 132, "failed_check": "archive", "observations": 16,
             "observations_before_first_match": 14, "end_reason": "both_passed",
             "prior_joint_observations": 32, "joint_onset_observed": False,
             "joint_transition": "unknown"}])

    def test_joint_burst_can_hide_a_change_of_failing_check(self):
        from reversal_lag import replay_grid_orders

        def replay(before, after, gap=0):
            rows = []
            for index, failed in enumerate([before] * 16 + ["both"] + [after] * 16):
                slot = index + (gap if index >= 16 else 0)
                evidence = {name: {"ok": failed not in (name, "both")}
                            for name in ("archive", "boot")}
                rows.append({"id": f"audit-{slot}", "mode": "audit", "evidence": evidence})
            report = replay_grid_orders({"schema": 1, "generation": len(rows),
                                         "lastSlot": 32 + gap, "receipts": rows})
            logged, = report["recorded_after_joint_failure"]
            group = next(g for g in report["failure_order_groups"] if "cost16p1" in g["settings"])
            modeled, = group["after_joint_failure"]
            self.assertEqual(logged["joint_transition"], modeled["joint_transition"])
            self.assertIsNone(logged["first_confirmed_match_lag"])
            self.assertEqual(logged["earliest_possible_match_lag"], 0)
            self.assertEqual(report["recorded_exclusive_failure_reversals"], [])
            return modeled["joint_transition"], modeled["observations_before_first_match"]

        # Identical joint exposure and identical following archive failures.
        self.assertEqual(replay("archive", "archive"), ("same_failure", 0))
        self.assertEqual(replay("boot", "archive"), ("reversal", 14))
        self.assertEqual(replay("archive", "boot")[0], "reversal")
        self.assertEqual(replay("boot", "boot")[0], "same_failure")
        self.assertEqual(replay("healthy", "boot")[0], "both_passed_before_joint")
        self.assertEqual(replay("boot", "archive", gap=1)[0], "unknown")

    def test_joint_exposure_length_requires_contiguous_receipts(self):
        from reversal_lag import replay_grid_orders
        healthy, joint, archive = (True, True), (False, False), (False, True)
        observations = [(10, healthy), (11, joint), (12, archive),
                        (13, healthy), (14, joint), (15, joint), (16, joint), (17, archive),
                        (18, joint), (20, joint), (21, archive)]
        rows = [{"id": f"audit-{slot}", "mode": "audit",
                 "evidence": {"archive": {"ok": a}, "boot": {"ok": b}}}
                for slot, (a, b) in observations]
        report = replay_grid_orders({"schema": 1, "generation": len(rows),
                                     "lastSlot": 21, "receipts": rows})
        for group in report["failure_order_groups"]:
            self.assertEqual([(run["start_slot"], run["prior_joint_observations"],
                               run["joint_onset_observed"]) for run in group["after_joint_failure"]],
                             [(12, 1, True), (17, 3, True), (21, 1, False)])

    def test_recorded_reversal_lag_counts_only_observed_contiguous_streaks(self):
        from reversal_lag import replay_grid_orders
        boot, archive = (True, False), (False, True)
        pairs = [boot]*16 + [archive]*16 + [boot]*16 + [archive]*4
        # A missing slot, a joint failure and a healthy receipt each interrupt a run.
        pairs.extend([boot, (False, False), archive, (True, True), boot])
        rows = [{"id": f"audit-{i + int(i >= 52)}", "mode": "audit",
                 "evidence": {"archive": {"ok": a}, "boot": {"ok": b}}}
                for i, (a, b) in enumerate(pairs)]
        result = replay_grid_orders({"schema": 1, "generation": len(rows),
                                     "lastSlot": len(rows), "receipts": rows})
        group = next(g for g in result["failure_order_groups"] if "cost16p1" in g["settings"])
        runs = group["exclusive_failure_reversals"]
        self.assertEqual([(r["start_slot"], r["failed_check"], r["observations"],
                           r["observations_before_first_match"]) for r in runs],
                         [(16, "archive", 16, 14), (32, "boot", 16, 3), (48, "archive", 4, None)])
        always_boot = next(g for g in result["failure_order_groups"] if "cost2p8" in g["settings"])
        self.assertEqual(always_boot["exclusive_failure_reversals"][1]["observations_before_first_match"], 0)

    def test_unmatched_archive_run_distinguishes_observed_end_from_missing_evidence(self):
        from reversal_lag import replay_grid_orders
        for tail, reason in [
            ([(3, True, True)], "both_passed"),
            ([(3, False, False)], "both_failed"),
            ([(3, True, False)], "opposite_failure"),
            ([(4, True, False)], "missing_slot"),
            ([], "checkpoint_end"),
        ]:
            with self.subTest(reason=reason):
                observations = [(0, True, False), (1, False, True), (2, False, True)] + tail
                rows = [{"id": f"audit-{slot}", "mode": "audit",
                         "evidence": {"archive": {"ok": a}, "boot": {"ok": b}}}
                        for slot, a, b in observations]
                result = replay_grid_orders({"schema": 1, "generation": len(rows),
                                             "lastSlot": observations[-1][0], "receipts": rows})
                group = next(g for g in result["failure_order_groups"] if "cost2p8" in g["settings"])
                run = group["exclusive_failure_reversals"][0]
                self.assertEqual(run["observations"], 2)
                self.assertIsNone(run["observations_before_first_match"])
                self.assertEqual(run["end_reason"], reason)

    def test_reversal_at_first_scored_slot_uses_last_observed_warmup_outcome(self):
        from reversal_lag import replay_grid_orders
        rows = [{"id": f"audit-{100+i}", "mode": "audit",
                 "evidence": {"archive": {"ok": i < 32}, "boot": {"ok": i >= 32}}}
                for i in range(64)]
        snapshot = {"schema": 1, "generation": 65, "lastSlot": 163, "receipts": rows}
        def runs():
            report = replay_grid_orders(snapshot)
            self.assertEqual(report["compared_slots"][0], 132)
            group = next(g for g in report["failure_order_groups"] if "cost16p1" in g["settings"])
            return group["exclusive_failure_reversals"]

        self.assertEqual(runs(), [{"start_slot": 132, "failed_check": "archive",
                                   "observations": 32, "observations_before_first_match": 14,
                                   "end_reason": "checkpoint_end"}])
        rows[31]["evidence"]["archive"]["ok"] = False  # Both failed before scoring.
        self.assertEqual(runs(), [])
        rows[31]["evidence"]["archive"]["ok"] = True
        for row in rows[:32]:
            row["id"] = "audit-" + str(int(row["id"][6:]) - 1)
        self.assertEqual(runs(), [])  # A missing slot interrupts the transition.

    def test_logged_reversal_distinguishes_missing_order_from_a_known_miss(self):
        from reversal_lag import replay_grid_orders
        # Archive starts failing after boot. Orders on the next three receipts
        # are independent of any hypothetical frozen policy.
        rows = [{"id": f"audit-{i}", "mode": "audit", "evidence": {
            "archive": {"ok": i == 0}, "boot": {"ok": i != 0}}} for i in range(4)]
        def bounds(orders):
            for row, first in zip(rows[1:], orders):
                e = row["evidence"]
                e.pop("order", None)
                if first:
                    e["order"] = [first, "boot" if first == "archive" else "archive"]
            report = replay_grid_orders({"schema": 1, "lastSlot": 3, "generation": 4, "receipts": rows})
            run, = report["recorded_exclusive_failure_reversals"]
            return run["earliest_possible_match_lag"], run["first_confirmed_match_lag"]
        self.assertEqual(bounds(["boot", None, "archive"]), (1, 2))
        self.assertEqual(bounds(["boot", "boot", "archive"]), (2, 2))
        self.assertEqual(bounds(["boot", None, "boot"]), (1, None))
        self.assertEqual(bounds(["boot"] * 3), (None, None))

    def test_logged_lag_after_joint_failure_requires_adjacent_evidence(self):
        from reversal_lag import replay_grid_orders
        pairs = [(True, True), (False, False), (False, False), (True, False), (True, False)]
        rows = [{"id": f"audit-{i}", "mode": "audit", "evidence": {
            "archive": {"ok": a}, "boot": {"ok": b}}} for i, (a, b) in enumerate(pairs)]
        rows[-1]["evidence"]["order"] = ["boot", "archive"]
        def report():
            return replay_grid_orders({"schema": 1, "generation": len(rows),
                                       "lastSlot": int(rows[-1]["id"][6:]), "receipts": rows})
        run, = report()["recorded_after_joint_failure"]
        self.assertEqual(run["prior_joint_observations"], 2)
        self.assertTrue(run["joint_onset_observed"])
        self.assertEqual((run["earliest_possible_match_lag"], run["first_confirmed_match_lag"]), (0, 1))
        self.assertEqual(report()["recorded_exclusive_failure_reversals"], [])
        rows[-2]["id"], rows[-1]["id"] = "audit-4", "audit-5"
        self.assertEqual(report()["recorded_after_joint_failure"], [])

    def test_latest_failure_sensitivity_keeps_the_other_check_and_history(self):
        from copy import deepcopy
        from reversal_lag import replay_grid_orders

        healthy, archive, boot, joint = (True, True), (False, True), (True, False), (False, False)

        def replay(history):
            rows = [dict(id=f"audit-{i}", mode="audit",
                         evidence={"archive": {"ok": a}, "boot": {"ok": b}})
                    for i, (a, b) in enumerate(history, 1)]
            state = dict(schema=1, lastSlot=len(rows), generation=len(rows), receipts=rows)
            original = deepcopy(state)
            report = replay_grid_orders(state)
            self.assertEqual(state, original)
            self.assertEqual(report["compared_slots"], list(range(1, len(rows) + 1)))
            return report

        prefix = [healthy] * 30
        for last in (healthy, archive, boot, joint):
            scenarios = replay(prefix + [last])["next_reversal_sensitivity"]
            self.assertEqual(len(scenarios), last.count(False))
            for scenario in scenarios:
                self.assertEqual(scenario["source_slot"], 31)
                index = ("archive", "boot").index(scenario["failed_check"])
                self.assertFalse(last[index])
                future = (boot, archive)[index]
                self.assertEqual(scenario["persistent_failure"], ("boot", "archive")[index])
                control = list(last)
                control[index] = True
                # Compare all twenty projections with actual grid decisions
                # on explicit synthetic continuations of both histories.
                for field, pair in (("as_recorded", last), ("if_check_passed", tuple(control))):
                    full = replay(prefix + [pair] + [future] * 33)
                    for group in full["groups"]:
                        lag = next((j for j in range(33)
                                    if (32 + j in group["archive_first_slots"]) == (future == archive)), None)
                        for name in group["settings"]:
                            self.assertEqual(scenario[field][name], lag)
        case, = replay(prefix + [boot])["next_reversal_sensitivity"]
        self.assertEqual(case["as_recorded"]["cost16p1"], 9)
        self.assertEqual(case["if_check_passed"]["cost16p1"], 4)
        self.assertIsNone(case["as_recorded"]["cost2p1"])

    def test_best_lag_at_each_substitution_count_matches_all_subsets(self):
        from itertools import combinations
        from reversal_lag import _persistent_lags, reversal_recovery_horizon

        # Include a joint failure and a skipped slot. Only the selected
        # diagnostic can change. Cover both directions and cold starts.
        affected = set()
        for history in (
            [(True, True)] * 20 + [(True, False), (True, True), (True, False),
                                   (True, True), (True, False), (True, False)] + [(True, True)] * 6,
            [(False, True)] * 4 + [(False, False)] + [(False, True)] * 4 + [(True, True)] * 7,
            [(False, True)] * 5 + [(True, True)] * 3,
            [(False, True), (True, False), (False, False)],
        ):
            slots = [2 * i for i in range(len(history))]
            original = history.copy()
            for case in reversal_recovery_horizon(slots, history):
                i = int(case["failed_check"] == "boot")
                failed = [j for j, row in enumerate(history) if not row[i]]
                curves = case["best_lag_by_substitution_count"]
                self.assertEqual(set(curves), set(case["effects"]))
                if curves:
                    affected.add(case["failed_check"])
                for k in range(len(failed) + 1):
                    trials = []
                    for subset in combinations(failed, k):
                        altered = [list(row) for row in history]
                        for j in subset:
                            altered[j][i] = True
                        trials.append(_persistent_lags(altered, (i == 0, i == 1)))
                    for name, curve in curves.items():
                        self.assertEqual(len(curve), len(failed) + 1)
                        self.assertEqual(curve[k], min(trial[name] for trial in trials))
            self.assertEqual(history, original)
        self.assertEqual(affected, {"archive", "boot"})

    def test_reversal_recovery_counts_all_failures_and_skips_slot_gaps(self):
        from reversal_lag import replay_timing_files
        import json

        rows = [dict(id=f"audit-{3*i}", mode="audit", actualMoneyMovedCents=0,
                     evidence=dict(archive=dict(ok=True), boot=dict(ok=i not in (21, 23, 25, 26))))
                for i in range(1, 33)]
        raw = json.dumps(dict(schema=1, generation=32, lastSlot=96, receipts=rows)).encode()
        report = replay_timing_files(raw, [], bounds_only=True)
        latest, = report["recovery_reversal_sensitivity"]
        self.assertNotIn("cost16p1", latest["changed_settings"])
        case, = report["reversal_recovery_horizon"]
        self.assertEqual(case["source_slots"], [63, 69, 75, 78])
        self.assertEqual(case["persistent_failure"], "archive")
        self.assertEqual(case["effects"]["cost16p1"],
                         dict(lag_now=9, control_lag_now=4, first_affected_after_passes=0,
                              unaffected_after_passes=6))
        self.assertEqual(case["effects"]["cost32p1"]["unaffected_after_passes"], 22)
        self.assertNotIn("cost2p1", case["effects"])

    def test_reversal_recovery_does_not_stop_at_a_temporary_tie(self):
        from reversal_lag import reversal_recovery_horizon

        # Nine archive failures still clear the threshold with one boot
        # failure. One pass evicts an archive failure before the joint one.
        history = [(False, True)] * 4 + [(False, False)] + [(False, True)] * 4 + [(True, True)] * 7
        cases = reversal_recovery_horizon(list(range(16)), history)
        archive, boot = cases
        self.assertEqual(archive["failed_check"], "archive")
        self.assertEqual(boot["source_slots"], [4])
        self.assertEqual(boot["effects"]["cost16p1"],
                         dict(lag_now=0, control_lag_now=0, first_affected_after_passes=1,
                              unaffected_after_passes=5))
        self.assertEqual(reversal_recovery_horizon(list(range(48)), history + [(True, True)] * 32), [])

    def test_recovery_preserves_passes_and_expires_by_observation(self):
        from reversal_lag import replay_grid_orders

        healthy, boot = (True, True), (True, False)

        def replay(passes, failure=boot):
            history = [healthy] * 31 + [failure] + [healthy] * passes
            # A gap after the failure is not an extra healthy observation.
            rows = [dict(id=f"audit-{i if i <= 32 else i + 10}", mode="audit",
                         evidence={"archive": {"ok": a}, "boot": {"ok": b}})
                    for i, (a, b) in enumerate(history, 1)]
            return replay_grid_orders(dict(schema=1, generation=len(rows), receipts=rows,
                                           lastSlot=len(rows) + (10 if passes else 0)))

        for passes, lag in ((1, 9), (7, 9), (8, 8), (11, 5), (12, 4), (16, 4), (31, 4)):
            report = replay(passes)
            self.assertEqual(report["next_reversal_sensitivity"], [])
            case, = report["recovery_reversal_sensitivity"]
            self.assertEqual((case["source_slot"], case["subsequent_passes"]), (32, passes))
            self.assertEqual(case["as_recorded"]["cost16p1"], lag)
            self.assertEqual(case["if_check_passed"]["cost16p1"], 4)
            self.assertEqual("cost16p1" in case["changed_settings"], lag != 4)
        self.assertEqual(replay(0)["recovery_reversal_sensitivity"], [])
        self.assertEqual(replay(1, healthy)["recovery_reversal_sensitivity"], [])
        self.assertEqual(replay(32)["recovery_reversal_sensitivity"], [])

    def test_recovery_isolates_each_check_of_most_recent_joint_failure(self):
        from reversal_lag import recovery_reversal_sensitivity, grid_archive_first, WIDTHS, PRIORS

        history = [(False, True)] * 20 + [(False, False), (True, True)]
        cases = recovery_reversal_sensitivity(list(range(1, 23)), history)
        self.assertEqual([c["failed_check"] for c in cases], ["archive", "boot"])
        for case, control, future in zip(cases, [(True, False), (False, True)],
                                        [(True, False), (False, True)]):
            self.assertEqual(case["source_slot"], 21)
            for key, pair in (("as_recorded", history[-2]), ("if_check_passed", control)):
                start = history[:-2] + [pair, history[-1]]
                for width in WIDTHS:
                    for prior in PRIORS:
                        lag = next((j for j in range(width + 1)
                                    if grid_archive_first((start + [future] * j)[-width:], width, prior)
                                    == (not future[0])), None)
                        self.assertEqual(case[key][f"cost{width}p{prior}"], lag)
        self.assertEqual(history[-2:], [(False, False), (True, True)])

    def test_persistence_scenario_uses_only_history_before_onset(self):
        from reversal_lag import replay_grid_orders

        def replay(history, gap=False, truncated=False):
            rows = [{"id": f"audit-{i + 1 + int(gap and i >= 32)}", "mode": "audit",
                     "evidence": {"archive": {"ok": a}, "boot": {"ok": b}}}
                    for i, (a, b) in enumerate(history)]
            return replay_grid_orders({"schema": 1, "generation": 65 if truncated else len(rows),
                                       "lastSlot": len(rows) + int(gap), "receipts": rows})

        healthy, archive, boot, joint = (True, True), (False, True), (True, False), (False, False)
        prefix = [healthy] * 32
        actual = replay(prefix + [archive, healthy])
        run, = actual["failure_order_groups"][0]["after_both_passed"]
        self.assertIsNone(run["observations_before_first_match"])
        scenario, = actual["persistence_scenarios"]
        self.assertEqual((scenario["start_slot"], scenario["failed_check"]), (33, "archive"))
        lags = scenario["first_match_lag_if_persistent"]
        self.assertEqual(lags["cost16p1"], 4)
        self.assertEqual(sum(lag is None for lag in lags.values()), 10)
        self.assertEqual(replay(prefix + [archive], gap=True)["persistence_scenarios"], [])
        clipped = replay(prefix + [archive] + [healthy] * 31, truncated=True)
        self.assertEqual(clipped["persistence_scenarios"], [scenario])

        # Compare every projection to an explicit continuation of the
        # same history. No extra receipt enters the short run's scores.
        for before in (healthy, archive, boot, joint):
            for failure in (archive, boot):
                if failure == before:
                    continue
                prefix = [before] * 31
                short = replay(prefix + [failure])
                projection, = short["persistence_scenarios"]
                self.assertEqual(len(short["compared_slots"]), 32)
                full = replay(prefix + [failure] * 33)
                self.assertEqual(full["persistence_scenarios"], [projection])
                expected = {}
                for group in full["groups"]:
                    lag = next((j for j in range(33)
                                if ((32 + j in group["archive_first_slots"]) == (failure == archive))), None)
                    expected.update(dict.fromkeys(group["settings"], lag))
                self.assertEqual(projection["first_match_lag_if_persistent"], expected)

    def test_first_exclusive_failure_after_both_passed(self):
        from reversal_lag import replay_grid_orders
        for failing, other in (("archive", "boot"), ("boot", "archive")):
            rows = [{"id": f"audit-{i}", "mode": "audit", "evidence": {
                failing: {"ok": i < 32}, other: {"ok": True}}} for i in range(38)]
            rows[34]["evidence"]["order"] = [failing, other]
            checkpoint = {"schema": 1, "generation": len(rows), "lastSlot": 37, "receipts": rows}
            report = replay_grid_orders(checkpoint)
            logged, = report["recorded_after_both_passed"]
            self.assertEqual((logged["start_slot"], logged["earliest_possible_match_lag"],
                              logged["first_confirmed_match_lag"]), (32, 0, 2))
            group = next(g for g in report["failure_order_groups"] if "cost16p1" in g["settings"])
            run, = group["after_both_passed"]
            self.assertEqual(run["observations_before_first_match"], 4 if failing == "archive" else 0)
            for i in range(32, 38):
                rows[i]["id"] = f"audit-{i + 1}"
            checkpoint["lastSlot"] = 38
            self.assertEqual(replay_grid_orders(checkpoint)["recorded_after_both_passed"], [])

    def test_frozen_candidate(self):
        row = limits(16, 1)
        self.assertEqual((row["archive_after_boot"], row["boot_after_archive"]), (14, 3))

    def test_shared_failures_in_an_otherwise_archive_only_window(self):
        for width in WIDTHS:
            for prior in PRIORS:
                bound = limits(width, prior)["max_shared_failures_for_archive_first"]
                for shared in range(width + 1):
                    history = [(True, i < shared) for i in range(width)]
                    archive = prior + sum(a for a, _ in history)
                    boot = prior + sum(b for _, b in history)
                    with self.subTest(width=width, prior=prior, shared=shared):
                        self.assertEqual(bound is not None and shared <= bound,
                                         5 * archive >= 24 * boot)
        self.assertEqual(limits(16, 1)["max_shared_failures_for_archive_first"], 2)

    def test_unreachable_archive_even_at_maximum_archive_count(self):
        for width in WIDTHS:
            for prior in PRIORS:
                reachable = limits(width, prior)["archive_after_boot"] is not None
                self.assertEqual(reachable, 5 * (prior + width) >= 24 * prior)

if __name__ == "__main__":
    unittest.main()
