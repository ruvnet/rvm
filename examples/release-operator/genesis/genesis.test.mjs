import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { build } from "./build.mjs";
test("genesis serves exact historic bytes and accepts reads only", async () => {
  const { source, sha256 } = await build();
  const worker = (
    await import(
      "data:text/javascript;base64," + Buffer.from(source).toString("base64")
    )
  ).default;
  const get = (path, init) =>
    worker.fetch(new Request("https://example.test" + path, init));
  const digest = (b) => createHash("sha256").update(b).digest("hex");
  const root = await (await get("/")).text();
  assert.equal(digest(root), sha256);
  const manifest = JSON.parse(root);
  for (const [path, expected] of [
    ["/v1/genesis.json", sha256],
    [manifest.firstCheckpoint.path, manifest.firstCheckpoint.sha256],
    [manifest.publicPurpose.path, manifest.publicPurpose.sha256],
  ]) {
    const r = await get(path);
    assert.equal(r.status, 200);
    assert.equal(digest(await r.text()), expected);
    assert.equal(await (await get(path, { method: "HEAD" })).text(), "");
    assert.equal(
      (await get(path, { headers: { "if-none-match": r.headers.get("etag") } }))
        .status,
      304,
    );
  }
  assert.equal((await get("/", { method: "POST" })).status, 405);
  assert.equal((await get("/constructor")).status, 404);
});
