//! Offline paired search over two permitted diagnostic orders. Rust std only.
use std::{env, process, time::Instant};

const STEPS: usize = 100;
const ARMS: usize = 8;
const BASELINES: usize = 3;
const GRID_WIDTHS: [u32; 5] = [2, 4, 8, 16, 32];
const GRID_PRIORS: [u32; 4] = [1, 2, 4, 8];
const GRID_SIZE: usize = GRID_WIDTHS.len() * GRID_PRIORS.len();
#[derive(Clone, Copy)]
struct Rule {
    width: u32,
    prior: u32,
}
fn grid_rule(id: usize) -> Rule {
    Rule {
        width: GRID_WIDTHS[id % 5],
        prior: GRID_PRIORS[id / 5],
    }
}
fn slate(parent: usize, offset: usize) -> [usize; 5] {
    let mut ids = [parent; 5];
    for (i, id) in (0..GRID_SIZE)
        .map(|i| (offset + i) % GRID_SIZE)
        .filter(|&id| id != parent)
        .take(4)
        .enumerate()
    {
        ids[1 + i] = id;
    }
    ids
}
fn rules(ids: &[usize; 5]) -> [Rule; ARMS] {
    std::array::from_fn(|i| match i {
        0 | 1 => Rule {
            width: 64,
            prior: 1,
        },
        2 => Rule { width: 4, prior: 1 },
        _ => grid_rule(ids[i - 3]),
    })
}
const WORLDS: [&str; 4] = ["stable", "reversal", "correlated", "quiet"];
const MAX_EPISODES: u64 = 1_250_000;

fn mix(mut x: u64) -> u64 {
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d049bb133111eb);
    x ^ (x >> 31)
}

fn outcome(world: usize, step: usize, draw: u64) -> (bool, bool) {
    let (archive, boot) = match world {
        0 => (832, 80),
        1 if step < 50 => (832, 80),
        1 => (60, 832),
        2 => (120, 400),
        _ => (24, 40),
    };
    let common = world == 2 && (draw >> 32) & 1023 < 256;
    (
        common || (draw & 1023) < archive,
        common || ((draw >> 16) & 1023) < boot,
    )
}

fn mask(width: u32) -> u64 {
    u64::MAX >> (64 - width)
}

fn archive_first(arm: usize, rule: Rule, a: u64, b: u64, size: usize) -> bool {
    let width = rule.width;
    let available = if arm == 0 { size.min(64) as u32 } else { width };
    let history_mask = if available == 0 { 0 } else { mask(available) };
    let a_count = rule.prior + (a & history_mask).count_ones();
    let b_count = rule.prior + (b & history_mask).count_ones();
    if arm == 2 {
        // Preserve the signed v1 operation order, including the binary64 tie.
        let n = f64::from(width + 2);
        return 5.0 * (f64::from(a_count) / n) >= f64::from(b_count) / n;
    }
    5 * a_count >= 24 * b_count
}

fn episode(slot: u32, index: u32, rules: &[Rule; ARMS]) -> ([i32; ARMS], i32) {
    let world = (index % 4) as usize;
    let mut rng = mix((u64::from(slot) << 32) | u64::from(index));
    // The original 64-row signed fixture ends with 23 archive failures;
    // the earliest 24 observations were boot failures. Bit zero is newest.
    let (mut a, mut b) = (mask(23), mask(24) << 40);
    let mut totals = [0; ARMS];
    let mut oracle = 0;
    for step in 0..STEPS {
        rng = rng.wrapping_add(0x9e3779b97f4a7c15);
        let (af, bf) = outcome(world, step, mix(rng));
        oracle += if bf {
            5
        } else if af {
            24
        } else {
            29
        };
        for (arm, total) in totals.iter_mut().enumerate() {
            let first = archive_first(arm, rules[arm], a, b, step);
            *total += match (first, af, bf) {
                (true, true, _) => 24,
                (false, _, true) => 5,
                _ => 29,
            };
        }
        a = (a << 1) | u64::from(af);
        b = (b << 1) | u64::from(bf);
    }
    (totals, oracle)
}

#[derive(Default)]
struct Group {
    count: u64,
    totals: [i64; ARMS],
    delta_sq: [i64; BASELINES],
}

impl Group {
    fn add(&mut self, scores: &[i32; ARMS], candidate: usize) {
        self.count += 1;
        for (sum, score) in self.totals.iter_mut().zip(scores) {
            *sum += i64::from(*score);
        }
        for (i, sq) in self.delta_sq.iter_mut().enumerate() {
            *sq += i64::from(scores[candidate] - scores[i]).pow(2);
        }
    }
    fn mean(&self, arm: usize) -> f64 {
        self.totals[arm] as f64 / (self.count * STEPS as u64) as f64
    }
    fn best(&self, choices: std::ops::Range<usize>) -> usize {
        choices.min_by_key(|&i| self.totals[i]).unwrap()
    }
    fn ci(&self, candidate: usize, baseline: usize) -> (f64, f64) {
        let n = self.count as f64;
        let sum = (self.totals[candidate] - self.totals[baseline]) as f64;
        let variance = ((self.delta_sq[baseline] as f64 - sum * sum / n) / (n - 1.0)).max(0.0);
        let margin = 1.96 * (variance / n).sqrt();
        (
            (sum / n - margin) / STEPS as f64,
            (sum / n + margin) / STEPS as f64,
        )
    }
}

fn run(slot: u32, n: u32, parent: usize, offset: usize, confirm: bool) {
    let ids = slate(parent, offset);
    let rules = rules(&ids);
    let names: [String; ARMS] = std::array::from_fn(|arm| match arm {
        0 => "cold64".into(),
        1 => "raw64".into(),
        2 => "legacy4".into(),
        _ => format!("cost{}p{}", rules[arm].width, rules[arm].prior),
    });
    let start = Instant::now();
    let mut train = Group::default();
    for i in (0..n).filter(|i| i % 5 != 0) {
        train.add(&episode(slot, i, &rules).0, BASELINES);
    }
    let winner = if confirm {
        BASELINES
    } else {
        train.best(BASELINES..ARMS)
    };
    let mut validation = Group::default();
    let mut oracle_sum = 0i64;
    let mut worlds: [Group; 4] = Default::default();
    for i in (0..n).step_by(5) {
        let (scores, oracle) = episode(slot, i, &rules);
        oracle_sum += i64::from(oracle);
        validation.add(&scores, winner);
        worlds[(i % 4) as usize].add(&scores, winner);
    }
    let base = validation.best(0..BASELINES);
    let gain = 1.0 - validation.mean(winner) / validation.mean(base);
    // Relative gate uses the strongest comparator. Every stratum must also pass.
    let gate = gain >= 0.25
        && (0..BASELINES).all(|i| validation.ci(winner, i).1 < 0.0)
        && worlds
            .iter()
            .all(|g| g.totals[winner] <= g.totals[g.best(0..BASELINES)]);
    println!(
        "{{\"schema\":1,\"model\":\"paired-release-order-v1\",\"slot\":{slot},\"creator\":\"rUv\","
    );
    println!(
        "\"oracle_total_modeled_ms\":{oracle_sum},\"max_gain_fraction_on_validation\":{:.8},",
        1.0 - oracle_sum as f64 / validation.totals[base] as f64
    );
    println!("\"confirm_parent\":{confirm},");
    println!("\"parent_id\":{parent},\"grid_offset\":{offset},\"candidate_id\":{},\"candidate_ids\":{:?},",ids[winner-BASELINES],ids);
    println!("\"episodes\":{n},\"steps_per_episode\":{STEPS},\"arms\":{ARMS},\"unique_incidents\":{},\"policy_evaluations\":{},", u64::from(n)*100,u64::from(n)*800);
    println!("\"train_episodes\":{},\"validation_episodes\":{},\"frozen_candidate\":\"{}\",\"strongest_baseline\":\"{}\",", train.count,validation.count,names[winner],names[base]);
    println!(
        "\"train_total_modeled_ms\":{:?},\"arm_order\":{:?},\"validation_total_modeled_ms\":{:?},",
        train.totals, names, validation.totals
    );
    println!("\"candidate_mean_modeled_ms\":{:.8},\"baseline_mean_modeled_ms\":{:.8},\"gain_fraction\":{gain:.8},",validation.mean(winner),validation.mean(base));
    println!("\"paired_delta_95ci_ms\":{{");
    for (i, name) in names[..BASELINES].iter().enumerate() {
        let (lo, hi) = validation.ci(winner, i);
        println!(
            "\"{name}\":[{lo:.8},{hi:.8}]{}",
            if i + 1 == BASELINES { "" } else { "," }
        );
    }
    println!("}},\"strata\":[");
    for (i, g) in worlds.iter().enumerate() {
        let best = g.best(0..BASELINES);
        println!("{{\"world\":\"{}\",\"episodes\":{},\"candidate_ms\":{:.8},\"best_baseline\":\"{}\",\"baseline_ms\":{:.8}}}{}",WORLDS[i],g.count,g.mean(winner),names[best],g.mean(best),if i==3 {""} else {","});
    }
    println!(
        "],\"screen_pass\":{gate},\"elapsed_seconds\":{:.6}}}",
        start.elapsed().as_secs_f64()
    );
}

fn main() {
    let mut args: Vec<_> = env::args().skip(1).collect();
    let confirm = args.last().is_some_and(|a| a == "confirm");
    if confirm {
        args.pop();
    }
    let parsed: Result<Vec<u32>, _> = args.iter().map(|s| s.parse()).collect();
    if let Ok(values) = parsed {
        if let [slot, n, parent, offset] = values.as_slice() {
            if (100..=MAX_EPISODES).contains(&u64::from(*n))
                && n % 20 == 0
                && (*parent as usize) < GRID_SIZE
                && (*offset as usize) < GRID_SIZE
            {
                run(*slot, *n, *parent as usize, *offset as usize, confirm);
                return;
            }
        }
    }
    eprintln!("usage: batch UTC_HOUR EPISODES PARENT_ID GRID_OFFSET [confirm] (episodes 100..1250000 multiple of 20, IDs 0..19)");
    process::exit(2);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn check_against_direct_history() {
        for slot in [0, 1, 417] {
            let rules = rules(&slate(slot as usize % 20, (slot as usize + 7) % 20));
            for index in 0..20 {
                let mut h: Vec<(bool, bool)> = (0..64).map(|i| (i > 40, i < 24)).collect();
                let mut rng = mix((u64::from(slot) << 32) | u64::from(index));
                let mut expected = [0; ARMS];
                for t in 0..STEPS {
                    rng = rng.wrapping_add(0x9e3779b97f4a7c15);
                    let event = outcome(index as usize % 4, t, mix(rng));
                    for j in 0..ARMS {
                        let n = if j == 0 {
                            t.min(64)
                        } else {
                            rules[j].width as usize
                        };
                        let recent = &h[h.len() - n..];
                        let a = rules[j].prior as usize + recent.iter().filter(|e| e.0).count();
                        let b = rules[j].prior as usize + recent.iter().filter(|e| e.1).count();
                        let first = if j == 2 {
                            5.0 * (a as f64 / (n + 2) as f64) >= b as f64 / (n + 2) as f64
                        } else {
                            5 * a >= 24 * b
                        };
                        expected[j] += if first && event.0 {
                            24
                        } else if !first && event.1 {
                            5
                        } else {
                            29
                        };
                    }
                    h.push(event);
                }
                let (actual, oracle) = episode(slot, index, &rules);
                assert_eq!(actual, expected);
                assert!(expected.iter().all(|s| *s >= oracle));
            }
        }
    }
}
