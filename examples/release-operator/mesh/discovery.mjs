// The discovery service publishes only enrolled, unexpired descriptors.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ServiceRegistry } from "./registry.mjs";

const resource = "rvm://mesh/services";
const now = () => Math.floor(Date.now() / 1000);
const maxBytes = 262144;
const schema = "rvm.mesh.services.v1";
// Enrollment allows at most 256 members with 32 services each.
const maxEntries = 256 * 32;
const wrapperBytes = Buffer.byteLength(JSON.stringify({ schema, services: [] })) - 2;
function catalog(registry) {
  const entries = registry.listEnvelopes(
    now(),
    maxBytes - wrapperBytes,
  );
  if (entries.length > maxEntries) throw Error("Catalog too large");
  const data = JSON.stringify({ schema, services: entries });
  if (Buffer.byteLength(data) > maxBytes) throw Error("Catalog too large");
  return data;
}

export function createDiscoveryApi(registry) {
  return createServer((req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" });
      res.end();
      return;
    }
    if (req.url !== "/v1/services") {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const data = catalog(registry);
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(data),
      });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch {
      res.writeHead(503);
      res.end();
    }
  });
}

export function discoveryMcp(registry) {
  const server = new McpServer({
    name: "rvm-enrolled-discovery",
    version: "1.0.0",
  });
  server.registerResource(
    "enrolled-services",
    resource,
    {
      mimeType: "application/json",
      description:
        "Verified services of enrolled RVM peers, excluding expired or revoked entries.",
    },
    async () => {
      return {
        contents: [
          {
            uri: resource,
            mimeType: "application/json",
            text: catalog(registry),
          },
        ],
      };
    },
  );
  return server;
}

export async function pullSeed(registry, configuredUrl) {
  // Only the steward's local CLI/config supplies this URL. Remote catalogs,
  // HTTP clients and MCP callers cannot nominate a seed or follow links.
  const url = new URL(configuredUrl);
  if (
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["127.0.0.1", "[::1]"].includes(url.hostname)
      )) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/v1/services"
  )
    throw Error("Expected a configured HTTPS catalog or loopback fixture");
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || !response.body) throw Error("Catalog unavailable");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw Error("Catalog too large");
    chunks.push(chunk);
  }
  const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (
    result?.schema !== schema ||
    !Array.isArray(result.services) ||
    result.services.length > maxEntries
  )
    throw Error("Invalid catalog");
  // One foreign entry must not suppress usable entries from other known peers.
  let accepted = 0,
    rejected = 0;
  for (const entry of result.services) {
    try {
      registry.accept(entry, now());
      accepted++;
    } catch {
      rejected++;
    }
  }
  return { accepted, rejected };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, enroll, db, arg, ...extra] = process.argv.slice(2);
  if (
    !["api", "mcp", "pull", "import"].includes(mode) ||
    !enroll ||
    !db ||
    extra.length
  )
    throw Error(
      "Usage: node discovery.mjs api|mcp|pull|import ENROLLMENT.json REGISTRY.sqlite [PORT|SEED_URL|ENVELOPE.json]",
    );
  const registry = new ServiceRegistry(
    JSON.parse(readFileSync(enroll, "utf8")),
    { database: db },
  );
  if (mode === "mcp") {
    if (arg) throw Error("Unexpected MCP argument");
    await discoveryMcp(registry).connect(new StdioServerTransport());
  } else if (mode === "api") {
    const port = arg === undefined ? 0 : Number(arg);
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
      throw Error("Invalid port");
    const api = createDiscoveryApi(registry);
    api.listen(port, "127.0.0.1", () =>
      console.log(
        JSON.stringify({
          url: "http://127.0.0.1:" + api.address().port + "/v1/services",
        }),
      ),
    );
  } else if (mode === "pull") {
    console.log(JSON.stringify(await pullSeed(registry, arg)));
  } else {
    registry.accept(JSON.parse(readFileSync(arg, "utf8")), now());
  }
}
