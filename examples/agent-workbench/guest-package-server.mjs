import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guestPackages } from "./public/guest-packages.js";

const directory = fileURLToPath(
  new URL("./.cache/guest-packages/", import.meta.url),
);
const download = promisify(execFile);
const pending = new Map();
async function verifiedFile(pkg) {
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, pkg.name);
  const valid = async (file) => {
    const bytes = await fs.readFile(file);
    return (
      bytes.length === pkg.bytes &&
      createHash("sha256").update(bytes).digest("hex") === pkg.sha256
    );
  };
  if (await valid(target).catch(() => false)) return target;
  const tmp = target + "." + randomUUID();
  try {
    await download("curl", [
      "--fail",
      "--silent",
      "--show-error",
      "--location",
      "--proto",
      "=https",
      "--max-time",
      "90",
      "--output",
      tmp,
      pkg.source,
    ]);
    if (!(await valid(tmp)))
      throw Error("Guest package integrity check failed");
    await fs.rename(tmp, target);
    return target;
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
export function serveGuestPackages(app) {
  for (const pkg of Object.values(guestPackages)) {
    app.get("/guest-packages/" + pkg.name, async (_req, res) => {
      if (!pending.has(pkg.name))
        pending.set(
          pkg.name,
          verifiedFile(pkg).catch((e) => {
            pending.delete(pkg.name);
            throw e;
          }),
        );
      try {
        await pending.get(pkg.name);
        res.sendFile(pkg.name, { root: directory });
      } catch {
        res.status(503).send("Verified guest package unavailable");
      }
    });
  }
}
