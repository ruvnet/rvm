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
  "/bridge.html": ["bridge", 90],
};
// Inline the fixture manifest and the shared embed-origin module, which the
// real bundle resolves through wrangler.
const shared = (
  await readFile(new URL("../embed-origin.mjs", import.meta.url), "utf8")
).replaceAll("export function", "function");
const source = (
  await readFile(new URL("./worker.mjs", import.meta.url), "utf8")
)
  .replace(
    'import assets from "./assets.json";',
    "const assets=" + JSON.stringify(manifest) + ";",
  )
  .replace(
    'import { embedParent, bridgeParentsJson } from "../embed-origin.mjs";',
    shared,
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
function head(path, headers = {}, embed = "https://parent.example.com") {
  return worker.fetch(
    new Request("https://console.example.org" + path, {
      method: "HEAD",
      headers,
    }),
    { BUCKET: r2, EMBED_ORIGIN: embed },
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

test("EMBED_ORIGIN is validated and a bad value never breaks pages", async () => {
  const csp = async (embed) => {
    const res = await head("/bridge", {}, embed);
    assert.equal(res.status, 200);
    return [
      res.headers.get("Content-Security-Policy"),
      res.headers.get("Cross-Origin-Resource-Policy"),
    ];
  };
  const none = ["frame-ancestors 'self'", "same-origin"];
  for (const bad of [
    "not a url",
    "null",
    "http://evil.example",
    "javascript:alert(1)",
    "file:///tmp/x",
    "https://*.a.com",
    "https://a.com;script-src",
    "https://a.com,b.com",
    "https://a.com.",
    "https://a.com b.com",
    "https://",
    "",
    null,
  ])
    assert.deepEqual(await csp(bad), none, String(bad));
  assert.deepEqual(await csp("https://pro.example.com/path?q=1#f"), [
    "frame-ancestors 'self' https://pro.example.com",
    "cross-origin",
  ]);
  assert.deepEqual(await csp("http://localhost:3000"), [
    "frame-ancestors 'self' http://localhost:3000",
    "cross-origin",
  ]);
  assert.deepEqual(await csp("http://127.0.0.1:4174"), [
    "frame-ancestors 'self' http://127.0.0.1:4174",
    "cross-origin",
  ]);
});

test("EMBED_ORIGIN accepts a short list for nested framing, all or nothing", async () => {
  const { embedParent } = await import("../embed-origin.mjs");
  const a = "https://pro.cognitum.one",
    b = "https://cognitum.one",
    c = "https://www.cognitum.one";
  assert.equal(embedParent(a), a);
  assert.equal(embedParent([a, b, c].join(" ")), [a, b, c].join(" "));
  assert.equal(embedParent([a, b, c].join(",")), [a, b, c].join(" "));
  assert.equal(embedParent("  " + a + " ,\t" + b + "\n"), a + " " + b);
  assert.equal(embedParent(a + " " + b + " " + a + "/x " + b), a + " " + b);
  assert.equal(
    embedParent("https://a.com:8443 http://localhost:3000"),
    "https://a.com:8443 http://localhost:3000",
  );
  const four = [
    "https://a.com",
    "https://b.com",
    "https://c.com",
    "https://d.com",
  ];
  assert.equal(embedParent(four.join(" ")), four.join(" "));
  assert.equal(embedParent([...four, "https://e.com"].join(" ")), "");
  assert.equal(
    embedParent([...four, "https://a.com"].join(" ")),
    four.join(" "),
  );
  for (const bad of [
    a + " *",
    a + " https://*.cognitum.one",
    a + " http://evil.example",
    a + " https://cognitum.one;script-src",
    a + " https://user@evil.com",
    a + " https://cognitum.one@evil.com",
    a + " https://cognitum.one.",
    a + " javascript:alert(1)",
    a + " self",
    a + " https://",
    "*",
    " , ",
    ",",
  ])
    assert.equal(embedParent(bad), "", bad);
  // A look-alike is just another origin, never a match for the real one.
  assert.equal(
    embedParent("https://cognitum.one.evil.com"),
    "https://cognitum.one.evil.com",
  );
  const res = await head("/bridge", {}, a + " " + b + " " + c);
  assert.equal(
    res.headers.get("Content-Security-Policy"),
    "frame-ancestors 'self' " + [a, b, c].join(" "),
  );
  assert.equal(res.headers.get("Cross-Origin-Resource-Policy"), "cross-origin");
  const bad = await head("/bridge", {}, a + " https://*.cognitum.one");
  assert.equal(
    bad.headers.get("Content-Security-Policy"),
    "frame-ancestors 'self'",
  );
  assert.equal(bad.headers.get("Cross-Origin-Resource-Policy"), "same-origin");
});

test("embedParent hardening: unicode separators, loopback look-alikes, excess origins", async () => {
  const { embedParent, bridgeParents } = await import("../embed-origin.mjs");
  const a = "https://a.com",
    b = "https://b.com";
  for (const sep of [
    "\u00a0",
    "\u2003",
    "\u3000",
    "\u2028",
    "\u200b",
    "\u000b",
    "\f",
  ])
    assert.equal(embedParent(a + sep + b), "", JSON.stringify(sep));
  for (const bad of [
    "http://localhost.evil.com",
    "http://127.0.0.1.evil.com",
    "http://localhost:3000.evil.com",
    "http://[::1]:3000",
    "http://0.0.0.0",
    "http://127.1",
    a + " http://localhost.evil.com",
  ])
    assert.equal(embedParent(bad), "", bad);
  assert.equal(embedParent("x ".repeat(2000)), "");
  assert.equal(
    embedParent(
      Array.from({ length: 6 }, (_, i) => "https://h" + i + ".com").join(" "),
    ),
    "",
  );
  // The direct-parent pin: the first entry, or an explicit BRIDGE_PARENT.
  assert.equal(bridgeParents(a + " " + b, undefined), a);
  assert.equal(bridgeParents(b + " " + a, ""), b);
  assert.equal(bridgeParents(a, undefined), a);
  assert.equal(bridgeParents(undefined, undefined), "");
  assert.equal(bridgeParents("not a url", undefined), "");
  assert.equal(bridgeParents(a + " " + b, b), b);
  assert.equal(bridgeParents(a + " " + b, a + "," + b), a + " " + b);
  assert.equal(bridgeParents(a + " " + b, "https://*.b.com"), "");
  assert.equal(bridgeParents(a + " " + b, "https://c.com extra"), "");
});

test("/bridge-parents.json delivers only the direct parent, never the whole frame-ancestors list", async () => {
  const get = async (embed, bridge, method = "GET") => {
    const res = await worker.fetch(
      new Request("https://console.example.org/bridge-parents.json", {
        method,
      }),
      { BUCKET: r2, EMBED_ORIGIN: embed, BRIDGE_PARENT: bridge },
    );
    return res;
  };
  const a = "https://pro.cognitum.one",
    b = "https://cognitum.one";
  let res = await get(a + " " + b + " https://www.cognitum.one");
  assert.deepEqual(await res.json(), { v: 1, parents: [a] });
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("Content-Type"), "application/json");
  assert.equal(res.headers.get("Cross-Origin-Resource-Policy"), "same-origin");
  assert.deepEqual(await (await get(a)).json(), { v: 1, parents: [a] });
  assert.deepEqual(await (await get(a + " " + b, b)).json(), {
    v: 1,
    parents: [b],
  });
  assert.deepEqual(await (await get(undefined)).json(), { v: 1, parents: [] });
  assert.deepEqual(await (await get("*")).json(), { v: 1, parents: [] });
  assert.deepEqual(await (await get(a, "bad;value")).json(), {
    v: 1,
    parents: [],
  });
  assert.equal((await get(a, undefined, "HEAD")).status, 200);
  const post = await worker.fetch(
    new Request("https://console.example.org/bridge-parents.json", {
      method: "POST",
    }),
    { BUCKET: r2, EMBED_ORIGIN: a },
  );
  assert.equal(post.status, 405);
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
