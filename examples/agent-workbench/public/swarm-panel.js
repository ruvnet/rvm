// The running kernels own the job, receipts, and network counters.
export function initSwarmPanel({ sessions, guest, ready }) {
  const panel = document.createElement("section");
  panel.id = "swarm-panel";
  panel.className = "card";
  panel.setAttribute("aria-labelledby", "swarm-heading");
  panel.innerHTML = `<div class="card-head"><h2 id="swarm-heading">Unkernel swarm</h2></div>
    <div class="pad swarm-body">
      <p>Start a leader and two worker kernels. The workers search separate vector shards over WireGuard, and MetaHarness records the result.</p>
      <div class="actions"><button type="button" id="swarm-start">Start swarm</button>
        <button type="button" id="swarm-stop" disabled>Stop swarm</button></div>
      <p id="swarm-status" role="status"></p>
      <section id="swarm-roster" hidden><h3 id="swarm-topology"></h3><ul id="swarm-nodes"></ul></section>
      <form id="swarm-form">
        <label>Seed<input type="number" id="swarm-seed" value="42" min="0" max="2147483647" step="1" required></label>
        <label>Vectors per worker<input type="number" id="swarm-rows" value="256" min="16" max="4096" step="1" required></label>
        <button id="swarm-run" type="submit" disabled>Run search</button>
      </form>
      <section id="swarm-result" hidden>
        <h3 id="swarm-verdict"></h3><p id="swarm-summary"></p>
        <ol id="swarm-matches" aria-label="Nearest vectors"></ol>
        <ul id="swarm-traffic" aria-label="WireGuard traffic for this run"></ul>
        <details><summary>Inspect run receipt</summary><pre id="swarm-json"></pre></details>
      </section>
    </div>`;
  document.getElementById("console-extra").prepend(panel);
  const byId = (id) => panel.querySelector("#swarm-" + id);
  const state = document.getElementById("state");
  const startButton = byId("start"),
    stopButton = byId("stop"),
    runButton = byId("run");
  const seed = byId("seed"),
    rows = byId("rows");
  let active;

  function controls() {
    startButton.disabled = !!active || state.textContent !== "Ready";
    stopButton.disabled = !active || active.phase === "stopping";
    const editable = !active || active.phase === "ready";
    seed.disabled = rows.disabled = !editable;
    runButton.disabled = active?.phase !== "ready";
  }
  function status(message) {
    byId("status").textContent = message;
  }
  function resetReceipt() {
    byId("result").hidden = true;
    byId("json").textContent = "";
    byId("matches").replaceChildren();
    byId("traffic").replaceChildren();
  }
  function disconnected(ctx, message) {
    if (active !== ctx) return;
    active = undefined;
    byId("roster").hidden = true;
    byId("nodes").replaceChildren();
    status(message);
    controls();
  }
  function showNodes({ nodes, topology }) {
    const list = byId("nodes");
    byId("topology").textContent = topology;
    list.replaceChildren();
    for (const node of nodes) {
      const row = document.createElement("li");
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = node.role + " · " + node.ip;
      const info = document.createElement("p");
      info.textContent =
        "Boot ID " + node.bootId + " · Public key " + node.publicKey;
      details.append(summary, info);
      row.append(details);
      list.append(row);
    }
    byId("roster").hidden = false;
  }
  function showReceipt(receipt, elapsed) {
    const result = byId("result");
    const verified =
      receipt.verified === true && receipt.harness?.receiptsValid === true;
    result.dataset.verified = String(verified);
    byId("verdict").textContent = verified
      ? "Search verified"
      : "Verification failed";
    byId("summary").textContent = [
      receipt.rows + " vectors",
      (receipt.harness?.receipts?.length ?? 0) + " MetaHarness receipts",
      (elapsed / 1000).toFixed(2) + " s",
    ].join(" · ");
    for (const match of receipt.top || []) {
      const item = document.createElement("li");
      item.textContent = "Vector " + match.id + " · score " + match.score;
      byId("matches").append(item);
    }
    for (const peer of receipt.network || []) {
      const item = document.createElement("li");
      item.textContent =
        peer.role + " · RX " + peer.rxBytes + " B · TX " + peer.txBytes + " B";
      byId("traffic").append(item);
    }
    byId("json").textContent = JSON.stringify(receipt, null, 2);
    result.hidden = false;
    return verified;
  }

  function stopActive(message = "Swarm stopped.") {
    const ctx = active;
    if (!ctx) return Promise.resolve();
    if (ctx.stopping) return ctx.stopping;
    ctx.phase = "stopping";
    controls();
    status("Stopping the swarm…");
    ctx.stopping = Promise.resolve().then(async () => {
      try {
        await ctx.runtime?.stop();
        disconnected(ctx, message);
      } catch (error) {
        if (active === ctx) {
          ctx.phase = "cleanup";
          ctx.stopping = null;
          status(
            "Cleanup failed. Choose Stop swarm to retry. " + error.message,
          );
          controls();
        }
        throw error;
      }
    });
    return ctx.stopping;
  }
  async function startSwarm() {
    if (active || !ready())
      throw Error("A ready workspace with no active swarm is required.");
    const ctx = { vm: guest(), phase: "starting" };
    active = ctx;
    resetReceipt();
    controls();
    status("Starting worker kernels…");
    try {
      const { createSwarmRuntime } = await import("./swarm-runtime.js");
      if (active !== ctx || ctx.phase !== "starting")
        throw Error("Swarm start was interrupted.");
      ctx.runtime = createSwarmRuntime({
        guest,
        sessions,
        onClosed: () => {
          // An explicit stop already owns the final status or failure message.
          if (ctx.phase !== "stopping") disconnected(ctx, "Swarm stopped.");
        },
      });
      const roster = await ctx.runtime.start((message) => {
        if (active === ctx && ctx.phase === "starting") status(message);
      });
      if (active !== ctx || ctx.phase !== "starting")
        throw Error("Swarm start was interrupted.");
      showNodes(roster);
      ctx.phase = "ready";
      status("Swarm ready. Choose Run search.");
      controls();
      return ctx;
    } catch (error) {
      if (active === ctx && ctx.phase === "starting") {
        await stopActive("Could not start swarm. " + error.message).catch(
          () => {},
        );
      } else if (!active && guest() === ctx.vm && !ctx.stopping) {
        status("Could not start swarm. " + error.message);
      }
      throw error;
    }
  }
  async function runSearch(ctx, job) {
    if (active !== ctx || ctx?.phase !== "ready")
      throw Error("The swarm is unavailable.");
    ctx.phase = "running";
    resetReceipt();
    controls();
    status("Searching both shards and verifying receipts…");
    const begin = performance.now();
    try {
      const receipt = await ctx.runtime.run(job);
      if (active !== ctx || ctx.phase !== "running")
        throw Error("Swarm search was interrupted.");
      const verified = showReceipt(receipt, performance.now() - begin);
      if (!verified)
        throw Error("Inspect the receipt for the verification failure.");
      status("Oracle and receipt chain verified.");
      return receipt;
    } catch (error) {
      if (active === ctx && ctx.phase === "running")
        status("Search failed. " + error.message);
      throw error;
    } finally {
      if (active === ctx && ctx.phase === "running") {
        ctx.phase = "ready";
        controls();
      }
    }
  }
  startButton.onclick = () => startSwarm().catch(() => {});
  byId("form").onsubmit = (event) => {
    event.preventDefault();
    if (!event.currentTarget.reportValidity()) return;
    void runSearch(active, {
      seed: seed.valueAsNumber,
      rowsPerShard: rows.valueAsNumber,
      k: 5,
    }).catch(() => {});
  };
  stopButton.onclick = () => stopActive().catch(() => {});
  new MutationObserver(() => {
    if (state.textContent !== "Ready") {
      resetReceipt();
      if (active && active.vm !== guest()) void stopActive().catch(() => {});
      if (!active) status("Boot the workspace to start a swarm.");
    } else if (!active) status("Ready to start a swarm.");
    controls();
  }).observe(state, { childList: true });
  status("Boot the workspace to start a swarm.");
  controls();
  return {
    stop: stopActive,
    async startAndVerify() {
      const ctx = await startSwarm();
      seed.value = "42";
      rows.value = "256";
      return runSearch(ctx, { seed: 42, rowsPerShard: 256, k: 5 });
    },
  };
}
