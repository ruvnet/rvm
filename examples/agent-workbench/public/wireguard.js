import { ensureWireguard } from "./guest-assets.js";
import { initSwarmPanel } from "./swarm-panel.js";

const peers = [
  { namespace: "rvm-peer-a", name: "Peer A" },
  { namespace: "rvm-peer-b", name: "Peer B" },
];

export function initWireguard({ sessions, guest, ready, getFixture }) {
  const panel = document.createElement("section");
  panel.className = "card";
  panel.innerHTML = `<div class="card-head"><h2>WireGuard peers</h2></div>
    <div class="pad"><p>Open two private network namespaces in this Debian guest. The peers share the guest filesystem.</p>
    <div class="actions"><button id="wg-create">Open WireGuard peers</button><button id="wg-verify" disabled>Verify tunnel</button><button id="wg-close" disabled>Close peers</button></div>
    <p role="status" id="wg-status"></p><div id="wg-receipt"></div></div>`;
  document.getElementById("console-extra").append(panel);
  const get = (id) => document.getElementById(id),
    state = get("state");
  let pair = null,
    script;
  const current = (ctx) => pair === ctx && ctx.vm === guest();
  function controls() {
    get("wg-create").disabled = !!pair || state.textContent !== "Ready";
    get("wg-verify").disabled = !pair || pair.busy || pair.needsCleanup;
    get("wg-close").disabled = !pair || pair.busy;
  }
  function report(message) {
    get("wg-status").textContent = message;
  }
  new MutationObserver(() => {
    if (pair && pair.vm !== guest()) {
      pair = null;
      get("wg-receipt").replaceChildren();
    }
    if (!pair)
      report(
        state.textContent === "Ready"
          ? "Ready to open two peer terminals."
          : "Boot the workspace to open peers.",
      );
    controls();
  }).observe(state, { childList: true });
  async function run(ctx, file, args, options = {}) {
    const r = await ctx.vm.exec(file, args, {
      user: "root",
      maxBuffer: 65536,
      ...options,
      env: {
        PATH: "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        HOME: "/root",
      },
    });
    if (r.exitCode !== 0)
      throw Error(
        String(
          r.stderr || r.stdout || "Guest process exited " + r.exitCode,
        ).slice(-1000),
      );
    return r.stdout;
  }
  const command = (ctx, verb) =>
    run(ctx, "/bin/sh", [
      "-ec",
      script,
      "workbench-wireguard",
      verb,
      ctx.owner,
    ]);
  function display(output) {
    const list = document.createElement("ul");
    for (const line of output.trim().split("\n")) {
      const [local, remote, key, epoch, rx, tx] = line.split("\t");
      const row = document.createElement("li");
      row.textContent =
        local + " → " + remote + " · RX " + rx + " B · TX " + tx + " B";
      const detail = document.createElement("small");
      detail.textContent =
        "Peer public key " +
        key +
        " · Handshake " +
        new Date(Number(epoch) * 1000).toISOString();
      detail.style.overflowWrap = "anywhere";
      row.append(document.createElement("br"), detail);
      list.append(row);
    }
    get("wg-receipt").replaceChildren(list);
  }
  async function close(ctx) {
    if (!current(ctx) || ctx.closing) return;
    ctx.closing = true;
    ctx.busy = true;
    controls();
    try {
      for (const id of ctx.tabs) await sessions.close(id);
      if (ctx.up) await command(ctx, "down");
      if (current(ctx)) {
        get("wg-receipt").replaceChildren();
        pair = null;
        report("WireGuard peers closed.");
      }
    } catch (e) {
      if (current(ctx)) {
        ctx.needsCleanup = true;
        report("Close peers to retry cleanup. " + e.message);
      }
    } finally {
      ctx.busy = false;
      ctx.closing = false;
      controls();
    }
  }
  get("wg-create").onclick = async () => {
    if (pair || !ready() || sessions.available() < 2) {
      report("Wait for a ready guest and two available terminal slots.");
      return;
    }
    const ctx = {
      vm: guest(),
      tabs: [],
      owner: crypto.randomUUID(),
      busy: true,
      closing: false,
      up: false,
    };
    pair = ctx;
    controls();
    report("Loading peer tools and establishing the tunnel…");
    try {
      if (!script) {
        const r = await fetch(new URL("./wg-peer.sh", import.meta.url));
        if (!r.ok) throw Error("Peer setup script unavailable");
        script = await r.text();
      }
      await ensureWireguard((file, args, opts) => run(ctx, file, args, opts));
      if (!current(ctx)) return;
      ctx.up = true;
      const verified = await command(ctx, "up");
      for (const peer of peers) {
        if (!current(ctx)) return;
        const id = await sessions.open(
          "/usr/sbin/ip",
          [
            "netns",
            "exec",
            peer.namespace,
            "/usr/bin/setpriv",
            "--reuid=1000",
            "--regid=1000",
            "--clear-groups",
            "--no-new-privs",
            "--bounding-set=-all",
            "/bin/sh",
            "-i",
          ],
          {
            label: peer.name,
            spawnOptions: {
              user: "root",
              cwd: "/home/user",
              env: {
                HOME: "/home/user",
                USER: "user",
                LOGNAME: "user",
                TERM: "xterm-256color",
                PATH: "/opt/rvm/bin:/usr/local/bin:/usr/bin:/bin",
              },
            },
            onClose: () => {
              ctx.tabClosed = true;
              if (!ctx.busy && !ctx.closing) void close(ctx);
            },
          },
        );
        ctx.tabs.push(id);
        if (ctx.tabClosed) throw Error("Peer tab closed during setup.");
      }
      if (current(ctx)) {
        display(verified);
        report(
          "Both peer terminals connected. Bidirectional HTTP and WireGuard handshakes verified.",
        );
      }
    } catch (e) {
      if (current(ctx)) {
        await close(ctx);
        if (!ctx.needsCleanup)
          report("Unable to open peer terminals: " + e.message);
      }
    } finally {
      ctx.busy = false;
      if (current(ctx) && ctx.tabClosed && !ctx.needsCleanup) await close(ctx);
      controls();
    }
  };
  get("wg-verify").onclick = async () => {
    const ctx = pair;
    if (!ctx || ctx.busy || ctx.needsCleanup) return;
    ctx.busy = true;
    controls();
    try {
      const result = await command(ctx, "check");
      if (current(ctx)) {
        display(result);
        report("Bidirectional traffic and WireGuard handshakes verified.");
      }
    } catch (e) {
      if (current(ctx)) {
        get("wg-receipt").replaceChildren();
        report("Verification failed: " + e.message);
      }
    } finally {
      ctx.busy = false;
      if (current(ctx) && ctx.tabClosed && !ctx.needsCleanup) await close(ctx);
      controls();
    }
  };
  get("wg-close").onclick = () => {
    if (pair && !pair.busy) void close(pair);
  };
  controls();
  report("Boot the workspace to open peers.");
  return initSwarmPanel({ sessions, guest, ready, getFixture });
}
