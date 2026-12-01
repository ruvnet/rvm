// Timings are measured in the host tab, from boot click through guest PTY attachment.
const phases = [
  [
    "Browser checks",
    "Open the workspace in a browser with WebAssembly JSPI and Web Worker support.",
  ],
  ["Resolve disks", "Check the network connection and retry the boot."],
  [
    "Start Unkernel",
    "Close other memory-intensive tabs and retry. The guest requests 1 GiB of memory.",
  ],
  [
    "Mount agent tools",
    "Check that the guest tools image is reachable and retry.",
  ],
  ["Restore RVF", "Check browser storage permissions for this workspace."],
  ["Attach terminal", "Retry the boot to start a fresh guest shell."],
];

function duration(ms) {
  return ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(2) + " s";
}

export function createRuntimeHealth(checkSupport) {
  const details = document.createElement("details");
  details.innerHTML = `<summary class="health-summary"><span>Runtime diagnostics</span><span id="boot-timing">Before boot</span></summary>
    <dl class="health-metrics">
      <div><dt>Cross origin isolation</dt><dd data-health="isolation"></dd></div>
      <div><dt>Web Worker API</dt><dd data-health="worker"></dd></div>
      <div><dt>Worker transport</dt><dd data-health="transport">Awaiting boot</dd></div>
      <div><dt>WebAssembly JSPI</dt><dd data-health="jspi">Checking…</dd></div>
      <div><dt>Disk delivery</dt><dd data-health="delivery">Awaiting boot</dd></div>
    </dl><ol class="boot-stages" aria-label="Boot measurements" hidden></ol><p class="health-advice" role="status" hidden></p>`;
  const mount = document.querySelector("#runtime-health");
  if (mount) mount.append(details);
  else document.querySelector(".runtime").after(details);
  const metric = (name) =>
    details.querySelector('[data-health="' + name + '"]');
  const timing = details.querySelector("#boot-timing");
  const list = details.querySelector(".boot-stages");
  const advice = details.querySelector(".health-advice");
  metric("isolation").textContent = globalThis.crossOriginIsolated
    ? "Active"
    : "Unavailable";
  metric("worker").textContent =
    typeof Worker === "function" ? "Available" : "Unavailable";
  const support = checkSupport()
    .then((result) => {
      metric("jspi").textContent = result.jspi ? "Supported" : "Unavailable";
      return result;
    })
    .catch((error) => {
      metric("jspi").textContent = "Check failed";
      return { ok: false, problems: [error.message] };
    });
  let start = 0,
    last = 0,
    current = -1;
  function finishPhase(now) {
    if (current < 0) return;
    const output = list.children[current].querySelector("time");
    output.textContent = duration(now - last);
    output.dateTime = "PT" + ((now - last) / 1000).toFixed(3) + "S";
    list.children[current].dataset.status = "done";
  }
  return {
    support,
    begin() {
      start = performance.now();
      current = -1;
      list.replaceChildren();
      list.hidden = false;
      advice.hidden = true;
      advice.textContent = "";
      metric("delivery").textContent = "Awaiting disks";
      metric("transport").textContent = "Awaiting boot";
      timing.textContent = "Starting…";
    },
    next() {
      const now = performance.now();
      finishPhase(now);
      current++;
      last = now;
      const row = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = phases[current][0];
      const time = document.createElement("time");
      time.textContent = "Running…";
      row.append(label, time);
      row.dataset.status = "running";
      list.append(row);
      timing.textContent = label.textContent;
    },
    note(text) {
      list.children[current].querySelector("span").textContent =
        phases[current][0] + " · " + text;
    },
    delivery(mode) {
      metric("delivery").textContent = mode;
    },
    transport(mode) {
      metric("transport").textContent = mode === "shared" ? "Shared memory" : "Messages";
    },
    ready() {
      const now = performance.now();
      finishPhase(now);
      timing.textContent = "Shell ready in " + duration(now - start);
    },
    fail(error, hint) {
      const now = performance.now();
      finishPhase(now);
      list.children[current].dataset.status = "failed";
      timing.textContent = "Boot stopped after " + duration(now - start);
      advice.textContent = error.message + " " + (hint || phases[current][1]);
      advice.hidden = false;
      details.open = true;
    },
  };
}
