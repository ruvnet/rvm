// Monetary values are USD cents. The host validates ranges before crossing the Wasm ABI.
const PILOT_CAP: u32 = 500;

#[no_mangle]
pub extern "C" fn authorize(net: u32, committed: u32, quote: u32) -> u32 {
    let ceiling = (net / 5).min(PILOT_CAP);
    (quote == 0 || committed.checked_add(quote).is_some_and(|n| n <= ceiling)) as u32
}

// Minimize work until the first actionable failure. Both checks still execute.
// The fixed cost model assigns one unit to checking the archive and five to boot.
#[no_mangle]
pub extern "C" fn boot_first(
    archive_train: u32,
    boot_train: u32,
    both_train: u32,
    archive_holdout: u32,
    boot_holdout: u32,
    both_holdout: u32,
) -> u32 {
    let improves = |archive: u32, boot: u32, both: u32| {
        u64::from(boot) > 5 * u64::from(archive) + 4 * u64::from(both)
    };
    (boot_train >= 3
        && boot_holdout >= 2
        && improves(archive_train, boot_train, both_train)
        && improves(archive_holdout, boot_holdout, both_holdout)) as u32
}
