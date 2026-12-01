// A session owns exactly one guest MCP process. Only the handshake is reused.
export async function openRuflo(vm, env) {
  const proc = await vm.spawn("/opt/rvm/bin/ruflo", ["mcp", "start"], {
    env,
    pty: false,
  });
  const stdin = proc.stdin.getWriter();
  const pending = new Map();
  let seq = 0,
    ended,
    buffer = "";
  function fail(error) {
    ended ||= error;
    for (const request of pending.values()) request.reject(ended);
    pending.clear();
  }
  function receive(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) waiter.reject(Error(msg.error.message || "MCP error"));
    else waiter.resolve(msg.result);
  }
  proc.stdout
    .pipeThrough(new TextDecoderStream())
    .pipeTo(
      new WritableStream({
        write(chunk) {
          buffer += chunk;
          let split;
          while ((split = buffer.indexOf("\n")) >= 0) {
            receive(buffer.slice(0, split));
            buffer = buffer.slice(split + 1);
          }
          if (buffer.length > 8 * 1024 * 1024)
            throw Error("MCP response exceeds limit");
        },
      }),
    )
    .catch(fail);
  proc.stderr.pipeTo(new WritableStream({ write() {} })).catch(fail);
  proc.ended.then(() => fail(Error("Ruflo process ended")), fail);
  const send = (message) =>
    stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  function request(method, params) {
    if (ended) throw ended;
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error(method + " timed out"));
      }, 120000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      send({ id, method, params }).catch(fail);
    });
  }
  const close = () => {
    fail(Error("Ruflo session closed"));
    return proc.close().catch(() => {});
  };
  try {
    const init = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "rvm-workbench", version: "1" },
    });
    await send({ method: "notifications/initialized" });
    const { tools } = await request("tools/list", {});
    const tool = tools.find((t) => t.name === "agent_list");
    if (!tool) throw Error("Ruflo did not advertise agent_list");
    return {
      close,
      get ended() {
        return !!ended;
      },
      async list() {
        const result = await request("tools/call", {
          name: tool.name,
          arguments: {},
        });
        if (result.isError || !Array.isArray(result.content))
          throw Error("Ruflo agent_list failed");
        return {
          server: init.serverInfo,
          tool: tool.name,
          result,
          requestId: seq,
        };
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}
