import { createInterface } from "node:readline";

const resources = new Map([
  ["episode://fixture/demo", "RVM fixture episode 1\n"],
  ["skill://fixture/inspect/SKILL.md", "# Inspect a fixture episode\n"],
]);
const capabilities = { resources: {}, tools: {} };
const cache = { resultType: "complete", ttlMs: 0, cacheScope: "private" };
const tool = {
  name: "read_episode",
  description: "Read the demo episode in the local fixture.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" }, sequence: { type: "integer" } },
    required: ["id", "sequence"],
    additionalProperties: false,
  },
};

function respond(method, params) {
  switch (method) {
    case "server/discover":
      return { ...cache, supportedVersions: ["2026-07-28"], capabilities };
    case "initialize":
      return { protocolVersion: "2025-11-25", capabilities, serverInfo: { name: "rvm-fixture", version: "1" } };
    case "tools/list":
      return { ...cache, tools: [tool] };
    case "resources/list":
      return { ...cache, resources: Array.from(resources.keys(), uri => ({ uri, name: uri.split("/").at(-1) })) };
    case "resources/read":
      if (resources.has(params.uri))
        return { ...cache, contents: [{ uri: params.uri, text: resources.get(params.uri) }] };
      break;
    case "tools/call": {
      const { id, sequence, ...extra } = params.arguments ?? {};
      if (params.name === tool.name && id === "demo" && Number.isSafeInteger(sequence) && sequence >= 0 && sequence < 100 && !Object.keys(extra).length)
        return { resultType: "complete", content: [{ type: "text", text: "episode:demo:" + sequence }] };
      return { resultType: "complete", isError: true, content: [{ type: "text", text: "DENIED_FIXTURE_SCOPE" }] };
    }
    default:
      throw { code: -32601, message: "Method unavailable" };
  }
  throw { code: -32002, message: "Resource unavailable" };
}

// Fixed stdio data only. No network, credentials, subprocesses or filesystem access.
for await (const line of createInterface({ input: process.stdin })) {
  let id = null;
  try {
    const req = JSON.parse(line);
    if (!Object.hasOwn(req, "id")) continue;
    id = req.id;
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: respond(req.method, req.params ?? {}) }));
  } catch (e) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: e.code ?? -32700, message: e.message } }));
  }
}
