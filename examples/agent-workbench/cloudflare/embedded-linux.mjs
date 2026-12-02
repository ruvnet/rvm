import renderLinuxWidget from "./linux-widget.mjs";

const origin = "https://rvm-agent-workbench.ruv.workers.dev";
const previousUri = "ui://rvm/linux-workspace-v1.html";
const uri = "ui://rvm/linux-workspace-v2.html";
const previousSwarmUri = "ui://rvm/unkernel-swarm-v1.html";
const swarmUri = "ui://rvm/unkernel-swarm-v2.html";
const html = renderLinuxWidget();
const swarmHtml = renderLinuxWidget(true);
const mimeType = "text/html;profile=mcp-app";
const workspaceUrl = origin + "/#terminal";
const workspace = {
  workspaceUrl,
  distribution: "Debian",
  architecture: "arm64",
};
const swarmWorkspace = {
  ...workspace,
  workspaceUrl: origin + "/?intent=swarm#swarm",
  intent: "swarm",
};
const modern = "2026-07-28";
const legacy = ["2025-11-25", "2025-06-18", "2025-03-26"];
const supportedVersions = [modern, ...legacy];
const serverInfo = {
  name: "rvm-embedded-linux",
  title: "RVM Embedded Linux",
  version: "1.3.0",
};
const capabilities = { tools: {}, resources: {} };
const schemes = [{ type: "noauth" }];
const tool = {
  name: "open_linux_workspace",
  title: "Open inline Linux terminal",
  description:
    "Open the interactive Debian ARM64 terminal directly in this conversation when the user asks to open, boot, or use Linux. The embedded terminal runs in the user's browser.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  outputSchema: {
    type: "object",
    additionalProperties: false,
    required: Object.keys(workspace),
    properties: {
      workspaceUrl: {
        type: "string",
        format: "uri",
        description: "Standalone fallback for clients without widget support.",
      },
      distribution: { type: "string" },
      architecture: { type: "string" },
    },
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  securitySchemes: schemes,
  _meta: {
    securitySchemes: schemes,
    ui: { resourceUri: uri, visibility: ["model"] },
    "openai/outputTemplate": uri,
    "openai/toolInvocation/invoking": "Opening inline Linux terminal",
    "openai/toolInvocation/invoked": "Embedded terminal requested",
  },
};
const swarmTool = {
  ...tool,
  name: "open_unkernel_swarm",
  title: "Start an inline Unkernel swarm",
  description:
    "Open the interactive Swarm tab when the user asks to create or manage an Unkernel swarm with WireGuard and MetaHarness. The tab boots a leader and two workers, runs a bounded vector search, and shows its flow, peer identities and verification receipts.",
  outputSchema: {
    ...tool.outputSchema,
    required: Object.keys(swarmWorkspace),
    properties: {
      ...tool.outputSchema.properties,
      intent: { type: "string", enum: ["swarm"] },
    },
  },
  _meta: {
    ...tool._meta,
    ui: { ...tool._meta.ui, resourceUri: swarmUri },
    "openai/outputTemplate": swarmUri,
    "openai/toolInvocation/invoking": "Opening Unkernel swarm",
    "openai/toolInvocation/invoked": "Swarm launch requested",
  },
};
const resource = {
  uri,
  name: "linux-workspace",
  title: "Embedded Linux",
  mimeType,
};
const swarmResource = {
  uri: swarmUri,
  name: "unkernel-swarm",
  title: "Embedded Unkernel swarm",
  mimeType,
};
const metadata = {
  ui: {
    domain: origin,
    prefersBorder: true,
    csp: { connectDomains: [], resourceDomains: [], frameDomains: [origin] },
  },
  "openai/widgetDomain": origin,
  "openai/widgetPrefersBorder": true,
  "openai/widgetDescription":
    "An interactive Debian ARM64 terminal with a keyboard prompt and boot status appears directly in the conversation.",
  "openai/widgetCSP": {
    connect_domains: [],
    resource_domains: [],
    frame_domains: [origin],
    redirect_domains: [origin],
  },
  "openai/ui": { availableDisplayModes: ["inline", "fullscreen"] },
};
const swarmMetadata = {
  ...metadata,
  "openai/widgetDescription":
    "The Swarm tab shows the WireGuard topology, search progress and MetaHarness receipts.",
};
const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const maxBody = 65536;

async function readMessage(request) {
  if (Number(request.headers.get("Content-Length")) > maxBody)
    throw new RangeError();
  if (!request.body) throw new SyntaxError();
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0,
    text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBody) {
        void reader.cancel().catch(() => {});
        throw new RangeError();
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

function matchesName(header, name) {
  if (typeof name !== "string" || header === null) return false;
  if (!(header.startsWith("=?base64?") && header.endsWith("?=")))
    return header === name;
  try {
    const bytes = Uint8Array.from(atob(header.slice(9, -2)), (c) =>
      c.charCodeAt(0),
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes) === name;
  } catch {
    return false;
  }
}

export async function handleLinuxMcp(request) {
  const caller = request.headers.get("Origin");
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Origin",
  });
  const error = (id, code, message, status = 200, data) =>
    Response.json(
      { jsonrpc: "2.0", id, error: { code, message, ...(data && { data }) } },
      { status, headers },
    );
  if (caller !== null) {
    const address = new URL(request.url);
    const local =
      ["127.0.0.1", "[::1]", "localhost"].includes(address.hostname) &&
      caller === address.origin;
    if (!local && ![origin, "https://chatgpt.com"].includes(caller))
      return error(null, -32600, "Origin is not allowed", 403);
    headers.set("Access-Control-Allow-Origin", caller);
  }
  if (request.method === "OPTIONS") {
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.set(
      "Access-Control-Allow-Headers",
      "Accept, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
    );
    headers.set("Access-Control-Max-Age", "600");
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    headers.set("Allow", "POST, OPTIONS");
    return new Response(null, { status: 405, headers });
  }
  if (
    request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    return error(null, -32600, "Expected application/json", 415);
  const accept = request.headers.get("Accept");
  if (
    accept &&
    !/(?:^|,)\s*(application\/json|application\/\*|\*\/\*)\s*(?:;|,|$)/i.test(
      accept,
    )
  )
    return error(null, -32600, "This endpoint returns application/json", 406);

  let message;
  try {
    message = await readMessage(request);
  } catch (e) {
    return e instanceof RangeError
      ? error(null, -32600, "Request exceeds 64 KiB", 413)
      : error(null, -32700, "Invalid JSON", 400);
  }
  if (
    !isObject(message) ||
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string" ||
    (Object.hasOwn(message, "id") &&
      typeof message.id !== "string" &&
      !Number.isSafeInteger(message.id))
  )
    return error(null, -32600, "Invalid JSON-RPC request", 400);
  const { id, method, params = {} } = message;
  if (!isObject(params))
    return error(id ?? null, -32602, "Expected an object for params", 400);
  const version = request.headers.get("MCP-Protocol-Version");
  const declared = params._meta?.["io.modelcontextprotocol/protocolVersion"];
  if (declared !== undefined && declared !== version)
    return error(
      id ?? null,
      -32020,
      "Protocol version header must match request metadata",
      400,
    );
  if (version && !supportedVersions.includes(version))
    return error(id ?? null, -32022, "Unsupported protocol version", 400, {
      supported: supportedVersions,
      requested: version,
    });
  const isModern = version === modern;
  if (
    isModern &&
    (declared !== modern ||
      method !== request.headers.get("Mcp-Method") ||
      (method === "tools/call" &&
        !matchesName(request.headers.get("Mcp-Name"), params.name)) ||
      (method === "resources/read" &&
        !matchesName(request.headers.get("Mcp-Name"), params.uri)))
  )
    return error(
      id ?? null,
      -32020,
      "Missing or mismatched MCP request headers",
      400,
    );
  if (id === undefined) {
    if (!method.startsWith("notifications/"))
      return error(null, -32600, "Request ID required", 400);
    return new Response(null, { status: 202, headers });
  }
  if (isModern) {
    const client = params._meta["io.modelcontextprotocol/clientInfo"];
    const features = params._meta["io.modelcontextprotocol/clientCapabilities"];
    if (
      typeof client?.name !== "string" ||
      typeof client?.version !== "string" ||
      !isObject(features)
    )
      return error(
        id,
        -32602,
        "Expected client identity and capabilities",
        400,
      );
  }
  const success = (result) =>
    Response.json(
      {
        jsonrpc: "2.0",
        id,
        result: isModern ? { resultType: "complete", ...result } : result,
      },
      { headers },
    );
  const unknown = () =>
    error(id, -32601, "Method not found", isModern ? 404 : 200);
  switch (method) {
    case "initialize":
      if (isModern) return unknown();
      if (typeof params.protocolVersion !== "string")
        return error(id, -32602, "protocolVersion is required");
      return success({
        protocolVersion: legacy.includes(params.protocolVersion)
          ? params.protocolVersion
          : legacy[0],
        capabilities,
        serverInfo,
      });
    case "server/discover":
      if (!isModern) return unknown();
      return success({
        supportedVersions,
        capabilities,
        _meta: { "io.modelcontextprotocol/serverInfo": serverInfo },
      });
    case "ping":
      return success({});
    case "tools/list":
      return success({ tools: [tool, swarmTool] });
    case "resources/list":
      return success({ resources: [resource, swarmResource] });
    case "resources/templates/list":
      return success({ resourceTemplates: [] });
    case "resources/read": {
      const swarm = params.uri === swarmUri || params.uri === previousSwarmUri;
      // ChatGPT can retain an older tool descriptor until the plugin is refreshed.
      if (!swarm && params.uri !== uri && params.uri !== previousUri)
        return error(id, -32002, "Resource not found");
      return success({
        contents: [
          {
            uri: params.uri,
            mimeType,
            text: swarm ? swarmHtml : html,
            _meta: swarm ? swarmMetadata : metadata,
          },
        ],
      });
    }
    case "tools/call": {
      const swarm = params.name === swarmTool.name;
      if (!swarm && params.name !== tool.name)
        return error(id, -32602, "Unknown tool");
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!isObject(args) || Object.keys(args).length)
        return error(id, -32602, params.name + " accepts no arguments");
      return success({
        structuredContent: swarm ? swarmWorkspace : workspace,
        content: [
          {
            type: "text",
            text: swarm
              ? "Swarm launch requested in this conversation. The embedded workspace will show boot progress and the search receipt."
              : "Opening the Debian terminal in this conversation. The embedded terminal shows boot progress and the shell prompt.",
          },
        ],
      });
    }
    default:
      return unknown();
  }
}
