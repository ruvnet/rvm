// One transaction appends the receipt and trims the oldest entries across tabs.
async function receipts(record) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open("rvm-swarm-history", 1);
    open.onupgradeneeded = () =>
      open.result.createObjectStore("runs", {
        autoIncrement: true,
        keyPath: "id",
      });
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  return new Promise((resolve, reject) => {
    const tx = db.transaction("runs", record ? "readwrite" : "readonly");
    const store = tx.objectStore("runs");
    if (record) store.add(record);
    const request = store.getAll();
    let latest;
    request.onsuccess = () => {
      latest = request.result.reverse();
      if (record) for (const old of latest.slice(20)) store.delete(old.id);
    };
    tx.oncomplete = () => {
      db.close();
      resolve(latest.slice(0, 20));
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error);
    };
  });
}

const ms = (value) => Math.round(value).toLocaleString() + " ms";
const inputs = (job) => ({ seed: job.seed, rowsPerShard: job.rowsPerShard });

export function initSwarmLab(page, swarm, form, parameters) {
  const lab = document.createElement("section");
  lab.className = "sw-desk-card swarm-lab";
  lab.innerHTML = `<h2>Run laboratory</h2>
    <div class="sw-lab-grid">
      <section><h3>Run history</h3><label>Recent receipt<select data-id="a"></select></label>
      <label>Compare with<select data-id="b"></select></label>
      <button data-id="compare">Compare receipts</button> <button data-id="repeat">Rerun selected</button></section>
      <section><h3>Benchmark</h3><p>Measure three consecutive verified searches using the configured inputs.</p>
      <button data-id="bench">Benchmark 3 runs</button><output data-id="times"></output></section>
      <section><h3>Failure drill</h3><label>Worker service<select data-id="target"><option value="worker-1">Worker 1 · first shard</option><option value="worker-2">Worker 2 · second shard</option></select></label>
      <button data-id="drill">Run failure drill</button> <button data-id="recover" hidden>Restart and rerun</button></section>
    </div><p role="status" data-id="status"></p><dialog aria-label="Receipt comparison"><h2>Receipt comparison</h2>
    <pre data-id="comparison"></pre><button data-id="close">Close</button></dialog>`;
  page.append(lab);
  const get = (id) => lab.querySelector('[data-id="' + id + '"]');
  const dialog = lab.querySelector("dialog");
  let state,
    records = [],
    observed,
    busy = false,
    recovery;
  const status = (message) => {
    get("status").textContent = message;
  };
  function controls() {
    get("compare").disabled =
      records.length < 2 || get("a").value === get("b").value;
    get("repeat").disabled = !records.length || !state?.canRun || busy;
    get("drill").disabled = get("bench").disabled = !state?.canRun || busy;
    get("recover").hidden = !recovery;
    get("recover").disabled = busy || !state?.workspaceReady;
  }
  function list(items) {
    records = items;
    for (const [i, key] of ["a", "b"].entries()) {
      const select = get(key);
      select.replaceChildren(
        ...records.map(
          (r) =>
            new Option(
              "#" +
                r.id +
                " · " +
                new Date(r.at).toLocaleTimeString() +
                " · " +
                r.job.rows +
                " vectors",
              r.id,
            ),
        ),
      );
      select.selectedIndex = Math.min(i, records.length - 1);
    }
    controls();
  }
  const storageError = () => status("Browser receipt storage is unavailable.");
  receipts().then(list, storageError);
  get("a").onchange = get("b").onchange = controls;
  const selected = (key) =>
    records.find((r) => String(r.id) === get(key).value);
  function describe(r) {
    return [
      "Run #" + r.id + " · " + new Date(r.at).toLocaleString(),
      "Seed " +
        r.job.seed +
        " · " +
        r.job.rowsPerShard +
        " vectors per worker · " +
        ms(r.elapsed),
      "Oracle " +
        r.job.verified +
        " · receipt chain " +
        r.job.harness.receiptsValid,
      "Result SHA256 " + r.job.resultHash,
      ...r.job.network
        .filter((p) => p.role !== "leader")
        .map(
          (p) => p.role + " · RX " + p.rxBytes + " B · TX " + p.txBytes + " B",
        ),
    ].join("\n");
  }
  get("compare").onclick = () => {
    const a = selected("a"),
      b = selected("b");
    get("comparison").textContent = [
      JSON.stringify(inputs(a.job)) === JSON.stringify(inputs(b.job))
        ? "Matching inputs"
        : "Inputs changed",
      a.job.resultHash === b.job.resultHash
        ? "Matching result digests"
        : "Result digests differ",
      describe(a),
      describe(b),
    ].join("\n\n");
    dialog.showModal();
  };
  get("close").onclick = () => dialog.close();
  async function operate(fn) {
    if (busy) return;
    busy = true;
    controls();
    try {
      await fn();
    } catch (e) {
      status(e.message);
    } finally {
      busy = false;
      controls();
    }
  }
  get("repeat").onclick = () =>
    operate(() => swarm.run(inputs(selected("a").job)));
  get("drill").onclick = () =>
    operate(async () => {
      if (!form.reportValidity()) return;
      const role = get("target").value;
      recovery = parameters();
      status("Interrupting the search service on " + role + ".");
      try {
        await swarm.run({ ...recovery, failRole: role });
      } catch (error) {
        status(role + " drill ended. " + error.message);
        return;
      }
      status("Drill did not interrupt the search.");
    });
  get("recover").onclick = () =>
    operate(async () => {
      await swarm.stop();
      await swarm.start();
      await swarm.run(recovery);
      recovery = null;
      status("Recovery search verified.");
    });
  get("bench").onclick = () =>
    operate(async () => {
      if (!form.reportValidity()) return;
      const spec = parameters(),
        samples = [];
      const times = get("times");
      times.textContent = "";
      for (let i = 0; i < 3; i++) {
        status("Benchmark sample " + (i + 1) + " of 3");
        await swarm.run(spec);
        samples.push(state.elapsedMs);
        times.textContent = samples
          .map((t, j) => "Sample " + (j + 1) + " · " + ms(t) + " · verified")
          .join("\n");
      }
      const [low, median, high] = [...samples].sort((a, b) => a - b);
      times.textContent +=
        "\nWorker cold boot " +
        ms(state.workerBootMs) +
        " · mesh setup " +
        ms(state.meshSetupMs) +
        " (once per swarm)\nSearch median " +
        ms(median) +
        " · range " +
        ms(low) +
        " to " +
        ms(high);
      status("3 of 3 benchmark samples verified.");
    });
  swarm.subscribe((next) => {
    state = next;
    if (state.job && observed !== state.job) {
      observed = state.job;
      receipts({
        job: state.job,
        elapsed: state.elapsedMs,
        at: Date.now(),
      }).then(list, storageError);
    }
    controls();
  });
}
