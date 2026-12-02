// The diagram consumes the same lifecycle events and verified counters as the
// management page. A moving trace represents one observed request or response.
const kernels = [
  { role: "leader", label: "Leader", task: "Coordinator" },
  { role: "worker-1", label: "Worker 1", task: "First shard" },
  { role: "worker-2", label: "Worker 2", task: "Second shard" },
];

const phaseNames = {
  idle: "Planned",
  starting: "Starting",
  ready: "Ready",
  running: "Running",
  verified: "Verified",
  error: "Needs attention",
  stopping: "Stopping",
};

function chipGlyph(leader) {
  const emblem = leader
    ? '<path d="m37 24 6-3 6 3-6 3zm0 3 6 3 6-3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>'
    : '<path d="m36 25 4-2 4 2-4 2zm7-3 3-1.5 3 1.5-3 1.6zm1 6 3-1.6 3 1.6-3 1.5z" fill="currentColor"/>';
  return `<svg class="swf-chip" aria-hidden="true" viewBox="0 0 86 66">
    <ellipse class="swf-footprint" cx="43" cy="47" rx="40" ry="14"/>
    <path class="swf-socket" d="m8 38 34-17 36 17-35 19z"/>
    <g class="swf-pins" fill="none" stroke-linecap="round" stroke-width="1.5">
      <path d="m17 38-5 2m11 1-5 2m11 1-5 3m11 0-5 3m12 0-5 3m16-5 4 2m2-5 4 2m2-5 4 2m2-5 4 2"/>
    </g>
    <path class="swf-chip-lower" d="m12 31 31-16 31 16v7L43 54 12 38z"/>
    <path class="swf-board" d="m12 31 31-16 31 16-31 16z"/>
    <path class="swf-chip-left" d="m18 24 25 12v8L18 32z"/>
    <path class="swf-chip-right" d="m43 36 25-12v8L43 44z"/>
    <path class="swf-die" d="m18 24 25-13 25 13-25 13z"/>
    <path class="swf-die-inset" d="m24 24 19-9 19 9-19 10z"/>
    ${emblem}
    <path class="swf-detail" d="m21.5 30.3 7.4 3.6m23.5 3.3 3.9-2" fill="none" stroke-linecap="round"/>
  </svg>`;
}

function routeMap(layout, routes) {
  return `<svg class="swf-wiring swf-wiring-${layout}" aria-hidden="true" viewBox="0 0 1000 300" preserveAspectRatio="none">
    ${routes
      .map(
        (route, i) => `<g class="swf-branch" data-flow-link="worker-${i + 1}">
      <path class="swf-route-under" d="${route}"/>
      <path class="swf-route" d="${route}"/>
      <path class="swf-trace" pathLength="100" d="${route}"/>
    </g>`,
      )
      .join("")}
  </svg>`;
}

const wideRoutes = [
  "M 250 145 H 404 Q 425 145 437 130 L 488 76 Q 499 63 520 63 H 754",
  "M 250 145 H 404 Q 425 145 437 160 L 488 203 Q 499 216 520 216 H 754",
];
const smallRoutes = [
  "M 500 134 V 139 Q 500 146 474 153 L 282 187 Q 245 189 245 206 V 221",
  "M 500 134 V 139 Q 500 146 526 153 L 718 187 Q 755 189 755 206 V 221",
];

export function createSwarmFlow(container) {
  const figure = document.createElement("figure");
  figure.className = "swf-map";
  figure.dataset.phase = "idle";
  figure.dataset.replay = "false";
  figure.setAttribute("aria-label", "WireGuard kernel topology");
  const nodeMarkup = kernels
    .map(
      ({ role, label, task }) =>
        `<button type="button" class="swf-node" data-flow-role="${role}" data-online="false"
       aria-label="Inspect ${label.toLowerCase()}" aria-pressed="false">
      ${chipGlyph(role === "leader")}
      <span class="swf-name">${label}</span>
      <span class="swf-address">${task}</span>
    </button>`,
    )
    .join("");
  figure.innerHTML = `<div class="swf-head">
    <h2><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
      <path d="M6 12h4l4-7h4m-8 7 4 7h4"/><rect x="2" y="10" width="4" height="4" rx="1"/>
      <rect x="18" y="3" width="4" height="4" rx="1"/><rect x="18" y="17" width="4" height="4" rx="1"/>
    </svg>Kernel topology</h2>
    <div class="swf-head-actions">
      <button class="swf-replay" type="button" hidden><svg aria-hidden="true" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3.2 8a5.8 5.8 0 1 1 1.2 4.9M3 4.4V8h3.6"/>
      </svg><span>Replay flow</span></button>
      <span class="swf-state"><i aria-hidden="true"></i><span>Planned</span></span>
    </div>
  </div>
  <div class="swf-field">
    ${routeMap("wide", wideRoutes)}${routeMap("small", smallRoutes)}
    ${nodeMarkup}
  </div>
  <figcaption class="swf-foot"><span class="swf-transport">
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.35">
      <path d="M10 2 16 4.5v4.8c0 3.7-2.8 6.4-6 8.5-3.2-2.1-6-4.8-6-8.5V4.5z"/>
      <path d="m7.3 9.7 1.8 1.8 3.7-4"/>
    </svg>WireGuard</span>
    <span class="swf-measure">2 planned tunnels</span>
    <span class="swf-replay-caption" aria-live="polite" hidden></span>
  </figcaption>`;
  container.replaceChildren(figure);

  const state = figure.querySelector(".swf-state span");
  const measure = figure.querySelector(".swf-measure");
  const buttons = [...figure.querySelectorAll(".swf-node")];
  const branches = [...figure.querySelectorAll(".swf-branch")];
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const byteFormat = new Intl.NumberFormat();
  let eventKeys;
  let selected;
  const replayButton = figure.querySelector(".swf-replay");
  const replayLabel = replayButton.querySelector("span");
  const replayCaption = figure.querySelector(".swf-replay-caption");
  let recorded = [];
  let recordingJob = null;
  let timer;

  function cancelTraces() {
    for (const trace of figure.querySelectorAll(".swf-trace"))
      for (const animation of trace.getAnimations()) animation.cancel();
  }
  function paintTrace(branch, outward) {
    const trace = branch.querySelector(".swf-trace");
    if (motion.matches || !trace.getClientRects().length) return;
    for (const animation of trace.getAnimations()) animation.cancel();
    trace.animate(
      [
        { strokeDashoffset: outward ? 10 : -100, opacity: 0 },
        { opacity: 1, offset: 0.13 },
        { opacity: 1, offset: 0.75 },
        { strokeDashoffset: outward ? -100 : 10, opacity: 0 },
      ],
      { duration: 760, easing: "ease-out" },
    );
  }
  function stopReplay() {
    clearTimeout(timer);
    timer = undefined;
    figure.dataset.replay = "false";
    delete figure.dataset.replayStage;
    replayLabel.textContent = "Replay flow";
    replayCaption.textContent = "";
    replayCaption.hidden = true;
    for (const item of figure.querySelectorAll("[data-highlight]"))
      delete item.dataset.highlight;
    cancelTraces();
  }
  function replayStep(index) {
    if (
      index >= recorded.length ||
      !figure.isConnected ||
      figure.closest("[hidden]")
    ) {
      stopReplay();
      return;
    }
    const event = recorded[index];
    const role = event.role || "leader";
    const label = kernels.find((node) => node.role === role)?.label || "Worker";
    const caption =
      event.stage === "dispatch"
        ? "Dispatch to " + label
        : event.stage === "receive"
          ? "Response from " + label
          : "Leader reduces verified shards";
    figure.dataset.replayStage = event.stage;
    for (const button of buttons)
      button.dataset.highlight = String(button.dataset.flowRole === role);
    for (const branch of branches) {
      const highlight = branch.dataset.flowLink === event.role;
      branch.dataset.highlight = String(highlight);
      if (highlight) paintTrace(branch, event.stage === "dispatch");
    }
    replayCaption.textContent =
      "Fixed pace replay · " +
      (index + 1) +
      "/" +
      recorded.length +
      " · " +
      caption;
    timer = setTimeout(() => replayStep(index + 1), 1100);
  }
  replayButton.addEventListener("click", () => {
    if (figure.dataset.replay === "true") {
      stopReplay();
      return;
    }
    if (!recorded.length || figure.dataset.phase !== "verified") return;
    figure.dataset.replay = "true";
    replayLabel.textContent = "Stop replay";
    replayCaption.hidden = false;
    replayStep(0);
  });
  function select(role) {
    selected = role;
    for (const button of buttons) {
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.flowRole === role),
      );
    }
  }
  for (const button of buttons) {
    button.addEventListener("click", () => {
      const role = button.dataset.flowRole;
      select(role);
      container.dispatchEvent(
        new CustomEvent("swarm-node-select", {
          bubbles: true,
          detail: { role },
        }),
      );
    });
  }

  function update(snapshot) {
    const { phase, stage, nodes = [], events = [], job } = snapshot;
    figure.dataset.phase = phase;
    figure.dataset.stage = stage || "";
    state.textContent = phaseNames[phase] || phase;
    if (
      snapshot.selectedRole !== undefined &&
      snapshot.selectedRole !== selected
    )
      select(snapshot.selectedRole);
    const leader = nodes.find((node) => node.role === "leader");
    for (const [i, button] of buttons.entries()) {
      const role = kernels[i].role;
      const node = nodes.find((entry) => entry.role === role);
      button.dataset.online = String(Boolean(node?.bootId && node.ip));
      button.querySelector(".swf-address").textContent =
        node?.ip || kernels[i].task;
    }

    if (phase !== "verified" || recordingJob !== job) {
      if (figure.dataset.replay === "true") stopReplay();
      recordingJob = phase === "verified" ? job : null;
      const baseline = events.findLastIndex(
        (event) => event.stage === "baseline",
      );
      recorded =
        recordingJob && baseline >= 0
          ? events
              .slice(baseline + 1)
              .filter(
                (event) =>
                  event.phase === "running" &&
                  (event.stage === "reduce" ||
                    (event.role &&
                      ["dispatch", "receive"].includes(event.stage))),
              )
          : [];
      replayButton.hidden = recorded.length === 0;
      replayButton.title = "Play recorded milestones in order at a fixed pace.";
    }
    const currentKeys = new Set();
    const arrivals = [];
    for (const event of events) {
      const { timestamp, stage: step, role } = event;
      if (!role || (step !== "dispatch" && step !== "receive")) continue;
      const key = JSON.stringify([timestamp, step, role]);
      currentKeys.add(key);
      if (eventKeys && !eventKeys.has(key)) arrivals.push(event);
    }
    eventKeys = currentKeys;
    for (const branch of branches) {
      const worker = nodes.find(
        (node) => node.role === branch.dataset.flowLink,
      );
      branch.dataset.attested = String(
        Boolean(leader?.bootId && worker?.bootId),
      );
      if (figure.dataset.replay === "true") continue;
      if (phase !== "running" || motion.matches) {
        for (const anim of branch.querySelector(".swf-trace").getAnimations())
          anim.cancel();
        continue;
      }
      const arrival = arrivals
        .filter((event) => event.role === worker?.role)
        .at(-1);
      if (arrival) paintTrace(branch, arrival.stage === "dispatch");
    }
    const peers = nodes.filter((node) => node.role !== "leader" && node.bootId);
    const counters =
      phase === "verified" &&
      job?.network?.find((row) => row.role === "leader");
    if (counters) {
      measure.textContent = `Leader RX ${byteFormat.format(counters.rxBytes)} B · TX ${byteFormat.format(counters.txBytes)} B`;
    } else if (leader?.bootId && peers.length) {
      measure.textContent = `${peers.length} identified ${peers.length === 1 ? "peer" : "peers"}`;
    } else {
      measure.textContent = "2 planned tunnels";
    }
  }

  return { update, select, stopReplay };
}
