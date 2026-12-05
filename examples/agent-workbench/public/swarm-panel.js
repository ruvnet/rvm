// The running kernels own the job, receipts, and network counters.
export function initSwarmPanel({
  sessions,
  guest,
  ready,
  getFixture = () => undefined,
}) {
  const panel = document.createElement("section");
  panel.id = "swarm-panel";
  panel.className = "card";
  panel.setAttribute("aria-labelledby", "swarm-heading");
  panel.innerHTML = `<div class="card-head"><h2 id="swarm-heading">Unkernel swarm</h2><a href="#swarm">Open swarm management</a></div>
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
  let model = {
    phase: "idle",
    stage: "idle",
    status: "",
    nodes: [],
    job: null,
    episode: null,
    topology: "",
    elapsedMs: null,
    events: [],
    seed: 42,
    rowsPerShard: 256,
  };
  const subscribers = new Set();
  function snapshot() {
    const workspaceReady = state.textContent === "Ready" && !!guest();
    return {
      ...model,
      workspaceReady,
      mounted: getFixture()?.active === true,
      canStart: workspaceReady && !active,
      canStop: !!active && !active.stopping,
      canRun:
        workspaceReady &&
        !!active?.ready &&
        !active.stopping &&
        model.phase !== "running",
    };
  }
  function publish(changes, entry) {
    const previous = model;
    model = { ...model, ...changes };
    if (entry) {
      model.events = [
        ...model.events.slice(-63),
        {
          timestamp: Date.now(),
          phase: model.phase,
          stage: model.stage,
          ...entry,
        },
      ];
    }
    const view = snapshot();
    startButton.disabled = !view.canStart;
    stopButton.disabled = !view.canStop;
    runButton.disabled = !view.canRun;
    seed.disabled = rows.disabled = !!active && !view.canRun;
    if (previous.seed !== model.seed) seed.value = String(model.seed);
    if (previous.rowsPerShard !== model.rowsPerShard)
      rows.value = String(model.rowsPerShard);
    if (previous.status !== model.status)
      byId("status").textContent = model.status;
    if (previous.nodes !== model.nodes) {
      if (model.nodes.length) showNodes(model);
      else {
        byId("roster").hidden = true;
        byId("nodes").replaceChildren();
      }
    }
    if (previous.job !== model.job) {
      resetReceipt();
      if (model.job) showReceipt(model.job, model.elapsedMs);
    }
    for (const notify of subscribers) {
      try {
        notify(view);
      } catch (error) {
        reportError(error);
      }
    }
  }
  function transition(phase, stage, message, changes = {}, role) {
    publish(
      { ...changes, phase, stage, status: message },
      { message, ...(role && { role }) },
    );
  }
  function resetReceipt() {
    byId("result").hidden = true;
    byId("json").textContent = "";
    byId("matches").replaceChildren();
    byId("traffic").replaceChildren();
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
  }

  const clearJob = { job: null, episode: null, elapsedMs: null };
  function stopActive(message = "Swarm stopped.", finalPhase = "idle") {
    const ctx = active;
    if (!ctx) return Promise.resolve();
    if (ctx.stopping) return ctx.stopping;
    ctx.ready = false;
    ctx.stopping = Promise.resolve().then(async () => {
      try {
        await ctx.runtime?.stop();
        if (active !== ctx) return;
        active = undefined;
        transition(finalPhase, finalPhase, message, {
          nodes: [],
          topology: "",
          ...clearJob,
        });
      } catch (error) {
        if (active === ctx) {
          ctx.stopping = null;
          transition(
            "error",
            "cleanup",
            "Cleanup failed. Choose Stop swarm to retry. " + error.message,
          );
        }
        throw error;
      }
    });
    transition("stopping", "stopping", "Stopping the swarm…", clearJob);
    return ctx.stopping;
  }
  async function startSwarm() {
    if (active || !ready())
      throw Error("A ready workspace with no active swarm is required.");
    const ctx = { vm: guest(), ready: false };
    active = ctx;
    transition("starting", "boot", "Starting worker kernels…", {
      ...clearJob,
      nodes: [],
    });
    try {
      const { createSwarmRuntime } = await import("./swarm-runtime.js");
      if (active !== ctx || ctx.stopping)
        throw Error("Swarm start was interrupted.");
      ctx.runtime = createSwarmRuntime({
        guest,
        sessions,
        onPeerClosed: () =>
          stopActive("Swarm stopped after a role terminal closed."),
      });
      const roster = await ctx.runtime.start((message, stage) => {
        if (active === ctx && !ctx.stopping)
          transition("starting", stage, message);
      });
      if (active !== ctx || ctx.stopping)
        throw Error("Swarm start was interrupted.");
      ctx.ready = true;
      transition("ready", "ready", "Swarm ready. Choose Run search.", roster);
      return roster;
    } catch (error) {
      if (active === ctx && !ctx.stopping)
        await stopActive(
          "Could not start swarm. " + error.message,
          "error",
        ).catch(() => {});
      throw error;
    }
  }
  function parameters({ seed, rowsPerShard }) {
    return (
      Number.isSafeInteger(seed) &&
      seed >= 0 &&
      seed <= 2147483647 &&
      Number.isSafeInteger(rowsPerShard) &&
      rowsPerShard >= 16 &&
      rowsPerShard <= 4096
    );
  }
  function setParameters({
    seed = model.seed,
    rowsPerShard = model.rowsPerShard,
  }) {
    if (!parameters({ seed, rowsPerShard })) return false;
    if (seed !== model.seed || rowsPerShard !== model.rowsPerShard)
      publish({ seed, rowsPerShard });
    return true;
  }
  async function runSearch({
    failRole,
    seed = model.seed,
    rowsPerShard = model.rowsPerShard,
  } = {}) {
    const spec = { seed, rowsPerShard, k: 5, failRole };
    if (!parameters(spec)) throw Error("Invalid swarm search parameters.");
    return runJob(spec);
  }
  async function runEpisode() {
    const mount = getFixture();
    if (!mount?.active)
      throw Error("Mount the local fixture on the leader first.");
    return runJob(
      {
        kind: "mounted-episode",
        mountId: mount.mountId,
        generation: mount.generation,
      },
      mount,
    );
  }
  async function runJob(spec, mount) {
    const ctx = active;
    if (!snapshot().canRun) throw Error("The swarm is unavailable.");
    const begin = performance.now();
    transition(
      "running",
      "baseline",
      "Reading WireGuard counters before dispatch.",
      {
        ...(!mount && { seed: spec.seed, rowsPerShard: spec.rowsPerShard }),
        ...clearJob,
      },
    );
    try {
      const receipt = await ctx.runtime.run(spec, (message, stage, role) => {
        if (active === ctx && !ctx.stopping)
          transition("running", stage, message, {}, role);
      });
      if (active !== ctx || ctx.stopping)
        throw Error("Swarm job was interrupted.");
      if (mount && (!mount.active || getFixture() !== mount))
        throw Error("Leader mount expired during the job.");
      if (receipt.verified !== true || receipt.harness?.receiptsValid !== true)
        throw Error("MetaHarness could not verify the job.");
      const message = mount
        ? "Both workers verified the mounted episode and skill. Private episode access was denied."
        : "Oracle and receipt chain verified.";
      transition("verified", "verified", message, {
        ...(mount ? { episode: receipt } : { job: receipt }),
        elapsedMs: performance.now() - begin,
      });
      return receipt;
    } catch (error) {
      if (active === ctx && !ctx.stopping)
        transition(
          "error",
          "error",
          (mount ? "Mounted episode failed. " : "Search failed. ") +
            (spec.failRole ? spec.failRole + " shard unavailable. " : "") +
            error.message,
          clearJob,
        );
      throw error;
    }
  }
  seed.onchange = () => setParameters({ seed: seed.valueAsNumber });
  rows.onchange = () => setParameters({ rowsPerShard: rows.valueAsNumber });
  startButton.onclick = () => startSwarm().catch(() => {});
  byId("form").onsubmit = (event) => {
    event.preventDefault();
    if (!event.currentTarget.reportValidity()) return;
    void runSearch({
      seed: seed.valueAsNumber,
      rowsPerShard: rows.valueAsNumber,
    }).catch(() => {});
  };
  stopButton.onclick = () => {
    if (
      model.phase !== "running" ||
      window.confirm("Stop the active job and its swarm?")
    )
      void stopActive().catch(() => {});
  };
  function refreshWorkspace() {
    if (active && active.vm !== guest()) {
      void stopActive().catch(() => {});
    } else if (!active) {
      const status =
        state.textContent === "Ready"
          ? "Ready to start a swarm."
          : "Boot the workspace to start a swarm.";
      publish({ phase: "idle", stage: "idle", status, ...clearJob });
    } else if (
      model.episode &&
      model.episode.generation !== getFixture()?.generation
    ) {
      transition(
        "ready",
        "ready",
        "Leader mount closed. Swarm ready.",
        clearJob,
      );
    } else {
      publish({});
    }
  }
  new MutationObserver(refreshWorkspace).observe(state, { childList: true });
  refreshWorkspace();
  return {
    stop: stopActive,
    start: startSwarm,
    run: runSearch,
    runEpisode,
    refresh: refreshWorkspace,
    setParameters,
    subscribe(listener) {
      subscribers.add(listener);
      listener(snapshot());
      return () => subscribers.delete(listener);
    },
    async startAndVerify() {
      await startSwarm();
      return runSearch({ seed: 42, rowsPerShard: 256 });
    },
  };
}
