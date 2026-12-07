// Offline only. Each observation covers one check from invocation to completion.
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {replay} from "./observed-cost.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");

export function replayTimingFile(checkpointBytes, timingBytes) {
  const checkpoint = JSON.parse(checkpointBytes);
  const timings = JSON.parse(timingBytes);
  const checkpointSha256 = digest(checkpointBytes);
  if (timings?.model !== "full-check-elapsed-ms-v1" || timings.checkpointSha256 !== checkpointSha256)
    throw Error("Timing source or checkpoint digest mismatch");
  if (!Array.isArray(checkpoint.receipts) || !Array.isArray(timings.rows) ||
      timings.rows.length !== checkpoint.receipts.length || timings.rows.length > 64)
    throw Error("Expected one timing pair per receipt");

  const byId = new Map(timings.rows.map(row => [row.id, row]));
  for (const receipt of checkpoint.receipts) {
    const row = byId.get(receipt.id);
    if (!row || !byId.delete(receipt.id)) throw Error("Missing or duplicate timing pair");
    for (const check of ["archive", "boot"]) {
      const duration = row[check + "ElapsedMs"];
      const result = receipt.evidence[check];
      if (!Number.isFinite(duration) || duration < 0 || duration > 86400000)
        throw Error("Invalid full check duration");
      if (Object.hasOwn(result, "elapsedMs") && result.elapsedMs !== duration)
        throw Error("Timing conflicts with recorded duration");
      result.elapsedMs = duration;
    }
  }
  return {...replay(checkpoint), checkpointSha256, timingsSha256: digest(timingBytes)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [checkpoint, timings, ...extra] = process.argv.slice(2);
  if (!checkpoint || !timings || extra.length) throw Error("Expected CHECKPOINT.json TIMINGS.json");
  console.log(JSON.stringify(replayTimingFile(readFileSync(checkpoint), readFileSync(timings))));
}
