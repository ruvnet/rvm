import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

// Exercise the production fetch handler using a built-in ESM module plus a
// fixture asset manifest; these tests need neither R2 credentials nor disks.
const active = "a".repeat(64);
const previous = "b".repeat(64);
const toolBytes = Buffer.from("test guest package");
const toolDigest = createHash("sha256").update(toolBytes).digest("hex");
const toolSource = "https://example.org/pinned-tool";
const manifest = {
  "/guest-packages/tool.deb": [toolDigest, toolBytes.length, toolSource],
  ["/ui/" + active + ".json"]: [active, 100],
  "/app.js": ["new", 12],
  "/acceleration.js": ["sw", 33],
  "/index.html": ["page", 100],
  "/embed.html": ["embed", 125],
};
const source = (
  await readFile(new URL("./worker.mjs", import.meta.url), "utf8")
)
  .replace(
    'import assets from "./assets.json";',
    "const assets=" + JSON.stringify(manifest) + ";",
  )
  .replace(
    /from "(\.\/[^"]+\.mjs)"/g,
    (_, path) => "from " + JSON.stringify(new URL(path, import.meta.url).href),
  );
const { default: worker } = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);
const r2 = {
  async get(key) {
    if (key !== "ui-releases/" + previous + ".json") return null;
    return { json: async () => ({ "/app.js": ["old", 21] }) };
  },
};
function head(path, headers = {}) {
  return worker.fetch(
    new Request("https://console.example.org" + path, {
      method: "HEAD",
      headers,
    }),
    { BUCKET: r2, EMBED_ORIGIN: "https://parent.example.com" },
    {},
  );
}

test("Swarm has a direct URL and the Copilot bridge keeps its original entry points", async () => {
  const response = await head("/swarm");
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "https://console.example.org/?view=swarm#swarm");
  for (const path of ["/bridge", "/bridge.js", "/copilot"])
    assert.equal((await head(path)).status, 200);
  assert.equal((await head("/ui/" + previous + "/copilot.html")).status, 404);
});

test("current and archived browser imports keep their release on a custom origin", async () => {
  for (const [id, digest] of [
    [active, "new"],
    [previous, "old"],
  ]) {
    const res = await head("/ui/" + id + "/app.js");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("ETag"), '"' + digest + '"');
    assert.match(res.headers.get("Cache-Control"), /immutable/);
  }
  assert.equal((await head("/app.js")).headers.get("etag"), '"new"');
  assert.equal((await head("/ui/" + previous + "/unknown.js")).status, 404);
  assert.equal((await head("/ui/" + active + "/index.html")).status, 404);
  assert.equal((await head("/ui/" + "c".repeat(64) + "/app.js")).status, 404);
});

test("root and embed stay isolated and the pinned accelerator can control root", async () => {
  for (const route of ["/", "/embed"]) {
    const response = await head(route);
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("Cross-Origin-Embedder-Policy"),
      "require-corp",
    );
    assert.equal(
      response.headers.get("Content-Security-Policy"),
      "frame-ancestors 'self' https://parent.example.com",
    );
  }
  assert.equal(
    (await head("/ui/" + active + "/acceleration.js")).headers.get(
      "Service-Worker-Allowed",
    ),
    "/",
  );
  const range = await head("/ui/" + previous + "/app.js", {
    Range: "bytes=1-4",
  });
  assert.equal(range.headers.get("Content-Range"), "bytes 1-4/21");
});

test("only the plugin frame permits ChatGPT ancestors", async () => {
  const frame = await head("/chatgpt/workspace");
  assert.equal(frame.status, 200);
  assert.equal(frame.headers.get("etag"), '"page"');
  assert.equal(
    frame.headers.get("cross-origin-resource-policy"),
    "cross-origin",
  );
  assert.match(
    frame.headers.get("content-security-policy"),
    /https:\/\/chatgpt\.com /,
  );
  assert.doesNotMatch(
    (await head("/")).headers.get("content-security-policy"),
    /chatgpt/,
  );
  assert.equal((await head("/mcp")).status, 405);
});

test("a guest package cache miss verifies the complete release before serving a range", async (t) => {
  const existing = globalThis.caches;
  globalThis.caches = {
    default: { match: async () => null, put: async () => {} },
  };
  t.after(() => {
    if (existing) globalThis.caches = existing;
    else delete globalThis.caches;
  });
  let bytes = toolBytes;
  const upstream = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, toolSource);
    return new Response(bytes);
  });
  let saved;
  const bucket = {
    async get(key, options) {
      assert.equal(key, "objects/" + toolDigest);
      if (!saved) return null;
      return {
        body: options
          ? saved.subarray(
              options.range.offset,
              options.range.offset + options.range.length,
            )
          : saved,
      };
    },
    async put(key, data, options) {
      assert.equal(key, "objects/" + toolDigest);
      assert.equal(
        createHash("sha256").update(Buffer.from(data)).digest("hex"),
        options.sha256,
      );
      saved = Buffer.from(data);
    },
  };
  const fetchRange = () =>
    worker.fetch(
      new Request(
        "https://console.example.org/ui/" + active + "/guest-packages/tool.deb",
        { headers: { Range: "bytes=1-3" } },
      ),
      { BUCKET: bucket },
      { waitUntil() {} },
    );
  bytes = Buffer.alloc(toolBytes.length);
  assert.equal((await fetchRange()).status, 503);
  assert.equal(saved, undefined);
  bytes = toolBytes;
  const read = await fetchRange();
  assert.equal(read.status, 206);
  assert.equal(await read.text(), "est");
  assert.deepEqual(saved, toolBytes);
  assert.equal(await (await fetchRange()).text(), "est");
  assert.equal(upstream.mock.callCount(), 2);
});
