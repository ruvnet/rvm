"""Offline analytic limits for the twenty frozen v1 candidate rules.

A full window of failures exclusive to one diagnostic is followed by failures
exclusive to the other. Lag counts newly observed outcomes before the next
decision selects the new failing check first. Zero means already selected.
None means unreachable even after replacing the whole window. These synthetic
step responses do not estimate field latency or change a policy score.
"""
import json

WIDTHS = (2, 4, 8, 16, 32)
PRIORS = (1, 2, 4, 8)


def limits(width, prior):
    # For k archive-only outcomes following a boot-only window, v1 chooses
    # archive when 5*(prior+k) >= 24*(prior+width-k). Ties favor archive.
    archive_lag = (24 * width + 19 * prior + 28) // 29
    # In the reverse direction boot needs a strict inequality.
    boot_lag = max(0, (5 * width - 19 * prior) // 29 + 1)
    # Every observation contains an archive failure. If k also contain boot
    # failures, archive remains first while 5*(prior+width) >= 24*(prior+k).
    shared_limit = (5 * width - 19 * prior) // 24
    return {
        "width": width,
        "prior": prior,
        "archive_after_boot": archive_lag if archive_lag <= width else None,
        "boot_after_archive": boot_lag,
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
        "shared_burst_excess_ms": {
            "during": (24 - 5) * max(0, shared_limit + 1),
            "recovery": 5 * min(width, width - shared_limit),
        },
        "max_shared_failures_for_archive_first": shared_limit if shared_limit >= 0 else None,
    }


if __name__ == "__main__":
    print(json.dumps([limits(w, p) for p in PRIORS for w in WIDTHS], indent=2))
