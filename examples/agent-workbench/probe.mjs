// Exercise Ruflo's actual stdio transport independently of provider credentials.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";

const child = spawn("ruflo", ["mcp", "start"], {
  stdio: ["pipe", "pipe", "inherit"],
});
const lines = createInterface({ input: child.stdout });
const pending = new Map();
let seq = 0;
const send = (message) =>
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
function request(method, params) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
}
lines.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const waiter = pending.get(msg.id);
  if (!waiter) return;
  pending.delete(msg.id);
  if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)));
  else waiter.resolve(msg.result);
});
const ended = once(child, "exit").then(([code]) => {
  throw Error("Ruflo exited: " + code);
});
async function verify() {
  const init = await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "rvm-workbench", version: "1" },
  });
  send({ method: "notifications/initialized" });
  const { tools } = await request("tools/list", {});
  const tool = tools.find((t) => /(^|[_-])agent[_-]list$/.test(t.name));
  if (!tool) throw Error("Ruflo did not advertise agent_list");
  const result = await request("tools/call", {
    name: tool.name,
    arguments: {},
  });
  if (result.isError || !Array.isArray(result.content))
    throw Error(JSON.stringify(result));
  console.log(
    JSON.stringify({ server: init.serverInfo, tool: tool.name, result }),
  );
}
const timer = setTimeout(() => child.kill("SIGKILL"), 180000);
try {
  await Promise.race([verify(), ended]);
} finally {
  clearTimeout(timer);
  lines.close();
  child.stdin.end();
  child.kill();
}
