function bufferLines(terminal) {
  const buffer = terminal.buffer.active;
  const lines = [];
  for (let row = 0; row < buffer.length; row++) {
    const physical = buffer.getLine(row);
    if (!physical) continue;
    const wraps = buffer.getLine(row + 1)?.isWrapped;
    const text = physical.translateToString(!wraps);
    if (physical.isWrapped && lines.length) lines.at(-1).text += text;
    else lines.push({ row, text });
  }
  while (lines.length && !lines.at(-1).text) lines.pop();
  return lines;
}

export function initAgentTerminalPages({ run, ready, getTerminal }) {
  const byId = (id) => document.getElementById(id);
  const selected = byId("agent");
  byId("agents-extra").innerHTML = `
    <section class="card" aria-labelledby="client-inspector-title">
      <div class="card-head"><h2 id="client-inspector-title">Client inspector</h2></div>
      <div class="pad">
        <p>Read the selected client’s version and executable path from Debian.</p>
        <button type="button" id="inspect-client" disabled>Inspect client</button>
        <p id="client-inspection-status" role="status"></p>
        <dl id="client-inspection" hidden>
          <dt>Installed version</dt><dd><code id="client-version"></code></dd>
          <dt>Executable</dt><dd><code id="client-path"></code></dd>
        </dl>
      </div>
    </section>`;
  const names = { codex: "Codex", claude: "Claude Code" };
  const receipts = new Map();
  let reading = "",
    generation = 0;
  function renderInspector() {
    const id = selected.value,
      receipt = receipts.get(id);
    byId("inspect-client").disabled =
      !ready() || !!reading || !Object.hasOwn(names, id);
    byId("client-inspection").hidden = !receipt?.version;
    byId("client-version").textContent = receipt?.version || "";
    byId("client-path").textContent = receipt?.path || "";
    byId("client-inspection-status").textContent = reading
      ? "Inspecting " + names[reading] + "…"
      : receipt?.message ||
        (byId("state").textContent === "Ready"
          ? "Selected client: " + names[id]
          : "Boot the workspace to inspect an installed client.");
  }
  byId("inspect-client").onclick = async () => {
    if (!ready() || reading || !Object.hasOwn(names, selected.value)) return;
    const token = generation,
      id = selected.value,
      binary = "/opt/rvm/bin/" + id;
    reading = id;
    renderInspector();
    try {
      // Keep the probe bounded even when a guest image has a broken entry point.
      const result = await run(
        "/usr/bin/timeout",
        [
          "-k",
          "1",
          "25",
          "/bin/sh",
          "-ec",
          'readlink -f "$1"; exec "$1" --version',
          "inspect",
          binary,
        ],
        { maxBuffer: 8192 },
      );
      if (token !== generation) return;
      const [path, ...versionLines] = result.trim().split(/\r?\n/);
      const version = versionLines.join(" ").trim();
      if (!path || !version) throw Error("The client returned no version.");
      receipts.set(id, {
        path,
        version,
        message: "Inspected " + names[id] + " in the current guest.",
      });
    } catch (error) {
      if (token === generation)
        receipts.set(id, { message: "Inspection failed: " + error.message });
    } finally {
      if (token === generation) {
        reading = "";
        renderInspector();
      }
    }
  };
  selected.addEventListener("change", renderInspector);
  new MutationObserver(renderInspector).observe(selected, {
    attributes: true,
    attributeFilter: ["disabled"],
  });
  new MutationObserver(() => {
    generation++;
    reading = "";
    receipts.clear();
    renderInspector();
  }).observe(byId("state"), { childList: true });
  renderInspector();

  byId("console-extra").innerHTML = `
    <section class="card" aria-labelledby="terminal-history-heading">
      <div class="card-head"><h2 id="terminal-history-heading">Terminal history</h2></div>
      <div class="pad">
        <form id="terminal-search-form">
          <label for="terminal-query">Find in scrollback</label>
          <div class="actions"><input type="search" id="terminal-query" autocomplete="off" required placeholder="Text to find">
            <button type="submit">Find next</button>
            <button type="button" id="terminal-previous">Find previous</button></div>
        </form>
        <p id="terminal-match" role="status"></p>
        <pre id="terminal-match-line" hidden></pre>
        <div class="actions"><button type="button" id="terminal-follow">Follow output</button>
          <button type="button" id="terminal-transcript">Download transcript</button></div>
      </div>
    </section>`;
  let lastQuery = "",
    lastRow = -1;
  const query = byId("terminal-query"),
    summary = byId("terminal-match"),
    preview = byId("terminal-match-line");
  function clearMatch() {
    lastQuery = "";
    lastRow = -1;
    preview.hidden = true;
    preview.textContent = "";
    summary.textContent = "";
  }
  function find(direction) {
    const q = query.value.toLowerCase();
    if (!q) {
      clearMatch();
      query.focus();
      return;
    }
    const terminal = getTerminal();
    if (!terminal) {
      summary.textContent = "Open a terminal to search its scrollback.";
      return;
    }
    const matches = bufferLines(terminal).filter(({ text }) =>
      text.toLowerCase().includes(q),
    );
    preview.hidden = !matches.length;
    if (!matches.length) {
      lastQuery = "";
      lastRow = -1;
      preview.textContent = "";
      summary.textContent = "No matching lines.";
      return;
    }
    let index = direction > 0 ? 0 : matches.length - 1;
    if (lastQuery === q) {
      const next =
        direction > 0
          ? matches.findIndex((m) => m.row > lastRow)
          : matches.findLastIndex((m) => m.row < lastRow);
      if (next !== -1) index = next;
    }
    const hit = matches[index];
    terminal.scrollToLine(hit.row);
    lastQuery = q;
    lastRow = hit.row;
    summary.textContent =
      "Matching line " + (index + 1) + " of " + matches.length;
    preview.textContent = hit.text;
  }
  query.oninput = clearMatch;
  byId("terminal-search-form").onsubmit = (e) => {
    e.preventDefault();
    find(1);
  };
  byId("terminal-previous").onclick = () => find(-1);
  byId("terminal-follow").onclick = () => {
    clearMatch();
    getTerminal()?.scrollToBottom();
    getTerminal()?.focus();
  };
  byId("terminal-transcript").onclick = () => {
    const terminal = getTerminal();
    const lines = terminal ? bufferLines(terminal) : [];
    if (!lines.length) {
      summary.textContent = "The terminal buffer is empty.";
      return;
    }
    const link = document.createElement("a");
    const file = new Blob([lines.map((line) => line.text).join("\n") + "\n"], {
      type: "text/plain;charset=utf-8",
    });
    const url = URL.createObjectURL(file);
    link.href = url;
    link.download = "rvm-terminal.txt";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  };
  byId("terminal").addEventListener("sessionchange", clearMatch);
  new MutationObserver(clearMatch).observe(byId("state"), { childList: true });
}
