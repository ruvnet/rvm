import { createSwarmFlow } from "./swarm-flow.js";

import { initSwarmLab } from "./swarm-lab.js";

const peers = [
  { role: "leader", name: "Leader", task: "Coordinate and verify" },
  { role: "worker-1", name: "Worker 1", task: "Search the first shard" },
  { role: "worker-2", name: "Worker 2", task: "Search the second shard" },
];

const phaseNames = {
  idle: "Offline",
  starting: "Starting swarm",
  ready: "Mesh ready",
  running: "Search in progress",
  verified: "Search verified",
  error: "Action needed",
  stopping: "Stopping swarm",
};

const glyphs = {
  play: '<path d="m8 5 11 7-11 7z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  sliders:
    '<path d="M3 6h5m4 0h9M3 12h11m4 0h3M3 18h3m4 0h11"/><circle cx="10" cy="6" r="2"/><circle cx="16" cy="12" r="2"/><circle cx="8" cy="18" r="2"/>',
  terminal:
    '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3m5 0h4"/>',
  shield:
    '<path d="M12 2 4 5v6c0 5 3 9 8 11 5-2 8-6 8-11V5z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  node: '<rect x="5" y="5" width="14" height="14" rx="3"/><path d="M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3"/><rect x="9" y="9" width="6" height="6" rx="1"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r=".7"/><circle cx="4" cy="12" r=".7"/><circle cx="4" cy="18" r=".7"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',
};

function icon(name) {
  return (
    '<svg class="sw-desk-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">' +
    glyphs[name] +
    "</svg>"
  );
}

function element(tag, text, className) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function fields(list, entries) {
  list.replaceChildren();
  for (const [label, value] of entries) {
    list.append(element("dt", label), element("dd", String(value)));
  }
}

function buttonTabs(names) {
  return names
    .map(
      ([id, label, glyph], index) =>
        `<button type="button" role="tab" id="swarm-desk-tab-${id}" aria-controls="swarm-desk-${id}" aria-selected="${!index}" tabindex="${index ? -1 : 0}" data-view="${id}">${icon(glyph)}${label}</button>`,
    )
    .join("");
}

export function initSwarmPage({ swarm, boot, openTerminal }) {
  const page = element("div", undefined, "swarm-dashboard");
  const tabs = [
    ["peers", "Peers", "node"],
    ["verification", "Verification", "shield"],
    ["events", "Events", "list"],
  ];
  page.innerHTML = `
    <div class="sw-desk-session">
      <div class="sw-desk-session-copy">
        <div class="sw-desk-phase"><i aria-hidden="true"></i><strong id="swarm-desk-phase">Offline</strong></div>
        <p id="swarm-desk-status" role="status"></p>
      </div>
      <div class="sw-desk-session-actions">
        <button type="button" id="swarm-desk-start" class="sw-desk-action">${icon("play")}Start swarm</button>
        <button type="button" id="swarm-desk-stop" hidden>${icon("stop")}Stop swarm</button>
      </div>
    </div>
    <div class="sw-desk-main">
      <div class="sw-desk-flow"></div>
      <section class="sw-desk-controls sw-desk-card" aria-labelledby="swarm-desk-job-title">
        <div class="sw-desk-card-title"><span class="sw-desk-symbol">${icon("sliders")}</span><h2 id="swarm-desk-job-title">Job control</h2></div>
        <form id="swarm-desk-job">
          <div class="sw-desk-job-heading"><h3>Vector search</h3><p>Rank two vector shards and verify the top five matches with MetaHarness.</p></div>
          <details><summary>Configure run</summary><div class="sw-desk-inputs">
            <label for="swarm-desk-seed">Seed<input id="swarm-desk-seed" type="number" min="0" max="2147483647" step="1" inputmode="numeric" value="42" required></label>
            <label for="swarm-desk-rows">Vectors per worker<input id="swarm-desk-rows" type="number" min="16" max="4096" step="1" inputmode="numeric" value="256" required></label>
          </div>
          </details><div class="sw-desk-size"><span>Search size</span><strong id="swarm-desk-total">512 vectors</strong></div>
          <button id="swarm-desk-run" type="submit" class="sw-desk-action" disabled>${icon("play")}Run search</button>
        </form>
        <div class="sw-desk-mounted">
          <h3>Mounted episode</h3>
          <p id="swarm-desk-episode-hint"></p>
          <button type="button" id="swarm-desk-episode" aria-describedby="swarm-desk-episode-hint" disabled>Run mounted episode</button>
          <ul id="swarm-desk-episode-workers" aria-label="Verified tool results" hidden></ul>
          <details class="sw-desk-raw" id="swarm-desk-episode-proof" hidden><summary>Inspect episode receipt</summary><pre id="swarm-desk-episode-json"></pre></details>
        </div>
        <button type="button" class="sw-desk-outcome" id="swarm-desk-outcome" hidden><span>${icon("shield")}Inspect verified run</span>${icon("arrow")}</button>
      </section>
    </div>
    <section class="sw-desk-details sw-desk-card" aria-label="Swarm inspection">
      <div class="sw-desk-tabs" role="tablist" aria-label="Swarm details">${buttonTabs(tabs)}</div>
      <div id="swarm-desk-peers" class="sw-desk-view" role="tabpanel" aria-labelledby="swarm-desk-tab-peers">
        <div class="sw-desk-peer-list" aria-label="Choose a peer"></div>
        <dialog class="sw-desk-inspector" id="swarm-desk-inspector" aria-labelledby="swarm-desk-node-name"><button type="button" id="swarm-desk-close-peer">Close</button>
          <div class="sw-desk-inspector-head"><h3 id="swarm-desk-node-name"></h3><button id="swarm-desk-peer-terminal" type="button">${icon("terminal")}Open terminal</button></div>
          <p id="swarm-desk-node-description"></p><dl id="swarm-desk-node-fields"></dl>
        </dialog>
      </div>
      <div id="swarm-desk-verification" class="sw-desk-view" role="tabpanel" aria-labelledby="swarm-desk-tab-verification" hidden>
        <p class="sw-desk-empty" id="swarm-desk-proof-empty">Run a search to inspect its result and receipt chain.</p>
        <div id="swarm-desk-proof" hidden>
          <div class="sw-desk-proof-head"><div><h3>Search verified</h3><p id="swarm-desk-summary"></p></div><button type="button" id="swarm-desk-download">${icon("download")}Download receipt</button></div>
          <div class="sw-desk-evidence"><section><h4>Top matches</h4><ol id="swarm-desk-matches"></ol></section><section><h4>Receipt chain</h4><ol id="swarm-desk-chain"></ol></section></div>
          <details class="sw-desk-raw"><summary>Inspect run JSON</summary><pre id="swarm-desk-json"></pre></details>
        </div>
      </div>
      <div id="swarm-desk-events" class="sw-desk-view" role="tabpanel" aria-labelledby="swarm-desk-tab-events" hidden><h3>Session events</h3><ol></ol></div>
    </section>`;

  const find = (id) => page.querySelector("#swarm-desk-" + id);
  const form = find("job");
  const seed = find("seed");
  const rows = find("rows");
  const flow = createSwarmFlow(page.querySelector(".sw-desk-flow"));
  const tabButtons = [...page.querySelectorAll("[data-view]")];
  const peerButtons = new Map();
  const integer = new Intl.NumberFormat();
  const clock = new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  let snapshot;
  let role = "leader";
  let renderedJob, lastProof, lastProofAt;
  let lastEvents;
  let booting = false;

  function selectTab(id, focus = false) {
    for (const button of tabButtons) {
      const selected = button.dataset.view === id;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      find(button.dataset.view).hidden = !selected;
      if (selected && focus) button.focus();
    }
  }

  for (const [index, button] of tabButtons.entries()) {
    button.addEventListener("click", () => selectTab(button.dataset.view));
    button.addEventListener("keydown", (event) => {
      const last = tabButtons.length - 1;
      const target = {
        ArrowRight: (index + 1) % (last + 1),
        ArrowLeft: (index + last) % (last + 1),
        Home: 0,
        End: last,
      }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      selectTab(tabButtons[target].dataset.view, true);
    });
  }

  function drawPeer() {
    const node = snapshot.nodes.find((item) => item.role === role);
    const peer = peers.find((item) => item.role === role);
    const transfer = lastProof?.network?.find((item) => item.role === role);
    for (const [key, button] of peerButtons) {
      const observed = snapshot.nodes.find((item) => item.role === key);
      button.setAttribute("aria-pressed", String(key === role));
      button.querySelector("small").textContent = observed?.ip ?? "Planned";
      button.dataset.observed = String(Boolean(observed));
    }
    find("node-name").textContent = peer.name;
    find("node-description").textContent =
      lastProof?.kind === "mounted-episode"
        ? role === "leader"
          ? "Serve the scoped fixture and verify both worker receipts"
          : "Verify the episode, skill and assigned tool output"
        : peer.task;
    find("peer-terminal").disabled = !node || snapshot.phase === "stopping";
    fields(
      find("node-fields"),
      node
        ? [
            ["Role", role],
            ["Tunnel address", node.ip],
            ["Kernel boot ID", node.bootId],
            ["WireGuard public key", node.publicKey],
            ...(transfer
              ? [
                  [
                    "Last verified handshake",
                    new Date(transfer.handshake * 1000).toLocaleString(),
                  ],
                  ["Run completed", new Date(lastProofAt).toLocaleString()],
                  [
                    "Last run RX / TX",
                    integer.format(transfer.rxBytes) +
                      " B / " +
                      integer.format(transfer.txBytes) +
                      " B",
                  ],
                ]
              : []),
          ]
        : [["Kernel identity", "Available after the swarm connects"]],
    );
  }
  function selectPeer(key) {
    if (!peerButtons.has(key)) return;
    role = key;
    flow.select?.(role);
    drawPeer();
    if (!find("inspector").open) find("inspector").showModal();
  }
  find("close-peer").onclick = () => find("inspector").close();
  for (const peer of peers) {
    const button = element("button");
    button.type = "button";
    button.dataset.peerRole = peer.role;
    button.innerHTML = `<span class="sw-desk-peer-icon">${icon("node")}</span><span><strong></strong><small>Planned</small></span>${icon("arrow")}`;
    button.querySelector("strong").textContent = peer.name;
    button.addEventListener("click", () => selectPeer(peer.role));
    peerButtons.set(peer.role, button);
    page.querySelector(".sw-desk-peer-list").append(button);
  }
  page.addEventListener("swarm-node-select", (event) => {
    if (!peerButtons.has(event.detail?.role)) return;
    selectTab("peers");
    selectPeer(event.detail.role);
    find("inspector").focus();
  });
  find("peer-terminal").addEventListener("click", () => {
    const node = snapshot.nodes.find((item) => item.role === role);
    find("inspector").close();
    if (node) openTerminal(node.terminalId);
  });

  function renderReceipt(job, elapsed) {
    const verified = Boolean(job?.verified && job.harness?.receiptsValid);
    find("proof").hidden = !verified;
    find("proof-empty").hidden = verified;
    find("outcome").hidden = !verified;
    find("json").textContent = verified ? JSON.stringify(job, null, 2) : "";
    find("matches").replaceChildren();
    find("chain").replaceChildren();
    if (!verified) return;
    const receipts = job.harness.receipts;
    const stats = [
      integer.format(job.rows) + " vectors",
      receipts.length + " receipts",
    ];
    if (Number.isFinite(elapsed))
      stats.push((elapsed / 1000).toFixed(2) + " s");
    find("summary").textContent = stats.join(" · ");
    for (const [index, match] of job.top.entries()) {
      const row = element("li");
      row.append(
        element("span", String(index + 1), "sw-desk-rank"),
        element("strong", "Vector " + match.id),
        element("code", integer.format(match.score) + " pts"),
      );
      find("matches").append(row);
    }
    for (const receipt of receipts) {
      const row = element("li");
      const detail = element("details");
      const name =
        peers.find((item) => item.role === receipt.agent)?.name ??
        "Coordinator";
      detail.append(
        element("summary", name),
        element("code", receipt.thisHash),
      );
      row.append(detail);
      find("chain").append(row);
    }
  }
  find("outcome").addEventListener("click", () => {
    selectTab("verification", true);
    find("verification").scrollIntoView({ block: "nearest" });
  });
  find("download").addEventListener("click", () => {
    if (!snapshot.job) return;
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(snapshot.job, null, 2)], {
        type: "application/json",
      }),
    );
    const link = element("a");
    link.href = url;
    link.download = "unkernel-swarm-" + snapshot.job.seed + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  });

  function renderEvents(events) {
    const list = find("events").querySelector("ol");
    list.replaceChildren();
    if (!events.length) {
      list.append(
        element(
          "li",
          "Session events appear when the swarm starts.",
          "sw-desk-empty",
        ),
      );
      return;
    }
    for (const event of [...events].reverse()) {
      const item = element("li");
      const time = element("time", clock.format(event.timestamp));
      time.dateTime = new Date(event.timestamp).toISOString();
      item.dataset.phase = event.phase;
      item.append(time, element("span", event.message));
      list.append(item);
    }
  }

  function updateSize() {
    find("total").textContent = rows.validity.valid
      ? integer.format(rows.valueAsNumber * 2) + " vectors"
      : "Enter 16 to 4,096 per worker";
  }
  function parameters() {
    return { seed: seed.valueAsNumber, rowsPerShard: rows.valueAsNumber };
  }
  form.addEventListener("input", () => {
    updateSize();
    if (seed.validity.valid && rows.validity.valid)
      swarm.setParameters(parameters());
  });
  function showError(error) {
    // A stop can finish before an interrupted start or search rejects.
    if (
      snapshot.phase !== "error" &&
      snapshot.phase !== "stopping" &&
      error.name !== "AbortError" &&
      !error.message.includes("interrupted")
    )
      find("status").textContent = error.message;
  }
  function update(state) {
    snapshot = state;
    if (
      !state.nodes.length ||
      (!state.mounted && lastProof?.kind === "mounted-episode")
    )
      lastProof = null;
    const proof = state.job ?? state.episode;
    if (proof && proof !== lastProof) {
      lastProof = proof;
      lastProofAt = Date.now();
    }
    page.dataset.phase = state.phase;
    const preparing = booting && !state.workspaceReady;
    find("phase").textContent = preparing
      ? "Booting workspace"
      : phaseNames[state.phase];
    let status = state.status;
    if (state.phase === "idle" && !state.workspaceReady)
      status = "Start to boot one leader and two workers.";
    if (preparing) status = "Preparing the leader kernel…";
    find("status").textContent = status;
    const start = find("start");
    start.hidden = state.canStop || state.phase === "stopping";
    start.disabled =
      booting ||
      (!state.canStart && state.workspaceReady) ||
      state.phase === "stopping";
    const stop = find("stop");
    stop.hidden = !state.canStop && state.phase !== "stopping";
    stop.disabled = !state.canStop;
    find("run").disabled = !state.canRun;
    find("episode").disabled = !state.canRun || !state.mounted;
    find("episode-hint").textContent = !state.mounted
      ? "Mount the local MCPFS fixture on the leader to enable this job."
      : !state.nodes.length
        ? "Start the swarm to connect its two workers."
        : "Both workers check the episode, skill and their own tool result through the leader’s mount.";
    const outcomes = find("episode-workers");
    outcomes.hidden = !state.episode;
    outcomes.replaceChildren(
      ...(state.episode?.workers ?? []).map((w) =>
        element("li", w.role + " · " + w.output),
      ),
    );
    find("episode-proof").hidden = !state.episode;
    find("episode-json").textContent = state.episode
      ? JSON.stringify(state.episode, null, 2)
      : "";
    seed.disabled = rows.disabled =
      booting || ["starting", "stopping", "running"].includes(state.phase);
    if (document.activeElement !== seed) seed.value = String(state.seed);
    if (document.activeElement !== rows)
      rows.value = String(state.rowsPerShard);
    updateSize();
    flow.update({ ...state, job: proof, selectedRole: role });
    drawPeer();
    if (renderedJob !== state.job) {
      renderedJob = state.job;
      renderReceipt(state.job, state.elapsedMs);
    }
    if (lastEvents !== state.events) {
      lastEvents = state.events;
      renderEvents(state.events);
    }
  }
  find("start").addEventListener("click", async () => {
    if (booting) return;
    booting = true;
    update(snapshot);
    try {
      if (!snapshot.workspaceReady) await boot();
      await swarm.start();
    } catch (error) {
      booting = false;
      update(snapshot);
      showError(error);
    } finally {
      if (booting) {
        booting = false;
        update(snapshot);
      }
    }
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (form.reportValidity()) void swarm.run(parameters()).catch(showError);
  });
  find("episode").addEventListener(
    "click",
    () => void swarm.runEpisode().catch(showError),
  );
  find("stop").addEventListener("click", () => {
    if (
      snapshot.phase !== "running" ||
      window.confirm("Stop the active job and its swarm?")
    )
      void swarm.stop().catch(showError);
  });
  swarm.subscribe(update);
  initSwarmLab(page, swarm, form, parameters);
  return page;
}
