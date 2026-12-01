// Headless guest terminal driven over postMessage (contract rvm.guest.v1).
// It talks to its direct parent only, at that parent's exact origin, offline.
import {
  checkSupport,
  createGuest,
  mountTools,
  registerMcp,
  runIn,
  env,
} from "./guest-boot.js";
import { disksForBoot } from "./edge.js";
import {
  parentOriginOf,
  acceptsEvent,
  parseCommand,
  createRateLimiter,
} from "./bridge-protocol.js";

// Codex and Copilot unpack roughly 700 MB into the guest tmpfs (half of RAM).
const GUEST_MIB = 2048;
const parentOrigin = parentOriginOf(window);
const allowInput = createRateLimiter();
let vm,
  pty,
  state = "idle",
  agent = "shell",
  busy = false,
  respawns = [],
  epoch = 0,
  size = { cols: 80, rows: 24 };

function send(message, transfer) {
  if (!parentOrigin) return;
  window.parent.postMessage({ v: 1, ...message }, parentOrigin, transfer);
}
function setState(next, extra = {}) {
  state = next;
  send({ type: "state", state, ...extra });
}

const supportPromise = checkSupport().catch((e) => ({
  ok: false,
  problems: [e.message],
}));
async function hello() {
  const support = await supportPromise;
  const isolated = !!globalThis.crossOriginIsolated;
  const supported = !!support.ok && isolated && typeof Worker === "function";
  const reason = supported
    ? undefined
    : !isolated
      ? "Cross-origin isolation is unavailable. Frame this page from an isolated parent with allow=cross-origin-isolated."
      : String((support.problems || ["Unsupported browser"]).join(" ")).slice(
          0,
          500,
        );
  send({ type: "hello", isolated, supported, ...(reason && { reason }) });
}

// Coalesce small PTY chunks into one transferred ArrayBuffer.
let chunks = [],
  queued = 0,
  timer = 0;
function flush() {
  timer = 0;
  if (!queued) return;
  const out = new Uint8Array(queued);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  chunks = [];
  queued = 0;
  send({ type: "output", data: out.buffer }, [out.buffer]);
}
function emit(bytes) {
  chunks.push(bytes);
  queued += bytes.length;
  if (queued >= 65536) flush();
  else timer ||= setTimeout(flush, 8);
}

async function connect(file, args) {
  const session = await vm.spawn(file, args, { env, ...size });
  const prev = pty;
  pty = session;
  prev?.close();
  session.output
    .pipeTo(
      new WritableStream({
        write(bytes) {
          if (pty === session) emit(bytes);
        },
      }),
    )
    .catch(() => {});
  session.ended
    .then(async (result) => {
      if (pty !== session) return;
      pty = undefined;
      flush();
      const guest = vm;
      if (!guest) return;
      const status =
        result.type === "exit" ? "status " + result.code : result.type;
      send({
        type: "exit",
        agent: file === "/bin/sh" ? "shell" : file.split("/").pop(),
        status,
      });
      // A shell that dies at once, repeatedly, is not respawned forever.
      const now = performance.now();
      respawns = respawns.filter((t) => now - t < 10000).concat(now);
      try {
        if (respawns.length > 5) throw Error("The guest shell keeps exiting.");
        await connect("/bin/sh", ["-i"]);
        if (guest === vm) {
          agent = "shell";
          setState("ready", { agent });
        }
      } catch (e) {
        if (guest === vm)
          setState("error", { detail: String(e.message).slice(0, 300) });
      }
    })
    .catch(() => {});
}

async function boot(cmd) {
  size = { cols: cmd.cols, rows: cmd.rows };
  const generation = ++epoch;
  respawns = [];
  setState("booting");
  try {
    const support = await supportPromise;
    if (!support.ok) throw Error(support.problems.join(" "));
    if (!globalThis.crossOriginIsolated || typeof Worker !== "function")
      throw Error("Guest shared memory and Web Workers require isolation.");
    const images = await disksForBoot();
    // Offline always: no network backend is ever configured on this page.
    const guest = await createGuest({
      images,
      netUrl: "",
      memoryMiB: GUEST_MIB,
    });
    if (generation !== epoch) return void (await guest.stop());
    vm = guest;
    await mountTools(vm);
    await connect("/bin/sh", ["-i"]);
    if (generation !== epoch) return;
    agent = "shell";
    setState("ready", { agent });
  } catch (e) {
    const failed = vm;
    vm = pty = undefined;
    try {
      await failed?.stop();
    } catch {}
    if (generation === epoch)
      setState("error", { detail: String(e.message).slice(0, 300) });
  }
}

async function launch(next) {
  const generation = epoch;
  setState("launching", { agent: next });
  try {
    if (next === "shell") await connect("/bin/sh", ["-i"]);
    else {
      if (next !== "ruflo") await registerMcp(vm, next);
      await connect("/opt/rvm/bin/" + next, []);
    }
    if (generation !== epoch) return;
    agent = next;
    setState("ready", { agent });
  } catch (e) {
    if (generation !== epoch) return;
    const detail = String(e.message).slice(0, 300);
    try {
      await connect("/bin/sh", ["-i"]);
      agent = "shell";
      setState("ready", { agent, detail });
    } catch {
      setState("error", { detail });
    }
  }
}

async function stop() {
  ++epoch;
  const previous = vm;
  vm = pty = undefined;
  flush();
  try {
    await previous?.stop();
  } finally {
    setState("stopped");
  }
}

// Serialize lifecycle commands; input and resize stay immediate.
async function lifecycle(fn) {
  if (busy) return;
  busy = true;
  try {
    await fn();
  } finally {
    busy = false;
  }
}

window.addEventListener("message", (event) => {
  if (!acceptsEvent(event, window, parentOrigin)) return;
  const cmd = parseCommand(event.data);
  if (!cmd) return;
  switch (cmd.type) {
    case "ping":
      return void hello();
    case "boot":
      if (["idle", "stopped", "error"].includes(state) && !vm)
        lifecycle(() => boot(cmd));
      return;
    case "launch":
      if (state === "ready" && vm) lifecycle(() => launch(cmd.agent));
      return;
    case "input":
      if (pty && allowInput(cmd.data.length)) pty.write(cmd.data);
      return;
    case "resize":
      size = { cols: cmd.cols, rows: cmd.rows };
      pty?.resize(size.cols, size.rows);
      return;
    case "stop":
      if (vm || state === "booting") stop();
  }
});

if (parentOrigin) hello();
