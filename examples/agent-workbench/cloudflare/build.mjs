import { guestPackages } from "../public/guest-packages.js";
import fs from "node:fs/promises";
import path from "node:path";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

const root = path.resolve(import.meta.dirname, "..");
const output = path.join(root, ".cache/edge");
await fs.mkdir(output, { recursive: true });
const uiOnly = process.argv[2] === "--ui-only";
const manifestFile = path.join(import.meta.dirname, "assets.json");
const filesFile = path.join(output, "files.json");
const previousAssets = uiOnly
  ? JSON.parse(await fs.readFile(manifestFile))
  : {};
const assets = Object.fromEntries(
  Object.entries(previousAssets).filter(([url]) =>
    /^\/(?:images|hot|kernel|terminal|fit|rvf)\//.test(url),
  ),
);
const files = uiOnly ? JSON.parse(await fs.readFile(filesFile)) : {};
const uploads = {};
const uiObjects = path.join(output, "ui-objects");
await fs.mkdir(uiObjects, { recursive: true });

async function add(url, file) {
  if (!/^\/(?:images|hot|kernel|terminal|fit|rvf)\//.test(url)) {
    // Keep upload bytes stable even if a local source file changes after build.
    const bytes = await fs.readFile(file);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const snapshot = path.join(uiObjects, digest);
    await fs.writeFile(snapshot, bytes);
    assets[url] = [digest, bytes.byteLength];
    files[digest] = snapshot;
    return digest;
  }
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
for (const [route, [digest]] of Object.entries(assets)) {
  if (
    route !== "/index.html" &&
    route !== "/bridge.html" &&
    !/^\/(?:images|hot|kernel|terminal|fit|rvf)\//.test(route)
  ) {
    uploads["objects/" + digest] = files[digest];
  }
}
for (const pkg of Object.values(guestPackages)) {
  assets["/guest-packages/" + pkg.name] = [pkg.sha256, pkg.bytes, pkg.source];
}
await add("/embed.html", path.join(import.meta.dirname, "embed.html"));
if (uiOnly) {
  await buildUI();
  process.exit(0);
}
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
        for (let s = start; s < end;) {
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

await buildUI();

async function buildUI() {
  const configFilePath = path.join(output, "hot.json");
  const configDigest = createHash("sha256")
    .update(await fs.readFile(configFilePath))
    .digest("hex");
  const releaseUrl = "/hot/" + configDigest + ".json";
  if (assets[releaseUrl]?.[0] !== configDigest)
    throw Error("Guest delivery manifest mismatch");

  // All relative ES imports resolve within this release directory. The import
  // map also pins the app's absolute package imports to the same snapshot.
  const ui = Object.fromEntries(
    Object.entries(assets)
      .filter(
        ([url]) => !/^\/(?:images|hot)\//.test(url) && !url.endsWith(".html"),
      )
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const uiJson = JSON.stringify(ui);
  const uiId = createHash("sha256").update(uiJson).digest("hex");
  const prefix = "/ui/" + uiId;
  const indexFile = path.join(output, "ui-" + uiId + ".json");
  await fs.writeFile(indexFile, uiJson);
  await add(prefix + ".json", indexFile);
  uploads["ui-releases/" + uiId + ".json"] = indexFile;
  uploads["objects/" + uiId] = indexFile;
  const imports = Object.fromEntries(
    ["kernel", "terminal", "fit", "rvf"].map((dir) => [
      "/" + dir + "/",
      prefix + "/" + dir + "/",
    ]),
  );
  // Both pages share one release: pinned URLs, import map and disk manifest.
  for (const page of ["index", "bridge"]) {
    // Start the page's imports in parallel as soon as the document head arrives.
    const preload = (
      page === "index"
        ? [
            "/app.js",
            "/editor.js",
            "/dashboard.js",
            "/kernel/web.mjs",
            "/terminal/lib/xterm.mjs",
          ]
        : ["/bridge.js", "/guest-boot.js", "/kernel/web.mjs"]
    )
      .map(
        (route) => '<link rel="modulepreload" href="' + prefix + route + '">',
      )
      .join("");
    const html = (
      await fs.readFile(path.join(root, "public/" + page + ".html"), "utf8")
    )
      .replace(
        /\b(src|href)="(\/[^"?#]*)(?:\?[^"]*)?"/g,
        (original, attr, url) =>
          Object.hasOwn(ui, url) ? attr + '="' + prefix + url + '"' : original,
      )
      .replace(
        "</head>",
        '<meta name="rvm-release" content="' +
          releaseUrl +
          '">' +
          '<script type="importmap">' +
          JSON.stringify({ imports }) +
          "</script>" +
          preload +
          "</head>",
      );
    const htmlFile = path.join(output, page + ".html");
    await fs.writeFile(htmlFile, html);
    await add("/" + page + ".html", htmlFile);
  }
  for (const route of ["/embed.html", "/index.html", "/bridge.html"]) {
    const [digest] = assets[route];
    uploads["objects/" + digest] = files[digest];
  }
  const currentDigests = new Set(
    Object.values(assets).map(([digest]) => digest),
  );
  for (const digest of Object.keys(files))
    if (!currentDigests.has(digest)) delete files[digest];
  await fs.writeFile(manifestFile, JSON.stringify(assets));
  await fs.writeFile(filesFile, JSON.stringify(files));
  await fs.writeFile(
    path.join(output, "ui-upload.json"),
    JSON.stringify(uploads),
  );
  console.log(
    "UI release",
    uiId,
    "with",
    Object.keys(ui).length,
    "browser assets.",
  );
}
