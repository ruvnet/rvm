// Executed inside Debian with the bundled Ruflo CLI and a loopback-only registry.
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

const exec = promisify(execFile);
const temp = await mkdtemp("/tmp/npx-tag-test.");
const pkg = JSON.parse(
  await readFile("/opt/rvm/node_modules/ruflo/package.json", "utf8"),
);
const lock = JSON.parse(
  await readFile("/opt/rvm/node_modules/.package-lock.json", "utf8"),
).packages["node_modules/ruflo"];
const launcher = process.argv[2];
const pinned = {
  name: pkg.name,
  version: pkg.version,
  bin: pkg.bin,
  dist: {
    tarball: lock.resolved,
    integrity: lock.integrity,
  },
};
const moved = {
  name: "ruflo",
  version: "999.0.0-test.1",
  bin: { ruflo: "test-cli.js" },
};
const folder = temp + "/package";
await mkdir(folder);
await writeFile(folder + "/package.json", JSON.stringify(moved));
await writeFile(
  folder + "/test-cli.js",
  '#!/usr/bin/env node\nconsole.log("test registry release");\n',
  { mode: 0o755 },
);
await exec("/bin/tar", ["-czf", temp + "/test.tgz", "-C", temp, "package"]);
const archive = await readFile(temp + "/test.tgz");
let selected = pinned;
const requests = [];
const server = createServer((request, response) => {
  requests.push(request.url);
  if (request.url === "/ruflo") {
    response.writeHead(200, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    response.end(
      JSON.stringify({
        name: pkg.name,
        "dist-tags": { latest: selected.version },
        versions: { [selected.version]: selected },
      }),
    );
  } else if (request.url === "/moved.tgz") {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.end(archive);
  } else {
    response.writeHead(404);
    response.end();
  }
});
await new Promise((resolve, reject) =>
  server.once("error", reject).listen(0, "127.0.0.1", resolve),
);
const registry = "http://127.0.0.1:" + server.address().port;
moved.dist = {
  tarball: registry + "/moved.tgz",
  integrity: "sha512-" + createHash("sha512").update(archive).digest("base64"),
};
async function npx() {
  const { stdout } = await exec(
    "/opt/rvm/bin/node",
    ["--input-type=module", "--eval", launcher, "--", "--version"],
    {
      cwd: temp,
      env: {
        ...process.env,
        npm_config_registry: registry,
        npm_config_cache: temp + "/cache",
        npm_config_yes: "true",
        npm_config_audit: "false",
        npm_config_fetch_retries: "0",
        npm_config_update_notifier: "false",
      },
      timeout: 60000,
    },
  );
  return { stdout: stdout.trim(), requests: requests.splice(0) };
}
try {
  const match = await npx();
  selected = moved;
  console.log(
    JSON.stringify({ version: pkg.version, match, moved: await npx() }),
  );
} finally {
  server.close();
}
