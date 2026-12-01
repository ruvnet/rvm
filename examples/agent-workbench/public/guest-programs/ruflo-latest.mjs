// This program runs as the terminal user, with the terminal's cwd and PTY.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const modules = "/opt/rvm/node_modules";
const env = {
  ...process.env,
  npm_config_fetch_retries: process.env.npm_config_fetch_retries ?? "1",
  npm_config_fetch_timeout: process.env.npm_config_fetch_timeout ?? "30000",
  npm_config_prefer_online: "true",
};
let prefix;

function installedReleaseMatches() {
  const manifest = readJson(join(modules, "ruflo/package.json"));
  const lock = readJson(join(modules, ".package-lock.json")).packages[
    "node_modules/ruflo"
  ];
  if (
    manifest.name !== "ruflo" ||
    manifest.version !== lock?.version ||
    manifest.bin?.ruflo !== lock.bin?.ruflo ||
    !lock.resolved ||
    new URL(lock.resolved).origin !== "https://registry.npmjs.org" ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(lock.integrity)
  )
    return;

  // Ask npm so the user's registry, proxy, certificates and npmrc apply.
  const lookup = spawnSync(
    "/usr/local/bin/npm",
    [
      "view",
      "ruflo@latest",
      "version",
      "dist.tarball",
      "dist.integrity",
      "--json",
    ],
    { encoding: "utf8", env },
  );
  if (lookup.status !== 0) return;
  const release = JSON.parse(lookup.stdout);
  if (
    release.version === lock.version &&
    release["dist.tarball"] === lock.resolved &&
    release["dist.integrity"] === lock.integrity
  ) {
    return {
      name: manifest.name,
      version: lock.version,
      bin: manifest.bin,
      resolved: lock.resolved,
      integrity: lock.integrity,
    };
  }
}

try {
  try {
    const release = installedReleaseMatches();
    if (release) {
      // libnpmexec checks a global package's resolved tarball for tagged specs.
      prefix = mkdtempSync(join(tmpdir(), "rvm-npx-"));
      const pkg = join(prefix, "lib/node_modules/ruflo");
      mkdirSync(pkg, { recursive: true });
      mkdirSync(join(prefix, "bin"));
      writeFileSync(join(pkg, "package.json"), JSON.stringify(release));
      symlinkSync(join(modules, "ruflo/bin"), join(pkg, "bin"));
      symlinkSync("/opt/rvm/bin/ruflo", join(prefix, "bin/ruflo"));
      env.npm_config_prefix = prefix;
    }
  } catch {
    // Older tool images may have no installed lock. npx handles those normally.
  }
  const child = spawnSync(
    "/usr/local/bin/npx",
    ["ruflo@latest", ...process.argv.slice(1)],
    { env, stdio: "inherit" },
  );
  if (child.error) console.error(child.error.message);
  process.exitCode = child.status ?? 1;
} finally {
  if (prefix) rmSync(prefix, { force: true, recursive: true });
}
