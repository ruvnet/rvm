import unittest

from reversal_lag import PRIORS, WIDTHS, limits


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
    def test_entire_grid_in_both_directions(self):
        for width in WIDTHS:
            for prior in PRIORS:
                with self.subTest(width=width, prior=prior):
                    row = limits(width, prior)
                    self.assertEqual(row["archive_after_boot"], first_switch(width, prior, "archive"))
                    self.assertEqual(row["boot_after_archive"], first_switch(width, prior, "boot"))

    def test_frozen_candidate(self):
        row = limits(16, 1)
        self.assertEqual((row["archive_after_boot"], row["boot_after_archive"]), (14, 3))

    def test_unreachable_archive_even_at_maximum_archive_count(self):
        for width in WIDTHS:
            for prior in PRIORS:
                reachable = limits(width, prior)["archive_after_boot"] is not None
                self.assertEqual(reachable, 5 * (prior + width) >= 24 * prior)

if __name__ == "__main__":
    unittest.main()
