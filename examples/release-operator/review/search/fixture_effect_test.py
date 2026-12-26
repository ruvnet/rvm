"""Deterministic checks for the startup attribution, with no simulator runs."""
import hashlib
import unittest
from fractions import Fraction
from itertools import product
from math import prod
from pathlib import Path

from fixture_effect import LAWS, archive_probability, attribution, outcomes
from reversal_lag import grid_archive_first


class FixtureEffectTests(unittest.TestCase):
    def test_v1_reference_and_common_shock(self):
        source = Path(__file__).with_name("batch.rs").read_bytes()
        self.assertEqual(hashlib.sha256(source).hexdigest(),
                         "6a29fc3839db7443102218e99577ccd9d8126bf71daf7dd0e5b4a1de692fc87d")
        law = outcomes(LAWS["correlated"])
        self.assertEqual(sum(law.values()), 1)
        self.assertEqual(law[True, True], Fraction(1, 4) + Fraction(3, 4)*120*400/1024**2)
        self.assertEqual(law[True, False], Fraction(3, 4)*120*624/1024**2)

    def test_exact_decisions_on_short_histories_and_reversal_boundary(self):
        # Directly sum the existing v1 rule on tiny outcome spaces.
        for world, step in (("stable", 3), ("correlated", 4), ("quiet", 0),
                            ("reversal", 50), ("reversal", 51), ("reversal", 54)):
            for width in (2, 4, 16):
                if step >= 50 and width > 4:
                    continue
                laws = [outcomes(LAWS["after"] if world == "reversal" and i >= 50 else LAWS[world])
                        for i in range(max(0, step - width), step)]
                expected = Fraction()
                for history in product(*laws):
                    if grid_archive_first([(not a, not b) for a, b in history], width, 1):
                        expected += prod(p[pair] for p, pair in zip(laws, history))
                self.assertEqual(archive_probability(world, step, width, True), expected)

    def test_correlated_attribution_by_separate_failure_counts(self):
        # Independent reference: keep both counts and all three 10 bit
        # draw denominators. No margin compression or threshold search.
        counts = {(0, 0): 1}
        paths = 1024**3
        joint = 256*1024**2 + 768*120*400
        archive = 768*120*624
        boot = 768*904*400
        passed = 768*904*624
        self.assertEqual(joint + archive + boot + passed, paths)
        bare = []
        padded = []
        for n in range(65):
            def probability(padding):
                weight = sum(w for (a, b), w in counts.items()
                             if 5*(1 + a + padding) >= 24*(1 + b))
                return Fraction(weight, paths**n)

            bare.append(probability(0))
            if n <= 16:
                padded.append(probability(16 - n))
            if n == 64:
                break
            following = {}
            for (a, b), w in counts.items():
                for key, mass in (((a, b), passed), ((a+1, b), archive),
                                  ((a, b+1), boot), ((a+1, b+1), joint)):
                    following[key] = following.get(key, 0) + w*mass
            counts = following

        # First three decisions differ for every possible history.
        self.assertEqual(bare[:3], [0, 0, 0])
        self.assertEqual(padded[:3], [1, 1, 1])
        cost = Fraction(19*joint - 5*archive + 24*boot, paths)
        result = attribution()["correlated"]
        self.assertEqual(result["first_three_fixture_ms"], 3*cost/100)
        wide = sum(bare) + 35*bare[64]
        narrow = sum(bare[:16]) + 84*bare[16]
        inherited = sum(padded[:16]) + 84*padded[16]
        self.assertEqual(result["fixture_ms"], (inherited - narrow)*cost/100)
        self.assertEqual(result["window_ms"], (narrow - wide)*cost/100)
        self.assertEqual(result["total_ms"], (inherited - wide)*cost/100)

    def test_boot_trigger_uses_only_completed_observations(self):
        from fixture_effect import startup_switches

        pmf = outcomes(LAWS["correlated"])
        any_boot = startup_switches(pmf, include_joint=True)
        exclusive = startup_switches(pmf, include_joint=False)
        self.assertEqual(len(any_boot), 16)
        self.assertEqual(any_boot[0], exclusive[0])
        self.assertEqual(any_boot[0], 0)
        # A joint failure can change the second decision only for the
        # inclusive trigger. A boot failure alone changes it for both.
        self.assertEqual(any_boot[1] - exclusive[1], pmf[True, True])
        self.assertEqual(exclusive[1], pmf[False, True])
        # On the fourth boot failure v1 is already choosing boot first.
        self.assertEqual(startup_switches({(False, True): Fraction(1)}, include_joint=True),
                         [0, 1, 1] + [0]*13)
        self.assertEqual(startup_switches({(True, True): Fraction(1)}, include_joint=False),
                         [0]*16)

    def test_switch_probability_matches_direct_history(self):
        from fixture_effect import startup_switches

        pmf = outcomes(LAWS["correlated"])
        for include_joint in (False, True):
            switches = startup_switches(pmf, include_joint=include_joint)
            for n in range(6):
                expected = Fraction()
                for history in product(pmf, repeat=n):
                    if not any(b and (include_joint or not a) for a, b in history):
                        continue
                    recent = [(not a, not b) for a, b in history]
                    padded = grid_archive_first(recent, 16, 1)
                    # Leading passes contribute zero failures and take
                    # exactly the places that the fixture would occupy.
                    bare = grid_archive_first([(True, True)]*(16-n) + recent, 16, 1)
                    if padded != bare:
                        expected += prod(pmf[pair] for pair in history)
                self.assertEqual(switches[n], expected)

    def test_correlated_switches_by_subtracting_untriggered_histories(self):
        from math import comb
        from fixture_effect import startup_switches

        pmf = outcomes(LAWS["correlated"])
        # Count the complement independently. Histories without a trigger
        # contain passes, archive failures and possibly joint failures.
        for include_joint in (False, True):
            switches = startup_switches(pmf, include_joint=include_joint)
            for n, switched in enumerate(switches):
                affected = (archive_probability("correlated", n, 16, True)
                            - archive_probability("correlated", n, 16, False))
                untouched = Fraction()
                for joint in range(1 if include_joint else n + 1):
                    for archive in range(n - joint + 1):
                        passes = n - joint - archive
                        a = 1 + archive + joint
                        b = 1 + joint
                        if 5*a < 24*b <= 5*(a + 16 - n):
                            ways = comb(n, joint) * comb(n - joint, archive)
                            untouched += (ways * pmf[True, True]**joint
                                          * pmf[True, False]**archive
                                          * pmf[False, False]**passes)
                self.assertEqual(switched, affected - untouched)

    def test_boot_trigger_tradeoff_over_full_horizon(self):
        from fixture_effect import boot_trigger_effect

        reference = attribution()
        effects = boot_trigger_effect()
        for name in ("any_boot", "boot_only"):
            def change(world):
                row = effects[world][name]
                self.assertEqual(row["gap_vs_cold64_ms"],
                                 reference[world]["total_ms"] + row["change_vs_cost16p1_ms"])
                return row["change_vs_cost16p1_ms"]

            # Before step 16, reversal and stable have identical laws.
            self.assertEqual(change("stable"), change("reversal"))
            self.assertGreater(change("stable"), 0)
            self.assertLess(change("quiet"), 0)
            self.assertLess(change("correlated"), 0)
            self.assertGreater(effects["correlated"][name]["gap_vs_cold64_ms"], 0)
            self.assertLess(effects["reversal"][name]["gap_vs_cold64_ms"], 0)

    def test_trigger_mix_ties_are_exact_and_nearest(self):
        from fixture_effect import boot_trigger_effect, trigger_mix

        effects = boot_trigger_effect()
        report = trigger_mix()
        self.assertEqual(report["equal_mix_best"], "any_boot")
        ties = report["pairwise_ties_with_best"]
        self.assertEqual(set(ties), {"boot_only", "cost16p1"})
        for name, tie in ties.items():
            weights = tie["shares_at_tie"]
            self.assertEqual(set(weights), set(effects))
            self.assertEqual(sum(weights.values()), 1)
            self.assertGreaterEqual(min(weights.values()), 0)
            distance = sum(abs(p - Fraction(1, 4)) for p in weights.values()) / 2
            self.assertEqual(tie["total_variation"], distance)
            gaps = {}
            for w, row in effects.items():
                rival = 0 if name == "cost16p1" else row[name]["change_vs_cost16p1_ms"]
                gaps[w] = rival - row["any_boot"]["change_vs_cost16p1_ms"]
            self.assertEqual(sum(weights[w] * gaps[w] for w in weights), 0)
            # No redistribution of less mass can close the original gap.
            span = max(gaps.values()) - min(gaps.values())
            self.assertEqual(sum(gaps.values()) / 4, distance * span)

    def test_five_of_two_hundred_weights_reverse_trigger_preference(self):
        from fixture_effect import boot_trigger_effect, trigger_mix

        effects = boot_trigger_effect()
        distance = trigger_mix()["pairwise_ties_with_best"]["boot_only"]["total_variation"]
        self.assertTrue(Fraction(4, 200) < distance < Fraction(5, 200))

        def winner(shift):
            counts = {"stable": 50 + shift, "correlated": 50 - shift,
                      "quiet": 50, "reversal": 50}
            costs = {"cost16p1": 0}
            for name in ("boot_only", "any_boot"):
                costs[name] = sum(n * effects[w][name]["change_vs_cost16p1_ms"]
                                  for w, n in counts.items())
            return min(costs, key=costs.get)

        self.assertEqual(winner(4), "any_boot")
        self.assertEqual(winner(5), "boot_only")

    def test_prefix_choice_against_ordered_histories(self):
        from fixture_effect import prefix_effect

        report = prefix_effect()
        laws = {w: outcomes(LAWS[w]) for w in report}
        for row in report.values():
            self.assertEqual(row["switch_probability_by_step"][0], 0)
        # Exhaust the first five completed pairs in order. Compare both
        # choices over all possible next outcomes before choosing either.
        for n in range(1, 6):
            expected = dict.fromkeys(laws, Fraction())
            for history in product(laws["stable"], repeat=n):
                recent = [(not a, not b) for a, b in history]
                padded = grid_archive_first(recent, 16, 1)
                bare = grid_archive_first([(True, True)]*(16-n) + recent, 16, 1)
                if padded == bare:
                    continue
                self.assertTrue(padded)
                masses = {w: prod(law[pair] for pair in history)
                          for w, law in laws.items()}
                archive = boot = Fraction()
                for w, law in laws.items():
                    for (a, b), p in law.items():
                        archive += masses[w] * p * (24 if a else 29)
                        boot += masses[w] * p * (5 if b else 29)
                if boot < archive:
                    for w in laws:
                        expected[w] += masses[w]
            for w in laws:
                self.assertEqual(report[w]["switch_probability_by_step"][n], expected[w])

    def test_prefix_effect_beats_both_triggers_but_keeps_first_decision(self):
        from fixture_effect import boot_trigger_effect, prefix_effect

        report = prefix_effect()
        triggers = boot_trigger_effect()
        for w, row in report.items():
            probs = row["switch_probability_by_step"]
            self.assertEqual(len(probs), 16)
            for step, p in enumerate(probs):
                disagreement = (archive_probability(w, step, 16, True)
                                - archive_probability(w, step, 16, False))
                self.assertTrue(0 <= p <= disagreement)
            for rival in triggers[w].values():
                self.assertLess(row["gap_vs_cold64_ms"], rival["gap_vs_cold64_ms"])
        self.assertEqual(report["stable"]["change_vs_cost16p1_ms"],
                         report["reversal"]["change_vs_cost16p1_ms"])
        self.assertGreater(report["stable"]["change_vs_cost16p1_ms"], 0)
        # Even discarding all padding after step zero leaves its cost
        # plus the fixed window difference from step 16 onward.
        pmf = outcomes(LAWS["correlated"])
        first = sum((24*b - 5*a) * p for (a, b), p in pmf.items()) / 100
        floor = first + attribution()["correlated"]["window_ms"]
        self.assertGreater(floor, 0)
        self.assertGreater(report["correlated"]["gap_vs_cold64_ms"], floor)

    def test_equal_totals_hide_opposite_next_decisions(self):
        # Both histories have two archive failures and one boot failure.
        joint = [(True, True), (True, False), (False, False)]
        separate = [(True, False), (True, False), (False, True)]

        def boot_minus_archive(history):
            recent = [(not a, not b) for a, b in history]
            self.assertTrue(grid_archive_first(recent, 16, 1))
            self.assertFalse(grid_archive_first([(True, True)]*13 + recent, 16, 1))
            gap = Fraction()
            for world in ("stable", "reversal", "correlated", "quiet"):
                law = outcomes(LAWS[world])
                likelihood = prod(law[pair] for pair in history)
                for (a, b), p in law.items():
                    gap += likelihood * p * ((5 if b else 29) - (24 if a else 29))
            return gap

        # The common normalization is positive. Pool six permutations
        # with a joint failure and three with separate failures.
        first, second = boot_minus_archive(joint), boot_minus_archive(separate)
        self.assertLess(first, 0)
        self.assertGreater(second, 0)
        self.assertLess(6*first + 3*second, 0)

    def test_pairing_value_by_independent_joint_count_sum(self):
        from math import comb
        from fixture_effect import pairing_value

        result = pairing_value()
        rows = result["by_world"]
        laws = {w: outcomes(LAWS[w]) for w in rows}
        reference = attribution()
        costs = {w: reference[w]["total_ms"] for w in rows}
        for n in range(1, 16):
            for a, b in product(range(n+1), repeat=2):
                if 5*(a+1) >= 24*(b+1) or 5*(a+17-n) < 24*(b+1):
                    continue
                changes = {}
                for w, law in laws.items():
                    # Choose the archive failure positions, then the boot
                    # failures inside and outside that set.
                    mass = sum(comb(n, a)*comb(a, j)*comb(n-a, b-j)
                               * law[True, True]**j * law[True, False]**(a-j)
                               * law[False, True]**(b-j) * law[False, False]**(n-a-b+j)
                               for j in range(max(0, a+b-n), min(a, b)+1))
                    changes[w] = mass * (5*law[True, False] - 24*law[False, True]
                                         - 19*law[True, True]) / 100
                if sum(changes.values()) < 0:
                    for w in rows:
                        costs[w] += changes[w]
        for w, row in rows.items():
            self.assertEqual(row["counts_gap_vs_cold64_ms"], costs[w])
        loss = sum(costs[w] - rows[w]["paired_gap_vs_cold64_ms"] for w in rows) / 4
        self.assertEqual(result["equal_mix_loss_ms"], loss)
        self.assertGreater(loss, 0)
        self.assertLess(rows["correlated"]["counts_minus_paired_ms"], 0)

    def test_stable_budget_upper_bound_and_attaining_fraction(self):
        from collections import defaultdict
        from fixture_effect import stable_budget

        result = stable_budget()
        budget = result["equal_mix_change_ms"]["stable"]
        cutoff = result["switch_if_likelihood_ratio_above"]
        fraction = result["boundary_fraction_for_bound"]
        self.assertTrue(0 <= fraction < 1)
        laws = {w: outcomes(LAWS[w]) for w in ("stable", "correlated")}
        delta = {w: (5*p[True, False] - 24*p[False, True] - 19*p[True, True]) / 100
                 for w, p in laws.items()}
        # Any admissible selection has saving <= price * budget plus all
        # positive excesses. Verify equality without sorting the histories.
        price = -cutoff * delta["correlated"] / delta["stable"]
        upper = price * budget
        spent = saved = Fraction()
        states = {w: {(0, 0, 0): Fraction(1)} for w in laws}
        for n in range(1, 16):
            for w, law in laws.items():
                following = defaultdict(Fraction)
                for (a, b, joint), mass in states[w].items():
                    for (x, y), p in law.items():
                        following[a+x, b+y, joint+x*y] += mass * p
                states[w] = following
            for key, mass in states["stable"].items():
                a, b, _ = key
                if 5*(a+1) >= 24*(b+1) or 5*(a+17-n) < 24*(b+1):
                    continue
                cost = mass * delta["stable"]
                gain = -states["correlated"][key] * delta["correlated"]
                excess = gain - price * cost
                upper += max(0, excess)
                take = fraction if excess == 0 else int(excess > 0)
                spent += take * cost
                saved += take * gain
        self.assertEqual(spent, budget)
        self.assertEqual(saved, upper)
        self.assertEqual(upper, result["max_correlated_saving_ms"])

    def test_stable_budget_leaves_little_correlated_headroom(self):
        from fixture_effect import stable_budget

        result = stable_budget()
        prior = result["equal_mix_change_ms"]
        strict = result["strict_cutoff_change_ms"]
        self.assertLessEqual(strict["stable"], prior["stable"])
        self.assertEqual(strict["stable"], strict["reversal"])
        self.assertLessEqual(-strict["correlated"], result["max_correlated_saving_ms"])
        extra = result["max_extra_saving_over_equal_mix_ms"]
        self.assertEqual(extra, result["max_correlated_saving_ms"] + prior["correlated"])
        self.assertGreater(extra, 0)
        self.assertLess(extra, Fraction(5, 1_000_000))

    def test_padding_expires_and_window_effect_is_separate(self):
        self.assertEqual(archive_probability("correlated", 0, 16, True), 1)
        self.assertEqual(archive_probability("correlated", 0, 16, False), 0)
        for step in (16, 17, 64, 99):
            self.assertEqual(archive_probability("correlated", step, 16, True),
                             archive_probability("correlated", step, 16, False))
        result = attribution()
        self.assertEqual(result["stable"]["fixture_ms"], result["reversal"]["fixture_ms"])
        self.assertLess(result["stable"]["fixture_ms"], 0)
        self.assertGreater(result["correlated"]["fixture_ms"], 0)
        for row in result.values():
            self.assertEqual(row["fixture_ms"] + row["window_ms"], row["total_ms"])
