// Runs inside the disposable guest. Deterministic model responses exercise the
// real Claude client, MCP server and file tool, without an external account.
import http from "node:http";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

const mountArgs = process.argv[2] && JSON.parse(process.argv[2]);
const toolName = mountArgs ? "mcp__cognitum__read_episode" : "mcp__ruflo__agent_list";
let episode, agents,
  sawWrite = false;
const server = http.createServer(async (req, res) => {
  try {
    if (!req.url.startsWith("/v1/messages")) {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const part of req) body += part;
    const input = JSON.parse(body);
    const tools = input.tools ?? [];
    const list = tools.find((t) => t.name === toolName);
    let block = { type: "text", text: "Complete" };
    const results = input.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((x) => x.type === "tool_result");
    const last = results.at(-1);
    if (list && !last)
      block = {
        type: "tool_use",
        id: "call_read",
        name: list.name,
        input: mountArgs ? { id: "demo", sequence: 7 } : {},
      };
    if (last?.tool_use_id === "call_read") {
      assert.ok(!last.is_error, JSON.stringify(last));
      const content = Array.isArray(last.content)
        ? last.content.find((x) => x.type === "text")?.text
        : last.content;
      if (mountArgs) {
        episode = content;
      } else {
        let parsed = JSON.parse(content);
        if (Array.isArray(parsed) && parsed[0]?.text)
          parsed = JSON.parse(parsed[0].text);
        agents = parsed;
        assert.ok(Array.isArray(agents.agents));
        block = {
          type: "tool_use",
          id: "call_write",
          name: "Write",
          input: {
            file_path: "/home/user/agents.json",
            content: JSON.stringify(agents),
          },
        };
      }
    }
    if (last?.tool_use_id === "call_write") sawWrite = !last.is_error;
    const message = {
      id: "msg_fixture",
      type: "message",
      role: "assistant",
      model: input.model,
      content: [block],
      stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 20, output_tokens: 10 },
    };
    if (!input.stream) {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(message));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type, payload) =>
      res.write(
        "event: " +
          type +
          "\ndata: " +
          JSON.stringify({ type, ...payload }) +
          "\n\n",
      );
    event("message_start", {
      message: { ...message, content: [], stop_reason: null },
    });
    const tool = block.type === "tool_use";
    event("content_block_start", {
      index: 0,
      content_block: tool
        ? { ...block, input: {} }
        : { type: "text", text: "" },
    });
    event("content_block_delta", {
      index: 0,
      delta: tool
        ? {
            type: "input_json_delta",
            partial_json: JSON.stringify(block.input),
          }
        : { type: "text_delta", text: block.text },
    });
    event("content_block_stop", { index: 0 });
    event("message_delta", {
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: message.usage,
    });
    event("message_stop", {});
    res.end();
  } catch (e) {
    console.error(String(e));
    res.writeHead(400).end(String(e));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const config = JSON.stringify({
  mcpServers: {
    ruflo: { command: "/opt/rvm/bin/ruflo", args: ["mcp", "start"] },
  },
});
const cli = spawn(
  "/opt/rvm/bin/claude",
  [
    "-p",
    mountArgs ? "Read the demo episode using Cognitum." : "List agents with Ruflo and save the exact result to agents.json.",
    "--model",
    "claude-sonnet-4-6",
    "--strict-mcp-config",
    ...(mountArgs || ["--mcp-config", config]),
    "--allowedTools",
    toolName,
    ...(mountArgs ? [] : ["Write"]),
    "--max-turns",
    "5",
  ],
  {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:" + server.address().port,
      ANTHROPIC_API_KEY: "local-fixture",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ENABLE_TOOL_SEARCH: "false",
      MCP_TIMEOUT: "120000",
    },
  },
);
cli.stdout.pipe(process.stdout);
cli.stderr.pipe(process.stderr);
const timeout = setTimeout(() => cli.kill("SIGKILL"), 150000);
try {
  const code = await new Promise((resolve, reject) => {
    cli.once("error", reject);
    cli.once("exit", resolve);
  });
  assert.equal(code, 0);
  if (mountArgs) {
    assert.equal(episode?.trimEnd(), "episode:demo:7");
    console.log("Verified Claude mounted tool");
  } else {
    assert.equal(sawWrite, true);
    assert.deepEqual(
      JSON.parse(await readFile("/home/user/agents.json", "utf8")),
      agents,
    );
    console.log("Verified Claude → Ruflo → agents.json");
  }
} finally {
  clearTimeout(timeout);
  server.closeAllConnections();
  server.close();
}
