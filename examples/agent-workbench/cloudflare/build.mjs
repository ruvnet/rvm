import fs from "node:fs/promises";
import path from "node:path";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
const output = path.join(root, ".cache/edge");
await fs.mkdir(output, { recursive: true });
const assets = {},
  files = {};
async function add(url, file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const digest = hash.digest("hex");
  assets[url] = [digest, (await fs.stat(file)).size];
  files[digest] = file;
  return digest;
}
async function walk(dir, pathname, filter = () => true) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, e.name),
      url = pathname + "/" + e.name;
    if (e.isDirectory()) await walk(file, url, filter);
    else if (filter(file)) await add(url, file);
  }
}
await walk(path.join(root, "public"), "");
await add("/embed.html", path.join(import.meta.dirname, "embed.html"));
await walk(path.join(root, "node_modules/unkernel/dist"), "/kernel", (s) =>
  /\.(wasm|mjs)$/.test(s),
);
for (const [url, file] of Object.entries({
  "/terminal/lib/xterm.mjs": "@xterm/xterm/lib/xterm.mjs",
  "/terminal/css/xterm.css": "@xterm/xterm/css/xterm.css",
  "/fit/addon-fit.mjs": "@xterm/addon-fit/lib/addon-fit.mjs",
  "/rvf/rvf_wasm.mjs": "@ruvector/rvf-wasm/pkg/rvf_wasm.mjs",
  "/rvf/rvf_wasm.js": "@ruvector/rvf-wasm/pkg/rvf_wasm.js",
  "/rvf/rvf_wasm_bg.wasm": "@ruvector/rvf-wasm/pkg/rvf_wasm_bg.wasm",
}))
  await add(url, path.join(root, "node_modules", file));

const trace = (await fs.readFile(process.argv[2], "utf8"))
  .trim()
  .split("\n")
  .map(JSON.parse);
const config = { disks: {}, packs: {} };
for (const name of ["debian", "tools"]) {
  const route = "/images/" + name + ".erofs",
    file = path.join(root, ".cache/images", name + ".erofs");
  const digest = await add(route, file);
  const immutable = "/images/" + digest + "/" + name + ".erofs";
  assets[immutable] = assets[route];
  const disk = (config.disks[name] = {
    url: immutable,
    etag: '"' + digest + '"',
    size: assets[route][1],
    extents: [],
  });
  const fd = await fs.open(file, "r");
  try {
    for (const phase of ["boot", "mcp", "codex", "claude"]) {
      const reqs = trace
        .filter((row) => row[0] === phase && row[1] === route)
        .map((row) => row.slice(2))
        .filter(
          ([s, e]) => !disk.extents.some(([lo, hi]) => lo <= s && e <= hi),
        )
        .sort((a, b) => a[0] - b[0]);
      const merged = [];
      for (const [s, e] of reqs) {
        if (s < 0 || e <= s || e > disk.size)
          throw Error("Invalid range for " + route);
        const tail = merged.at(-1);
        if (tail && s <= tail[1]) tail[1] = Math.max(tail[1], e);
        else merged.push([s, e]);
      }
      if (!merged.length) continue;
      // Cap new client packs, while keeping the first tool invocation compact.
      const capacity =
        phase === "boot" || phase === "mcp" ? 96 * 1024 ** 2 : 24 * 1024 ** 2;
      let group = [],
        used = 0;
      for (const [start, end] of merged) {
        for (let s = start; s < end; ) {
          const bound = Math.min(end, s + capacity - used);
          group.push([s, bound]);
          used += bound - s;
          s = bound;
          if (used === capacity) {
            await writePack(group);
            group = [];
            used = 0;
          }
        }
      }
      if (group.length) await writePack(group);
      async function writePack(ranges) {
        const buffers = [];
        let length = 0;
        for (const [s, e] of ranges) {
          const bytes = Buffer.alloc(e - s);
          const result = await fd.read(bytes, 0, bytes.length, s);
          if (result.bytesRead !== bytes.length)
            throw Error("Short read: " + file);
          buffers.push(bytes);
          length += bytes.length;
        }
        const pack = gzipSync(Buffer.concat(buffers, length), { level: 6 });
        const hash = createHash("sha256").update(pack).digest("hex");
        const url = "/hot/" + hash + ".gz",
          out = path.join(output, hash + ".gz");
        await fs.writeFile(out, pack);
        await add(url, out);
        config.packs[url] = length;
        let offset = 0;
        for (const [s, e] of ranges) {
          disk.extents.push([s, e, offset, url]);
          offset += e - s;
        }
      }
    }
  } finally {
    await fd.close();
  }
}
const json = JSON.stringify(config),
  id = createHash("sha256").update(json).digest("hex");
const configFile = path.join(output, "hot.json"),
  configUrl = "/hot/" + id + ".json";
await fs.writeFile(configFile, json);
await add(configUrl, configFile);
const html = (
  await fs.readFile(path.join(root, "public/index.html"), "utf8")
).replace(
  "</head>",
  '<meta name="rvm-release" content="' + configUrl + '"></head>',
);
const htmlFile = path.join(output, "index.html");
await fs.writeFile(htmlFile, html);
await add("/index.html", htmlFile);
await fs.writeFile(
  path.join(import.meta.dirname, "assets.json"),
  JSON.stringify(assets),
);
await fs.writeFile(path.join(output, "files.json"), JSON.stringify(files));
console.log(
  "Built",
  Object.keys(assets).length,
  "routes and",
  Object.keys(config.packs).length,
  "compressed packs.",
);
