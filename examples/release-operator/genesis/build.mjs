import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const hash = (value) => createHash("sha256").update(value).digest("hex");
export async function build({ publicKey } = {}) {
  const read = (name) => readFile(new URL(name, import.meta.url), "utf8");
  publicKey ??= JSON.parse(await read("mesh-public-key.json")).publicKey;
  const checkpoint = await read("first-checkpoint.json");
  const purpose = await read("../PURPOSE.md");
  assert.equal(
    hash(checkpoint),
    "af3443b273184b2ce39a990cecf814e09e9d5edd425bf46da0d816ef9849ecd3",
  );
  assert.equal(
    hash(purpose),
    "45d7822c8b37f08ee4bce080347bef2a58321980a28385f51d5616f8217d9cec",
  );
  const record =
    JSON.stringify(
      {
        schema: "ruvnet.rvm.genesis.v1",
        issuedFor: "RVM public release verification",
        firstAuditAt: JSON.parse(checkpoint).receipts[0].verifiedAt,
        auditOperatorCommit: "4de639956aa94dcb5b0a4520cb737c555db793cd",
        stewardshipCommit: "a94fc13dad79cf8c4496476e30d4bb2146d62da0",
        firstCheckpoint: {
          path: "/v1/first-checkpoint.json",
          gitCommit: "5607154bee2f92d29558dea4f97ffdf99bff40ca",
          sha256: hash(checkpoint),
        },
        publicPurpose: { path: "/v1/purpose.md", sha256: hash(purpose) },
        currentLedger:
          "https://github.com/ruvnet/rvm/blob/mission/release-receipts/checkpoint.json",
      },
      null,
      2,
    ) + "\n";
  const route = (body, type) => ({ body, type, etag: '"' + hash(body) + '"' });
  const routes = {
    "/v1/genesis.json": route(record, "application/json"),
    "/v1/first-checkpoint.json": route(checkpoint, "application/json"),
    "/v1/purpose.md": route(purpose, "text/markdown"),
  };
  return {
    sha256: hash(record),
    source:
      "const routes = " +
      JSON.stringify(routes) +
      ";\n" +
      (await read("mesh.mjs")) +
      "\nconst publishMesh = createMeshPublisher(" +
      JSON.stringify(publicKey) +
      ");\n" +
      (await read("handler.mjs")),
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  process.stdout.write((await build()).source);
