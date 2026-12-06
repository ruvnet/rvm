import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const base = "https://rvm-mcpfs-preview.ruv.workers.dev/";
const expected =
  "37c650b543ed92f1435b4dfd23e550588a3a372c7dd57864f79faa74115cb382";
async function fetchBytes(url, limit) {
  const { stdout } = await run(
    "curl",
    [
      "--proto",
      "=https",
      "--fail",
      "--silent",
      "--show-error",
      "--max-time",
      "35",
      "--max-filesize",
      String(limit),
      url,
    ],
    { encoding: "buffer", maxBuffer: limit },
  );
  return stdout;
}
async function archive() {
  const m = JSON.parse(await fetchBytes(base + "mcpfs/manifest.json", 4096));
  if (
    m.sha256 !== expected ||
    m.bytes !== 4459466 ||
    m.runtime !== "rust-wasmi-wasip1"
  )
    throw Error("Release differs from pinned fixture");
  const bytes = await fetchBytes(
    base + "mcpfs/" + expected + ".tar.gz",
    m.bytes,
  );
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== expected || bytes.length !== m.bytes)
    throw Error("Package integrity mismatch");
  return { bytes: bytes.length, sha256: digest, runtime: m.runtime };
}
async function boot() {
  const runner = fileURLToPath(
    new URL("../agent-workbench/public/headless.mjs", import.meta.url),
  );
  const { stdout } = await run(process.execPath, [runner, "--url", base], {
    timeout: 130000,
    maxBuffer: 65536,
    killSignal: "SIGKILL",
  });
  const result = JSON.parse(stdout);
  if (!/^13(?:\.\d+)*$/.test(result.debianVersion))
    throw Error("Unexpected Debian release");
  return { debianVersion: result.debianVersion, bootMs: result.bootMs };
}
export async function probe(order, checks = { archive, boot }, onDiagnostic) {
  const evidence = { order };
  for (const name of order) {
    try {
      evidence[name] = { ok: true, ...(await checks[name]()) };
    } catch {
      evidence[name] = {
        ok: false,
        error:
          name === "archive"
            ? "Archive verification failed"
            : "Guest boot verification failed",
      };
    }
    if (onDiagnostic) await onDiagnostic(name, structuredClone(evidence[name]));
  }
  evidence.passed =
    order.length === 2 &&
    evidence.archive?.ok === true &&
    evidence.boot?.ok === true;
  return evidence;
}
