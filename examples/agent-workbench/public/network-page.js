function readNetworkTables(text) {
  const lines = text.trimEnd().split("\n");
  const routesStart = lines.findIndex((line) =>
    /^Iface\s+Destination\s+Gateway\b/.test(line),
  );
  if (routesStart < 2)
    throw Error("The guest did not return its network tables.");
  const interfaces = lines
    .slice(2, routesStart)
    .filter(Boolean)
    .map((line) => {
      const match = /^\s*(.+):\s*(\d+(?:\s+\d+){15})\s*$/.exec(line);
      if (!match)
        throw Error("The guest returned an unreadable interface record.");
      const fields = match[2].split(/\s+/);
      return [
        match[1],
        BigInt(fields[0]).toLocaleString(),
        BigInt(fields[8]).toLocaleString(),
      ];
    });
  function ipv4(value) {
    if (!/^[a-f\d]{8}$/i.test(value))
      throw Error("The guest returned an unreadable IPv4 route.");
    return value
      .match(/../g)
      .reverse()
      .map((octet) => parseInt(octet, 16))
      .join(".");
  }
  const routes = lines
    .slice(routesStart + 1)
    .filter((line) => line.trim())
    .map((line) => {
      const [name, dest, via, , , , , mask] = line.trim().split(/\s+/);
      const address = ipv4(dest),
        gateway = ipv4(via);
      const prefix = parseInt(mask, 16).toString(2).replaceAll("0", "").length;
      return [
        name,
        mask === "00000000" && address === "0.0.0.0"
          ? "Default"
          : address + "/" + prefix,
        gateway === "0.0.0.0" ? "Direct" : gateway,
      ];
    });
  return { interfaces, routes };
}

function renderRows(body, records, emptyText) {
  const rows = records.map((fields) => {
    const row = document.createElement("tr");
    for (const field of fields) {
      const cell = document.createElement("td");
      cell.textContent = field;
      row.append(cell);
    }
    return row;
  });
  if (!rows.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 3;
    cell.textContent = emptyText;
    row.append(cell);
    rows.push(row);
  }
  body.replaceChildren(...rows);
}

export function initNetworkPage({ run, ready }) {
  const mount = document.getElementById("network-extra");
  mount.innerHTML = `<section class="card">
    <div class="card-head"><h2>Connection profile</h2></div>
    <div class="pad">
      <div class="kv"><span>Guest transport</span><b id="net-mode"></b></div>
      <p id="net-config" role="status"></p>
    </div></section>
    <section class="card">
      <div class="card-head"><h2>Guest network</h2></div>
      <div class="pad"><button id="net-inspect" type="button">Inspect guest network</button>
      <p id="net-status" role="status"></p>
      <div id="net-snapshot" hidden>
        <h3>Interfaces</h3><div class="table-scroll"><table class="inspection-table" aria-label="Guest network interfaces"><thead><tr>
        <th>Interface</th><th>RX bytes</th><th>TX bytes</th></tr></thead><tbody id="net-interfaces"></tbody></table></div>
        <h3>IPv4 routes</h3><div class="table-scroll"><table class="inspection-table" aria-label="Guest IPv4 routes"><thead><tr>
        <th>Interface</th><th>Destination</th><th>Gateway</th></tr></thead><tbody id="net-routes"></tbody></table></div>
      </div></div></section>`;
  const el = (id) => document.getElementById(id);
  const proxy = el("proxy"),
    state = el("state"),
    inspect = el("net-inspect");
  let generation = 0;
  function profile() {
    const value = proxy.value.trim();
    let mode = "Offline",
      message = "The guest uses its local interfaces.";
    if (value) {
      if (URL.canParse(value) && new URL(value).protocol === "wss:") {
        mode = "Wisp relay";
        message = "Configured relay host: " + new URL(value).host;
      } else {
        mode = "Invalid endpoint";
        message =
          "Enter a secure wss:// relay or clear the field to boot offline.";
      }
    }
    el("net-mode").textContent = mode;
    el("net-config").textContent = message;
  }
  function reset() {
    ++generation;
    const running = state.textContent === "Ready";
    inspect.disabled = !running;
    el("net-snapshot").hidden = true;
    el("net-interfaces").replaceChildren();
    el("net-routes").replaceChildren();
    el("net-status").textContent = running
      ? "Ready to read the guest kernel tables."
      : "Boot the workspace to inspect its network.";
    profile();
  }
  proxy.addEventListener("input", profile);
  new MutationObserver(reset).observe(state, { childList: true });
  inspect.onclick = async () => {
    if (!ready()) {
      el("net-status").textContent =
        "Wait for the workspace to finish its current operation.";
      return;
    }
    const current = ++generation;
    inspect.disabled = true;
    el("net-status").textContent = "Reading guest kernel tables…";
    try {
      const raw = await run("/bin/cat", ["/proc/net/dev", "/proc/net/route"], {
        maxBuffer: 128 * 1024,
      });
      if (current !== generation) return;
      const { interfaces, routes } = readNetworkTables(raw);
      renderRows(el("net-interfaces"), interfaces, "No interfaces reported");
      renderRows(el("net-routes"), routes, "No IPv4 routes");
      el("net-snapshot").hidden = false;
      el("net-status").textContent =
        "Captured at " + new Date().toLocaleTimeString();
    } catch (error) {
      if (current !== generation) return;
      el("net-snapshot").hidden = true;
      el("net-status").textContent = "Inspection failed. " + error.message;
    } finally {
      if (current === generation)
        inspect.disabled = state.textContent !== "Ready";
    }
  };
  reset();
}
