import { readCheckpoint } from "./checkpoint.js";
import { recordWorkspaceEvent } from "./dashboard.js";

const byId = (id) => document.getElementById(id);
const limit = 16 * 1024 * 1024;

function storeCard(id, label, location) {
  return `<div class="rvf-store" id="${id}">
    <h3>${label}</h3><code>${location}</code>
    <p data-summary>Awaiting inspection</p>
    <dl hidden><div><dt>Vectors</dt><dd data-vectors></dd></div>
      <div><dt>Bytes</dt><dd data-bytes></dd></div></dl>
    <details hidden><summary>SHA256</summary><code data-digest></code></details>
  </div>`;
}

function initInspector({ run, ready, inspect }) {
  byId("memory-extra").innerHTML =
    `<section class="card"><div class="card-head"><h2>Store inspector</h2>
    <button id="inspect-stores" type="button">Inspect stores</button></div>
    <div class="pad"><div class="rvf-stores">
      ${storeCard("rvf-guest", "Guest store", "~/memory.rvf")}
      ${storeCard("rvf-checkpoint", "Device checkpoint", "IndexedDB")}
    </div><p id="rvf-comparison" role="status">Inspect the guest store and device checkpoint to compare their contents.</p>
    </div></section>`;
  const button = byId("inspect-stores"),
    comparison = byId("rvf-comparison");
  async function readGuest() {
    if (!ready())
      return { message: "Boot the workspace and wait for the terminal." };
    const response = await run(
      "/bin/sh",
      [
        "-ec",
        'if test ! -e memory.rvf && test ! -L memory.rvf; then printf N; exit; fi; test -f memory.rvf && test ! -L memory.rvf || { echo "Expected a regular RVF file." >&2; exit 1; }; printf F; exec head -c 16777217 -- memory.rvf',
      ],
      { encoding: "buffer", maxBuffer: limit + 2 },
    );
    return response[0] === 78
      ? { message: "No guest store" }
      : { bytes: response.subarray(1) };
  }
  async function describe(load) {
    try {
      const source = await load();
      if (!source.bytes) return source;
      const count = await inspect(source.bytes);
      const hash = new Uint8Array(
        await crypto.subtle.digest("SHA-256", source.bytes),
      );
      return {
        count,
        size: source.bytes.byteLength,
        digest: Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join(
          "",
        ),
      };
    } catch (error) {
      return { message: error.message || "Inspection failed" };
    }
  }
  function render(id, result) {
    const node = byId(id);
    node.querySelector("[data-summary]").textContent = result.digest
      ? "Validated RVF"
      : result.message;
    node.querySelector("dl").hidden = node.querySelector("details").hidden =
      !result.digest;
    if (result.digest) {
      node.querySelector("[data-vectors]").textContent = String(result.count);
      node.querySelector("[data-bytes]").textContent = String(result.size);
      node.querySelector("[data-digest]").textContent = result.digest;
    }
  }
  button.onclick = async () => {
    button.disabled = true;
    comparison.textContent = "Inspecting stores…";
    try {
      const [guest, checkpoint] = await Promise.all([
        describe(readGuest),
        describe(async () => {
          const bytes = await readCheckpoint();
          return bytes ? { bytes } : { message: "No device checkpoint" };
        }),
      ]);
      render("rvf-guest", guest);
      render("rvf-checkpoint", checkpoint);
      const match =
        guest.digest && checkpoint.digest
          ? guest.digest === checkpoint.digest
            ? "Stores match."
            : "Stores differ."
          : "Two valid stores are needed for comparison.";
      comparison.textContent =
        match + " Inspected at " + new Date().toLocaleTimeString() + ".";
      recordWorkspaceEvent("Memory", "Inspected RVF stores. " + match);
    } finally {
      button.disabled = false;
    }
  };
}

function initActivity() {
  const records = byId("events");
  byId("activity-extra").innerHTML =
    `<section class="card"><div class="card-head"><h2>Event filters</h2></div>
    <div class="pad"><div class="activity-filters"><label>Filter events<input type="search" id="activity-search" placeholder="Search this session"></label>
    <label>Event source<select id="activity-source">
    <option value="">All sources</option><option>Runtime</option><option>Workspace</option><option>Agent</option><option>Execution</option><option>Memory</option>
    </select></label></div>
    <div class="activity-export"><small id="filtered-events" role="status"></small><button id="activity-export" type="button">Export visible events</button></div>
    </div></section>`;
  const search = byId("activity-search"),
    source = byId("activity-source"),
    download = byId("activity-export");
  function filter() {
    const query = search.value.trim().toLowerCase(),
      visible = [];
    const rows = records.querySelectorAll("li[data-source]");
    for (const row of rows) {
      const event = {
        time: row.querySelector("time").dateTime,
        source: row.dataset.source,
        message: row.querySelector(".event-message").textContent,
      };
      row.hidden = !!(
        (source.value && event.source !== source.value) ||
        !event.message.toLowerCase().includes(query)
      );
      if (!row.hidden) visible.push(event);
    }
    byId("filtered-events").textContent =
      visible.length + " of " + rows.length + " recent events · limit 40";
    download.disabled = !visible.length;
    return visible;
  }
  new MutationObserver(filter).observe(records, { childList: true });
  search.oninput = source.onchange = filter;
  download.onclick = () => {
    const events = filter();
    if (!events.length) return;
    const blob = new Blob(
      [
        JSON.stringify(
          { exportedAt: new Date().toISOString(), events },
          null,
          2,
        ),
      ],
      { type: "application/json" },
    );
    const a = document.createElement("a"),
      url = URL.createObjectURL(blob);
    a.href = url;
    a.download = "rvm-session-events.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  };
  for (const [id, category] of [
    ["task-handoff", "Agent"],
    ["run-result", "Execution"],
  ]) {
    const node = byId(id);
    if (node)
      new MutationObserver(() => {
        if (node.textContent.trim())
          recordWorkspaceEvent(category, node.textContent.trim());
      }).observe(node, { childList: true });
  }
  filter();
}

export function initMemoryActivityPages(options) {
  initInspector(options);
  initActivity();
}
