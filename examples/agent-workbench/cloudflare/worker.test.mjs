import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import test from "node:test";

// Exercise the production fetch handler using a built-in ESM module plus a
// fixture asset manifest; these tests need neither R2 credentials nor disks.
const active = "a".repeat(64);
const previous = "b".repeat(64);
const manifest = {
  ["/ui/" + active + ".json"]: [active, 100],
  "/app.js": ["new", 12],
  "/acceleration.js": ["sw", 33],
  "/index.html": ["page", 100],
  "/embed.html": ["embed", 125],
  "/bridge.html": ["bridge", 90],
};
const source = (
  await readFile(new URL("./worker.mjs", import.meta.url), "utf8")
).replace(
  'import assets from "./assets.json";',
  "const assets=" + JSON.stringify(manifest) + ";",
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
  for (const route of ["/", "/embed", "/bridge"]) {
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
