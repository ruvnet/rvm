// Headless guest terminal driven over postMessage (contract rvm.guest.v1).
// It talks to its direct parent only, at that parent's exact origin. The guest is
// offline unless boot carries a valid session token and WISP_HOST is configured.
import {
  checkSupport,
  createGuest,
  mountTools,
  registerMcp,
  runIn,
  env,
} from "./guest-boot.js";
import { disksForBoot } from "./edge.js";
import { WISP_HOST, wispUrl } from "./net-config.js";
import {
  parentOriginOf,
  acceptsEvent,
  parseCommand,
  createRateLimiter,
} from "./bridge-protocol.js";

// Codex and Copilot unpack roughly 700 MB into the guest tmpfs (half of RAM).
const GUEST_MIB = 2048;
// A parent may only shorten the boot timeout (testing), never extend it.
const BOOT_MS = Math.min(
  120000,
  Math.max(
    200,
    Number(new URLSearchParams(location.search).get("bootTimeout")) || 120000,
  ),
);
// Optional flow control: once the parent sends ack, pause PTY reads while more
// than this many output bytes are unacknowledged. No ack means no limit.
// A parent may only lower it (testing), never raise it.
const MAX_UNACKED = Math.min(
  4 * 1024 * 1024,
  Math.max(
    65536,
    Number(new URLSearchParams(location.search).get("maxUnacked")) ||
      4 * 1024 * 1024,
  ),
);
const parentOrigin = parentOriginOf(window);
const allowInput = createRateLimiter();
let vm,
  pty,
  state = "idle",
  agent = "shell",
  busy = false,
  inflight = 0,
  ackMode = false,
  bootNet = false, // the current/last boot was given a network
  waiters = [],
  respawns = [],
  epoch = 0,
  size = { cols: 80, rows: 24 };

// "on" only while a guest that was booted with a network exists or is booting.
const netNow = () => ((vm || state === "booting") && bootNet ? "on" : "off");
function send(message, transfer) {
  if (!parentOrigin) return;
  window.parent.postMessage({ v: 1, ...message }, parentOrigin, transfer);
}
function setState(next, extra = {}) {
  state = next;
  send({ type: "state", state, net: netNow(), ...extra });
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
  // net: whether this build can give a guest a network at all (host configured).
  send({
    type: "hello",
    isolated,
    supported,
    net: WISP_HOST ? "on" : "off",
    ...(reason && { reason }),
  });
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
  inflight += out.length;
  send({ type: "output", data: out.buffer }, [out.buffer]);
}
function emit(bytes) {
  chunks.push(bytes);
  queued += bytes.length;
  if (queued >= 65536) flush();
  else timer ||= setTimeout(flush, 8);
}

function release() {
  for (const resolve of waiters.splice(0)) resolve();
}
function onAck(bytes) {
  // Bytes sent before the first ack are forgiven so a late-starting parent
  // cannot deadlock the stream.
  if (!ackMode) inflight = 0;
  ackMode = true;
  inflight = Math.max(0, inflight - bytes);
  if (inflight <= MAX_UNACKED) release();
}

// At most one guest exists or is being created/destroyed at a time. createKernel
// cannot be aborted, so an abandoned boot (stopped or timed out) keeps the gate
// closed until it settles and tears its guest down; a later boot waits (latest
// wins, stop cancels it) instead of stacking another 2 GiB allocation.
let held = 0,
  queuedBoot = null,
  heldSince = 0;
function hold(promise) {
  if (held++ === 0) heldSince = performance.now();
  promise
    .catch(() => {})
    .then(() => {
      if (--held === 0 && queuedBoot) {
        const next = queuedBoot;
        queuedBoot = null;
        requestBoot(next);
      }
    });
}
function requestBoot(cmd) {
  if (held > 0) {
    queuedBoot = cmd;
    const stuck = performance.now() - heldSince > BOOT_MS;
    return busyNotice(
      "boot (queued behind the previous guest" +
        (stuck ? "; reload the frame to retry if this stays queued" : "") +
        ")",
    );
  }
  hold(boot(cmd));
}

async function connect(file, args, guest = vm) {
  const generation = epoch;
  const session = await guest.spawn(file, args, { env, ...size });
  // A spawn that finished after stop, timeout or a newer boot must not take
  // over the new guest's terminal.
  if (guest !== vm || generation !== epoch) {
    session.close();
    throw Error("The guest changed during launch.");
  }
  const prev = pty;
  pty = session;
  prev?.close();
  session.output
    .pipeTo(
      new WritableStream({
        write(bytes) {
          if (pty !== session) return;
          emit(bytes);
          if (ackMode && inflight + queued > MAX_UNACKED)
            return new Promise((resolve) => waiters.push(resolve));
        },
      }),
    )
    .catch(() => {});
  session.ended
    .then(async (result) => {
      if (pty !== session) return;
      pty = undefined;
      flush();
      // Only the guest that owns this session may react to its end.
      if (!guest || guest !== vm) return;
      const status =
        result.type === "exit" ? "status " + result.code : result.type;
      const isShell = file === "/bin/sh";
      send({
        type: "exit",
        agent: isShell ? "shell" : file.split("/").pop(),
        status,
      });
      // Only a shell that dies repeatedly in a short time is a crash loop;
      // an agent exiting normally never counts.
      if (isShell) {
        const now = performance.now();
        respawns = respawns.filter((t) => now - t < 10000).concat(now);
        if (respawns.length > 5)
          return void (await fail("The guest shell keeps exiting.", guest));
      }
      try {
        await connect("/bin/sh", ["-i"], guest);
        if (guest === vm) {
          agent = "shell";
          setState("ready", { agent });
        }
      } catch (e) {
        if (guest === vm) await fail(e.message, guest);
      }
    })
    .catch(() => {});
}

// Tear the guest down and report error; boot is accepted again afterwards.
async function fail(detail, guest = vm) {
  if (guest && guest !== vm) return;
  ++epoch;
  vm = pty = undefined;
  flush();
  release();
  setState("error", { detail: String(detail).slice(0, 300) });
  const stopping = Promise.resolve(guest?.stop());
  hold(stopping);
  try {
    await stopping;
  } catch {}
}

async function boot(cmd) {
  size = { cols: cmd.cols, rows: cmd.rows };
  const generation = ++epoch;
  const alive = () => generation === epoch;
  respawns = [];
  inflight = 0;
  ackMode = false;
  let guest;
  // The parent gave a token, never a URL; the URL is built from WISP_HOST.
  const netUrl = cmd.net ? wispUrl(cmd.net.token) : "";
  bootNet = !!netUrl;
  setState(
    "booting",
    cmd.net && !netUrl ? { detail: "net unavailable on this build; booting offline" } : {},
  );
  const timeout = setTimeout(() => {
    if (!alive()) return;
    ++epoch;
    vm = pty = undefined;
    release();
    setState("error", {
      detail:
        "Boot timed out after " +
        Math.round(BOOT_MS / 1000) +
        " s; reload the frame to retry if boots stay queued",
    });
    guest?.stop().catch(() => {});
  }, BOOT_MS);
  try {
    const support = await supportPromise;
    if (!support.ok) throw Error(support.problems.join(" "));
    if (!globalThis.crossOriginIsolated || typeof Worker !== "function")
      throw Error("Guest shared memory and Web Workers require isolation.");
    const images = await disksForBoot();
    if (!alive()) return;
    // Offline unless boot carried a valid token and WISP_HOST is configured.
    guest = await createGuest({ images, netUrl, memoryMiB: GUEST_MIB });
    if (!alive()) return void (await guest.stop());
    await mountTools(guest);
    if (!alive()) return void (await guest.stop());
    vm = guest;
    await connect("/bin/sh", ["-i"], guest);
    if (!alive()) return;
    agent = "shell";
    setState("ready", { agent });
  } catch (e) {
    if (alive()) {
      ++epoch;
      vm = pty = undefined;
      setState("error", { detail: String(e.message).slice(0, 300) });
    }
    try {
      await guest?.stop();
    } catch {}
  } finally {
    clearTimeout(timeout);
  }
}

async function launch(next) {
  const generation = epoch;
  const guest = vm;
  setState("launching", { agent: next });
  try {
    if (next === "shell") await connect("/bin/sh", ["-i"], guest);
    else {
      if (next !== "ruflo") await registerMcp(guest, next);
      await connect("/opt/rvm/bin/" + next, [], guest);
    }
    if (generation !== epoch) return;
    agent = next;
    setState("ready", { agent });
  } catch (e) {
    if (generation !== epoch) return;
    const detail = String(e.message).slice(0, 300);
    try {
      await connect("/bin/sh", ["-i"], guest);
      agent = "shell";
      setState("ready", { agent, detail });
    } catch {
      await fail(detail, guest);
    }
  }
}

async function stop() {
  ++epoch;
  queuedBoot = null;
  const previous = vm;
  vm = pty = undefined;
  flush();
  release();
  try {
    await previous?.stop();
    setState("stopped");
  } catch (e) {
    setState("error", { detail: String(e.message).slice(0, 300) });
  }
}

// Launches are serialized; boot and stop supersede whatever is in flight.
async function lifecycle(fn) {
  if (busy) return false;
  busy = true;
  try {
    await fn();
  } finally {
    busy = false;
  }
  return true;
}
// A command that cannot run now is answered, never dropped silently.
const busyNotice = (cmd) =>
  send({
    type: "state",
    state,
    net: netNow(),
    ...(state === "ready" && { agent }),
    detail: "ignored " + cmd + " while " + state,
  });

window.addEventListener("message", (event) => {
  if (!acceptsEvent(event, window, parentOrigin)) return;
  const cmd = parseCommand(event.data);
  if (!cmd) return;
  switch (cmd.type) {
    case "ping":
      return void hello();
    case "boot":
      if (["idle", "stopped", "error"].includes(state)) requestBoot(cmd);
      else busyNotice("boot");
      return;
    case "launch":
      if (state === "ready" && vm) {
        lifecycle(() => launch(cmd.agent));
      } else busyNotice("launch");
      return;
    case "input":
      if (pty && allowInput(cmd.data.length)) pty.write(cmd.data);
      return;
    case "resize":
      size = { cols: cmd.cols, rows: cmd.rows };
      pty?.resize(size.cols, size.rows);
      return;
    case "ack":
      return void onAck(cmd.bytes);
    case "stop":
      if (state === "booting" || vm || state === "error" || queuedBoot) stop();
      else busyNotice("stop");
  }
});

if (parentOrigin) hello();
