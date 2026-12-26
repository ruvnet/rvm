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
