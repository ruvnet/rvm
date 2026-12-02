import test from "node:test";
import assert from "node:assert/strict";
import { handleLinuxMcp } from "./embedded-linux.mjs";

const endpoint = "https://rvm-agent-workbench.ruv.workers.dev/mcp";
const send = (message, init = {}) =>
  handleLinuxMcp(
    new Request(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...init.headers,
      },
      body: typeof message === "string" ? message : JSON.stringify(message),
    }),
  );
const call = (method, params, options) =>
  send({ jsonrpc: "2.0", id: 7, method, params }, options);
const result = async (response) => {
  assert.equal(response.status, 200);
  const reply = await response.json();
  assert.equal(reply.id, 7);
  assert.equal(reply.jsonrpc, "2.0");
  assert.ok(reply.result, JSON.stringify(reply.error));
  return reply.result;
};

test("a stateless client discovers the tool, opens the workspace and loads the widget", async () => {
  const init = await result(
    await call("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0" },
    }),
  );
  assert.equal(init.protocolVersion, "2025-11-25");
  assert.deepEqual(init.capabilities.resources, {});
  const ready = await send({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(ready.status, 202);
  assert.equal(await ready.text(), "");
  const { tools } = await result(await call("tools/list"));
  assert.deepEqual(
    tools.map((t) => t.name),
    ["open_linux_workspace", "open_unkernel_swarm"],
  );
  const [tool] = tools;
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.inputSchema.additionalProperties, false);
  const { resources } = await result(await call("resources/list"));
  const uri = tool._meta.ui.resourceUri;
  assert.equal(uri, resources[0].uri);
  const invocation = await result(
    await call("tools/call", { name: tool.name, arguments: {} }),
  );
  assert.equal(invocation.structuredContent.architecture, "arm64");
  assert.match(invocation.content[0].text, /in this conversation/);
  assert.doesNotMatch(invocation.content[0].text, /https?:|choose Boot/i);
  assert.equal(uri, tool._meta["openai/outputTemplate"]);
  assert.equal(
    invocation.structuredContent.workspaceUrl,
    new URL("/#terminal", endpoint).href,
  );
  const {
    contents: [component],
  } = await result(await call("resources/read", { uri }));
  assert.equal(component.mimeType, "text/html;profile=mcp-app");
  assert.ok(component.text.includes("<html"));
  const old = "ui://rvm/linux-workspace-v1.html";
  assert.notEqual(uri, old);
  const cached = await result(await call("resources/read", { uri: old }));
  assert.equal(cached.contents[0].uri, old);
  assert.equal(cached.contents[0].text, component.text);
  assert.deepEqual(component._meta.ui.csp.frameDomains, [
    new URL(endpoint).origin,
  ]);
});

test("swarm launch has a separate resource, a fixed intent and no command input", async () => {
  const { tools } = await result(await call("tools/list"));
  const [terminal, swarm] = tools;
  const uri = swarm._meta.ui.resourceUri;
  assert.notEqual(uri, terminal._meta.ui.resourceUri);
  assert.equal(uri, swarm._meta["openai/outputTemplate"]);
  const { resources } = await result(await call("resources/list"));
  assert.ok(resources.some((resource) => resource.uri === uri));
  assert.deepEqual(swarm.outputSchema.properties.intent.enum, ["swarm"]);
  const launch = await result(await call("tools/call", { name: swarm.name }));
  assert.deepEqual(launch.structuredContent, {
    workspaceUrl: new URL("/?intent=swarm#swarm", endpoint).href,
    distribution: "Debian",
    architecture: "arm64",
    intent: "swarm",
  });
  assert.match(launch.content[0].text, /launch requested/i);
  const {
    contents: [component],
  } = await result(await call("resources/read", { uri }));
  assert.match(component.text, /<h1>Unkernel swarm<\/h1>/);
  assert.ok(
    component.text.includes('"/chatgpt/workspace?intent=swarm#swarm"'),
  );
  const old = "ui://rvm/unkernel-swarm-v1.html";
  assert.notEqual(uri, old);
  const cached = await result(await call("resources/read", { uri: old }));
  assert.equal(cached.contents[0].uri, old);
  assert.equal(cached.contents[0].text, component.text);
  for (const name of [terminal.name, swarm.name]) {
    const reply = await call("tools/call", {
      name,
      arguments: { intent: "swarm" },
    });
    assert.equal((await reply.json()).error.code, -32602);
  }
});

test("modern metadata, discovery and corresponding routing headers agree", async () => {
  const version = "2026-07-28";
  const meta = {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientInfo": {
      name: "test-client",
      version: "1.0",
    },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const headers = {
    "MCP-Protocol-Version": version,
    "Mcp-Method": "server/discover",
  };
  const discovered = await result(
    await call("server/discover", { _meta: meta }, { headers }),
  );
  assert.ok(discovered.supportedVersions.includes(version));
  assert.equal(discovered.resultType, "complete");
  const params = { name: "open_linux_workspace", _meta: meta };
  headers["Mcp-Method"] = "tools/call";
  const missing = await call("tools/call", params, { headers });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error.code, -32020);
  headers["Mcp-Name"] = "=?base64?" + btoa(params.name) + "?=";
  const opened = await result(await call("tools/call", params, { headers }));
  assert.equal(opened.structuredContent.distribution, "Debian");
});

test("the endpoint rejects unsupported inputs and validates browser origins", async () => {
  assert.equal((await send("invalid")).status, 400);
  assert.equal((await send([])).status, 400);
  assert.equal((await send("a".repeat(65537))).status, 413);
  assert.equal(
    (
      await call(
        "tools/list",
        {},
        { headers: { "MCP-Protocol-Version": "other" } },
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await call(
        "tools/list",
        {},
        { headers: { Origin: "https://other.example" } },
      )
    ).status,
    403,
  );
  const preflight = await handleLinuxMcp(
    new Request(endpoint, {
      method: "OPTIONS",
      headers: { Origin: "https://chatgpt.com" },
    }),
  );
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers.get("Access-Control-Allow-Origin"),
    "https://chatgpt.com",
  );
  assert.equal((await handleLinuxMcp(new Request(endpoint))).status, 405);
  const extra = await call("tools/call", {
    name: "open_linux_workspace",
    arguments: { command: "pwd" },
  });
  assert.equal((await extra.json()).error.code, -32602);
  assert.equal(
    (await (await call("resources/read", { uri: "file:///unused" })).json())
      .error.code,
    -32002,
  );
});
