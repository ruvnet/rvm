use serde_json::json;
use std::{
    error::Error,
    fs, io,
    process::{Command, Output},
    time::Instant,
};

fn call(id: &str, sequence: usize) -> io::Result<Output> {
    Command::new("/usr/bin/timeout")
        .args([
            "-k",
            "1",
            "10",
            "/mnt/cognitum/tools/read_episode",
            &format!("--id={id}"),
            &format!("--sequence={sequence}"),
        ])
        .output()
}

fn main() -> Result<(), Box<dyn Error>> {
    let mount = "/mnt/cognitum";
    if fs::read_to_string(format!("{mount}/resources/episode/fixture/demo"))?
        != "RVM fixture episode 1\n"
        || fs::read_to_string(format!("{mount}/skills/fixture/inspect/SKILL.md"))?
            != "# Inspect a fixture episode\n"
    {
        return Err("Fixture resource or skill content mismatch".into());
    }
    let mut samples = Vec::with_capacity(100);
    for sequence in 0..100 {
        let start = Instant::now();
        let output = call("demo", sequence)?;
        samples.push(start.elapsed().as_secs_f64() * 1000.0);
        if !output.status.success()
            || std::str::from_utf8(&output.stdout)?.trim_end() != format!("episode:demo:{sequence}")
        {
            return Err(format!(
                "Incorrect response at call {sequence}: {}",
                String::from_utf8_lossy(&output.stderr)
            )
            .into());
        }
    }
    let denied = call("private", 0)?;
    let diagnostic = [denied.stderr, denied.stdout].concat();
    if denied.status.code() != Some(1)
        || !std::str::from_utf8(&diagnostic)?.contains("DENIED_FIXTURE_SCOPE")
    {
        return Err("Missing explicit scope denial".into());
    }
    samples.sort_by(f64::total_cmp);
    println!(
        "{}",
        json!({"calls":samples.len(),"resource":true,"skill":true,"denied":true,
        "p50Ms":samples[49],"p95Ms":samples[94],"runtime":"rust-wasmi-wasip1"})
    );
    Ok(())
}
