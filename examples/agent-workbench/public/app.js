import { initToolLauncher } from "./terminal-tools.js";
import { initWireguard } from "./wireguard.js";
import { initAgentTerminalPages } from "./agent-terminal-pages.js";
import { initMemoryActivityPages } from "./memory-activity-pages.js";
import { initNetworkPage } from "./network-page.js";
import { createRuntimeHealth } from "./runtime-health.js";
import { initEditor } from "./editor.js";
import { recordCall, setTerminal } from "./dashboard.js";
import { openRuflo } from "./ruflo.js";
import {
  readCheckpoint,
  saveCheckpoint,
  forgetCheckpoint,
} from "./checkpoint.js";
import { createKernel, checkSupport } from "/kernel/web.mjs";
import { createTerminalSessions } from "./terminal-sessions.js";
import { disksForBoot } from "./edge.js";
import loadRvf from "/rvf/rvf_wasm.mjs";

const el = (id) => document.getElementById(id);
const health = createRuntimeHealth(checkSupport);
let booting = false;
let ruflo;
let fixture, mounting;
let syncFixture = () => {};
let vm,
  locked = false,
  epoch = 0;
const env = {
  PATH: "/opt/rvm/bin:/usr/local/bin:/usr/bin:/bin",
  TERM: "xterm-256color",
};
const ready = () => !!vm && !booting && !locked;
const sessions = createTerminalSessions({
  guest: () => vm,
  env,
  ready,
  changed: (label) => setTerminal(label || "Disconnected"),
  notice: (message) => {
    el("notice").textContent = message;
  },
});
function controls() {
  el("boot").disabled = !!vm || locked;
  el("stop").disabled = !vm || booting;
  el("forget").disabled = locked;
  el("proxy").disabled = !!vm || locked;
  for (const id of ["launch", "probe", "file", "save", "checkpoint", "agent"])
    el(id).disabled = !ready();
  sessions.sync();
  syncFixture();
}
async function action(fn) {
  if (locked) return;
  const generation = epoch;
  locked = true;
  controls();
  el("notice").textContent = "";
  try {
    await fn();
  } catch (e) {
    if (generation === epoch) el("notice").textContent = e.message;
  } finally {
    if (generation === epoch) {
      locked = false;
      controls();
    }
  }
}
async function run(file, args, options = {}) {
  const result = await vm.exec(file, args, { env, ...options });
  if (result.exitCode !== 0)
    throw Error(
      String(
        result.stderr ||
          result.stdout ||
          file +
            " exited with " +
            (result.signal
              ? "signal " + result.signal
              : "status " + result.exitCode),
      ).slice(-1000),
    );
  return result.stdout;
}
async function stop() {
  ++epoch;
  const previous = vm;
  ruflo?.close();
  ruflo = undefined;
  const pendingMount = mounting;
  const mounted = fixture;
  fixture = undefined;
  mounting = undefined;
  vm = undefined;
  locked = true;
  controls();
  try {
    try {
      await sessions.reset();
      await (mounted || await pendingMount)?.close();
    } catch (error) {
      el("notice").textContent = "Fixture cleanup: " + error.message;
    } finally {
      await previous?.stop();
    }
  } finally {
    locked = false;
    el("state").textContent = "Stopped";
    controls();
  }
}
el("boot").onclick = () =>
  action(async () => {
    health.begin();
    health.next();
    booting = true;
    let recovery;
    try {
      const netUrl = el("proxy").value.trim();
      if (
        netUrl &&
        (!URL.canParse(netUrl) || new URL(netUrl).protocol !== "wss:")
      ) {
        recovery =
          "Enter a secure wss:// relay in Networking or clear it to boot offline.";
        throw Error("Invalid networking endpoint.");
      }
      const support = await health.support;
      if (!support.ok) throw Error(support.problems.join(" "));
      if (!globalThis.crossOriginIsolated || typeof Worker !== "function")
        throw Error(
          "Guest shared memory and Web Workers require an isolated browser context.",
        );
      el("state").textContent = "Booting";
      await sessions.reset();
      health.next();
      const images = await disksForBoot();
      health.delivery(images.delivery);
      health.next();
      vm = await createKernel({
        worker: true,
        memoryMiB: 1024,
        distro: images.debian,
        disks: [
          {
            kind: "http",
            url: new URL(images.tools, location.href).href,
            readOnly: true,
            prefetch: false,
          },
        ],
        ...(netUrl && {
          net: { kind: "net", backend: { kind: "wisp", servers: netUrl } },
        }),
      });
      health.next();
      await run(
        "/bin/sh",
        ["-ec", "mkdir -p /opt/rvm && mount -t erofs -o ro /dev/wdb /opt/rvm"],
        { user: "root" },
      );
      health.next();
      try {
        const checkpoint = await readCheckpoint();
        if (checkpoint) {
          await importMemory(checkpoint);
          health.note("Checkpoint restored");
          el("notice").textContent = "RVF checkpoint restored";
        } else health.note("No checkpoint");
      } catch (e) {
        health.note("Checkpoint unavailable");
        el("notice").textContent = "Checkpoint unavailable: " + e.message;
      }
      health.next();
      await sessions.open("/bin/sh", ["-i"]);
      health.ready();
      el("state").textContent = "Ready";
    } catch (e) {
      health.fail(e, recovery);
      await sessions.reset();
      if (vm) await vm.stop();
      vm = undefined;
      el("state").textContent = "Stopped";
      throw e;
    } finally {
      booting = false;
    }
  });
el("stop").onclick = stop;
el("probe").onclick = () =>
  action(async () => {
    el("notice").textContent = "Calling Ruflo agent_list…";
    const started = performance.now();
    const guest = vm;
    let session = ruflo;
    try {
      if (!session || session.ended) session = await openRuflo(guest, env);
      if (guest !== vm) {
        await session.close();
        return;
      }
      ruflo = session;
      const receipt = await session.list();
      if (guest !== vm) return;
      recordCall(performance.now() - started);
      sessions.terminal?.writeln(JSON.stringify(receipt));
      el("probe").dataset.requestId = String(receipt.requestId);
    } catch (error) {
      await session?.close();
      if (ruflo === session) ruflo = undefined;
      throw error;
    }
    el("notice").textContent = "Ruflo tool call verified";
  });
async function launchAgent(agent, args = []) {
  el("notice").textContent = "Connecting " + agent + " to Ruflo…";
  // Use a fresh guest home per boot. Register only once across interactive restarts.
  const lookup = await vm.exec(
    "/opt/rvm/bin/" + agent,
    ["mcp", "get", "ruflo"],
    { env },
  );
  if (lookup.exitCode !== 0)
    await run("/opt/rvm/bin/" + agent, [
      "mcp",
      "add",
      "ruflo",
      "--",
      "/opt/rvm/bin/ruflo",
      "mcp",
      "start",
    ]);
  await sessions.open("/opt/rvm/bin/" + agent, args, {
    label: agent,
    restoreShell: true,
  });
  el("notice").textContent = agent + " terminal connected";
}
el("launch").onclick = () =>
  action(async () => {
    await launchAgent(el("agent").value);
    if (location.hash === "#agents")
      document.querySelector('nav a[href="#terminal"]').click();
  });
initEditor({
  run,
  launchAgent,
  action,
  guest: () => vm,
  ready,
});
const limit = 16 * 1024 * 1024;
async function inspect(bytes) {
  if (!bytes.length || bytes.length > limit)
    throw Error("Choose an RVF store between 1 byte and 16 MiB.");
  const api = await loadRvf();
  const ptr = api.rvf_alloc(bytes.length);
  if (!ptr) throw Error("RVF allocation failed");
  let handle;
  try {
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
    handle = api.rvf_store_open(ptr, bytes.length);
    if (handle <= 0) throw Error("Invalid RVF vector store");
    return api.rvf_store_count(handle);
  } finally {
    if (handle > 0) api.rvf_store_close(handle);
    api.rvf_free(ptr, bytes.length);
  }
}
el("file").onchange = () =>
  action(async () => {
    const file = el("file").files[0];
    el("file").value = "";
    if (!file) return;
    if (file.size > limit) throw Error("The RVF limit is 16 MiB.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const count = await importMemory(bytes);
    el("notice").textContent =
      count + (count === 1 ? " vector" : " vectors") + " in ~/memory.rvf";
  });
async function importMemory(bytes) {
  const count = await inspect(bytes);
  await run(
    "/bin/sh",
    ["-ec", "umask 077; cat > memory.rvf.tmp && mv memory.rvf.tmp memory.rvf"],
    { input: bytes },
  );
  return count;
}
async function guestMemory() {
  const bytes = await run("/bin/cat", ["memory.rvf"], {
    encoding: "buffer",
    maxBuffer: limit,
  });
  await inspect(bytes);
  return bytes;
}
el("checkpoint").onclick = () =>
  action(async () => {
    await saveCheckpoint(await guestMemory());
    el("notice").textContent = "RVF checkpoint saved on this device";
  });
el("forget").onclick = () =>
  action(async () => {
    await forgetCheckpoint();
    el("notice").textContent = "Saved checkpoint removed";
  });
el("save").onclick = () =>
  action(async () => {
    const bytes = await guestMemory();
    const url = URL.createObjectURL(new Blob([bytes]));
    const a = document.createElement("a");
    a.href = url;
    a.download = "memory.rvf";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  });
const pageServices = { run, ready };
initAgentTerminalPages({
  ...pageServices,
  getTerminal: () => sessions.terminal,
});
initMemoryActivityPages({ ...pageServices, inspect });
initNetworkPage(pageServices);
initToolLauncher({ open: sessions.open, guestReady: ready, run });
if (new URLSearchParams(location.search).get("mcpfs") === "fixture") {
  const panel = document.createElement("section");
  panel.setAttribute("aria-label", "MCPFS local fixture");
  panel.innerHTML = '<button id="fixture-mount">Mount local MCPFS fixture</button> <button id="fixture-verify">Verify 100 calls</button> <button id="fixture-close">Unmount</button> <output id="fixture-status" role="status"></output>';
  el("terminal-tools").after(panel);
  const status = el("fixture-status");
  syncFixture = () => {
    el("fixture-mount").disabled = !ready() || !!fixture;
    el("fixture-verify").disabled = el("fixture-close").disabled = !ready() || !fixture;
    if (!vm) status.textContent = "";
  };
  syncFixture();
  el("fixture-mount").onclick = () => action(async () => {
    const owner = vm;
    status.textContent = "Mounting the local fixture…";
    const request = import("./mcpfs-fixture.js").then(({ mountFixture }) => mountFixture(owner));
    mounting = request;
    try {
      const result = await request;
      if (vm === owner) {
        fixture = result;
        status.textContent = "Mounted at /mnt/cognitum";
      }
    } catch (error) {
      if (vm === owner) status.textContent = error.message;
    } finally {
      if (mounting === request) mounting = undefined;
    }
  });
  el("fixture-verify").onclick = () => action(async () => {
    const current = fixture;
    status.textContent = "Checking the resource, skill and tool calls…";
    try {
      const result = await current.verify();
      if (fixture === current) status.textContent = JSON.stringify({ ...result,
        startupMs: current.startupMs, deltaAvailableKiB: current.deltaAvailableKiB,
        bytes: current.bytes, sha256: current.sha256, wasmSha256: current.wasmSha256 });
    } catch (error) {
      if (fixture === current) status.textContent = error.message;
    }
  });
  el("fixture-close").onclick = () => action(async () => {
    const current = fixture;
    try {
      await current.close();
      if (fixture === current) {
        fixture = undefined;
        status.textContent = "Unmounted. Fixture session ended.";
      }
    } catch (error) {
      if (fixture === current) status.textContent = error.message;
    }
  });
}
initWireguard({ sessions, guest: () => vm, ready, run });
controls();
