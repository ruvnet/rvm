"""Attribute the v1 cost16p1 versus cold64 gap without sampling episodes.

Assume independent uniform draws across steps, retaining the within-step
common shock in batch.rs at 47cce74e. This is a distributional calculation,
not a prediction of a particular seed or a measurement of field latency.
Report modeled ms per position, always against cold64, even in a regime
where a different baseline wins. Positive total_ms means cost16p1 is
slower. fixture_ms changes only the initialization of the 16 row window.
window_ms compares empty 16 and 64 row histories. first_three_fixture_ms
is part of fixture_ms, normalized over the same 100 positions.
"""
import argparse
import json
from bisect import bisect_left
from collections import Counter, defaultdict
from fractions import Fraction
from functools import lru_cache
from itertools import accumulate, combinations_with_replacement, product
from math import factorial, lcm, prod

# Archive, boot and common failure thresholds out of 1024.
LAWS = {"stable": (832, 80, 0), "reversal": (832, 80, 0),
        "correlated": (120, 400, 256), "quiet": (24, 40, 0),
        "after": (60, 832, 0)}


def outcomes(law):
    """Mass by (archive failed, boot failed). A common shock forces both."""
    a, b, shock = (Fraction(x, 1024) for x in law)
    return {(False, False): (1-shock)*(1-a)*(1-b),
            (True, False): (1-shock)*a*(1-b),
            (False, True): (1-shock)*(1-a)*b,
            (True, True): shock + (1-shock)*a*b}


@lru_cache(maxsize=256)
def margin_counts(law, n):
    """Integer weights for 5 * archive failures minus 24 * boot failures."""
    if not n:
        return (0,), (0, 1)
    pmf = outcomes(law)
    scale = lcm(*(p.denominator for p in pmf.values()))
    margins, cumulative = margin_counts(law, n - 1)
    counts = defaultdict(int)
    for (a, b), mass in pmf.items():
        weight = int(scale * mass)
        for i, margin in enumerate(margins):
            counts[margin + 5*a - 24*b] += weight * (cumulative[i+1] - cumulative[i])
    keys = tuple(sorted(counts))
    return keys, tuple(accumulate((counts[k] for k in keys), initial=0))


def archive_probability(world, step, width, padded):
    """Probability of archive first before observing the current position."""
    if not 0 <= step < 100 or width not in (2, 4, 8, 16, 32, 64) or (padded and width > 32):
        raise ValueError("Expected a v1 position and supported history width")
    size = min(step, width)
    after = min(size, max(0, step - 50)) if world == "reversal" else 0
    # The final 23 fixture rows failed archive. No fixture boot failures
    # survive in a grid window. The prior contributes 5 - 24 to the margin.
    threshold = 19 - (5 * min(23, width - size) if padded else 0)
    left, prefix = margin_counts(LAWS[world], size - after)
    right, weights = margin_counts(LAWS["after"], after)
    # Sum over the two independent portions of the history. Include ties.
    mass = 0
    for i, margin in enumerate(right):
        j = bisect_left(left, threshold - margin)
        mass += (weights[i+1] - weights[i]) * (prefix[-1] - prefix[j])
    return Fraction(mass, weights[-1] * prefix[-1])


def attribution():
    """Use a 16 row window without padding as the intermediate comparator."""
    report = {}
    for world in ("stable", "reversal", "correlated", "quiet"):
        fixture = window = first_three = Fraction()
        for step in range(100):
            current = LAWS["after"] if world == "reversal" and step >= 50 else LAWS[world]
            # On the current independent draw, archive first costs 24 ms
            # extra if boot fails and saves 5 ms if archive fails. Both
            # terms apply on a joint failure. Passes cancel.
            delta = sum((24*b - 5*a)*p for (a, b), p in outcomes(current).items())
            padded = archive_probability(world, step, 16, True)
            bare = archive_probability(world, step, 16, False)
            cold = archive_probability(world, step, 64, False)
            fixture += (padded - bare) * delta
            # At step 2 even two boot-only failures leave 5*15 >= 24*3
            # with padding. Even two archive failures give 5*3 < 24 cold.
            if step < 3:
                first_three += (padded - bare) * delta
            window += (bare - cold) * delta
        report[world] = {"first_three_fixture_ms": first_three / 100,
                         "fixture_ms": fixture / 100, "window_ms": window / 100,
                         "total_ms": (fixture + window) / 100}
    return report


def startup_switches(pmf, *, include_joint):
    """Probability of switching from archive first to boot first at each step.

    After the first qualifying boot failure, discard only the remaining
    fixture rows. Keep all real outcomes, both priors and the v1 rule.
    The two histories coincide after 16 observations. Within that prefix
    the outcome law is constant, including in the reversal world.
    """
    # State holds the margin without padding and whether a trigger has
    # occurred. Removing archive failures can move the margin only down.
    states = {(-19, False): Fraction(1)}
    switches = []
    for step in range(16):
        padding = 5 * (16 - step)
        switches.append(sum((p for (margin, seen), p in states.items()
                             if seen and -padding <= margin < 0), Fraction()))
        # Incorporate this step only after counting its decision.
        following = defaultdict(Fraction)
        for (margin, seen), weight in states.items():
            for (a, b), p in pmf.items():
                trigger = b and (include_joint or not a)
                following[margin + 5*a - 24*b, seen or trigger] += weight*p
        states = following
    return switches


def boot_trigger_effect():
    """Compare two startup counterfactuals under the unchanged v1 costs.

    Changes and gaps are expected ms per position over all 100 positions.
    Negative means faster. Counts are expected switches per episode.
    """
    report = {}
    for world, reference in attribution().items():
        pmf = outcomes(LAWS[world])
        # Boot first instead of archive first saves 24 on a boot failure
        # and adds 5 on an archive failure. A joint failure thus saves 19.
        delta = sum((5*a - 24*b)*p for (a, b), p in pmf.items())
        report[world] = {}
        for name, include_joint in (("any_boot", True), ("boot_only", False)):
            count = sum(startup_switches(pmf, include_joint=include_joint))
            change = count * delta / 100
            report[world][name] = {
                "expected_switches": count,
                "change_vs_cost16p1_ms": change,
                "gap_vs_cold64_ms": reference["total_ms"] + change,
            }
    return report


def _startup_costs(worlds):
    """Joint laws and expected boot first minus archive first costs."""
    laws = {w: outcomes(LAWS[w]) for w in worlds}
    delta = {w: sum((5*a - 24*b)*p for (a, b), p in law.items())
             for w, law in laws.items()}
    return laws, delta


def _disagreement_masses(laws):
    """Completed prefix probabilities where dropping padding changes order."""
    pairs = tuple(product((False, True), repeat=2))
    for n in range(1, 16):
        # Within this prefix, every permutation has the same likelihood.
        # Keep joint failures distinct from separate failures of each check.
        for history in combinations_with_replacement(pairs, n):
            margin = -19 + sum(5*a - 24*b for a, b in history)
            if not (-5*(16-n) <= margin < 0):
                continue  # The two histories give the same decision.
            counts = Counter(history)
            copies = factorial(n) // prod(factorial(k) for k in counts.values())
            yield n, {w: copies * prod(law[pair] ** k for pair, k in counts.items())
                      for w, law in laws.items()}


def prefix_effect():
    """Best equal-mix expectation from choosing padded or bare at each step.

    Keep the original first decision. Both diagnostics always run, so the
    choice cannot affect future observations. Reconsider padding after each
    completed pair until it expires. This bound assumes the v1 laws are
    known, but the regime and current outcome are hidden.
    """
    reference = attribution()
    laws, delta = _startup_costs(reference)
    switches = {w: [Fraction()] * 16 for w in laws}
    for n, mass in _disagreement_masses(laws):
        # Equal priors and posterior normalization cancel in the sign.
        if sum(mass[w] * delta[w] for w in laws) < 0:
            for w in laws:
                switches[w][n] += mass[w]

    report = {}
    for w, probabilities in switches.items():
        change = sum(probabilities) * delta[w] / 100
        report[w] = {"change_vs_cost16p1_ms": change,
                     "gap_vs_cold64_ms": reference[w]["total_ms"] + change,
                     "switch_probability_by_step": probabilities}
    return report


def stable_budget():
    """Bound correlated savings at the stable cost of the equal mix rule.

    Preserve the first decision and all real outcomes as in prefix_effect.
    The stable and reversal laws coincide throughout startup. Both checks
    run, so changing an order cannot alter any later prefix probability.
    All changes use cost16p1 as reference in modeled ms per position.
    """
    reference = prefix_effect()
    laws, delta = _startup_costs(reference)
    budget = reference["stable"]["change_vs_cost16p1_ms"]
    # Pool ties so the deterministic cutoff needs only a likelihood ratio.
    # Every possible prefix has positive probability in the stable regime.
    groups = {}
    for _, mass in _disagreement_masses(laws):
        ratio = mass["correlated"] / mass["stable"]
        group = groups.setdefault(ratio, dict.fromkeys(laws, Fraction()))
        for w in laws:
            group[w] += mass[w] * delta[w] / 100

    # The ratio orders switches by correlated saving per unit of stable
    # cost. Taking a fraction of the boundary group gives an upper bound
    # even if every history could be selected with a different probability.
    change = dict.fromkeys(laws, Fraction())
    for ratio in sorted(groups, reverse=True):
        group = groups[ratio]
        remaining = budget - change["stable"]
        if group["stable"] > remaining:
            fraction = remaining / group["stable"]
            bound = -change["correlated"] - fraction * group["correlated"]
            saved = -reference["correlated"]["change_vs_cost16p1_ms"]
            return {
                "equal_mix_change_ms": {w: row["change_vs_cost16p1_ms"]
                                        for w, row in reference.items()},
                "strict_cutoff_change_ms": change,
                "switch_if_likelihood_ratio_above": ratio,
                "boundary_fraction_for_bound": fraction,
                "max_correlated_saving_ms": bound,
                "max_extra_saving_over_equal_mix_ms": bound - saved,
            }
        for w in laws:
            change[w] += group[w]
    raise AssertionError("Expected the equal mix budget to exclude some switches")


def pairing_value():
    """Value of retaining joint failures beyond the two failure counts.

    Compare the same reversible startup choices as prefix_effect, using only
    the current totals and prefix length for the restricted decision. The
    underlying draws still include the common shock. All costs are modeled
    ms per position over the same 100 positions. Positive loss favors pairs.
    """
    paired = prefix_effect()
    laws, delta = _startup_costs(paired)
    # Pool every ordered history with these totals before choosing. Taking
    # the minimum inside this sum would leak the hidden joint count.
    states = {w: {(0, 0): Fraction(1)} for w in laws}
    switches = {w: [Fraction()] * 16 for w in laws}
    for n in range(1, 16):
        for w, law in laws.items():
            following = defaultdict(Fraction)
            for (archives, boots), mass in states[w].items():
                for (a, b), p in law.items():
                    following[archives + a, boots + b] += mass * p
            states[w] = following
        for a, b in product(range(n + 1), repeat=2):
            if not -5*(16-n) <= 5*a - 24*b - 19 < 0:
                continue
            if sum(states[w][a, b] * delta[w] for w in laws) < 0:
                for w in laws:
                    switches[w][n] += states[w][a, b]

    by_world = {}
    for w, row in paired.items():
        change = sum(switches[w]) * delta[w] / 100
        loss = change - row["change_vs_cost16p1_ms"]
        by_world[w] = {"paired_gap_vs_cold64_ms": row["gap_vs_cold64_ms"],
                       "counts_gap_vs_cold64_ms": row["gap_vs_cold64_ms"] + loss,
                       "counts_minus_paired_ms": loss}
    return {"equal_mix_loss_ms": sum(r["counts_minus_paired_ms"]
                                     for r in by_world.values()) / len(laws),
            "by_world": by_world}


def trigger_mix():
    """How far can regime shares move before another startup rule ties?

    Start with v1's equal episode shares. Hold each conditional law fixed.
    Distance is total variation (half the sum of absolute share changes).
    This compares modeled expectations, without replaying or resampling.
    """
    effects = boot_trigger_effect()
    costs = {"cost16p1": dict.fromkeys(effects, Fraction())}
    for name in ("any_boot", "boot_only"):
        costs[name] = {w: row[name]["change_vs_cost16p1_ms"]
                       for w, row in effects.items()}
    share = Fraction(1, len(effects))
    means = {name: sum(row.values()) * share for name, row in costs.items()}
    best = min(means, key=means.get)
    ties = {}
    for name, row in costs.items():
        if name == best:
            continue
        gap = {w: row[w] - costs[best][w] for w in effects}
        dest = min(gap, key=gap.get)
        if gap[dest] > 0:
            ties[name] = None  # Strictly worse in every regime.
            continue
        weights = dict.fromkeys(effects, share)
        remaining = means[name] - means[best]
        # Each unit moved reduces the gap by at most source minus minimum.
        # Filling the minimum from the largest gaps first attains that bound.
        for source in sorted(gap, key=gap.get, reverse=True):
            if not remaining:
                break
            reduction = gap[source] - gap[dest]
            moved = min(share, remaining / reduction)
            weights[source] -= moved
            weights[dest] += moved
            remaining -= moved * reduction
        ties[name] = {"total_variation": weights[dest] - share,
                      "shares_at_tie": weights}
    return {"equal_mix_best": best, "change_vs_cost16p1_ms": means,
            "pairwise_ties_with_best": ties}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--boot-trigger", action="store_const", dest="report",
                      const=boot_trigger_effect,
                      help="compare removing fixture rows after any boot failure "
                           "or only after a boot failure with a passing archive")
    mode.add_argument("--trigger-mix", action="store_const", dest="report",
                      const=trigger_mix,
                      help="minimum regime share shift to tie the best startup rule")
    mode.add_argument("--prefix-effect", action="store_const", dest="report",
                      const=prefix_effect,
                      help="bound reversible padding choices using completed pairs")
    mode.add_argument("--pairing-value", action="store_const", dest="report",
                      const=pairing_value,
                      help="compare paired outcomes with current failure totals")
    mode.add_argument("--stable-budget", action="store_const", dest="report",
                      const=stable_budget,
                      help="bound correlated savings at the equal mix stable cost")
    parser.set_defaults(report=attribution)
    args = parser.parse_args()
    print(json.dumps(args.report(), default=float, indent=2))
