import { initRunner } from "./runner.js";
const el = (id) => document.getElementById(id);
const namePattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/;
const limit = 64 * 1024;
const directory =
  "set -eu; umask 077; test ! -L workspace; mkdir -p workspace; cd workspace; ";
const regular = 'test ! -L "$1"; if test -e "$1"; then test -f "$1"; fi; ';
const encoder = new TextEncoder();

export function initEditor({ run, launchAgent, action, guest, ready }) {
  const docs = new Map();
  let active = "notes.md",
    view = "operations";
  const area = el("source-code"),
    tabs = [...document.querySelectorAll(".workspace-tabs button")];
  function status(message) {
    el("editor-status").textContent = message;
  }
  function add(name, text, exists) {
    docs.set(name, { base: text, text, exists });
  }
  add(active, "", false);
  try {
    const saved = JSON.parse(sessionStorage.getItem("rvm-editor-v1"));
    if (saved) {
      for (const [name, d] of saved.docs)
        if (
          namePattern.test(name) &&
          typeof d.text === "string" &&
          typeof d.base === "string"
        )
          docs.set(name, d);
      if (docs.has(saved.active)) active = saved.active;
    }
  } catch {
    /* A new tab can start with an empty buffer. */
  }
  function persist() {
    try {
      sessionStorage.setItem(
        "rvm-editor-v1",
        JSON.stringify({ active, docs: [...docs] }),
      );
    } catch {
      status(
        "Browser storage is full. Keep the tab open and save your changes to the guest.",
      );
    }
  }
  function cursor() {
    const lines = area.value.slice(0, area.selectionStart).split("\n");
    el("cursor").textContent =
      "Ln " + lines.length + ", Col " + (lines.at(-1).length + 1);
  }
  const intents = {
    ask: "",
    plan: "Create an implementation plan. Identify the affected code and how to verify the result. Wait for approval before editing.",
    review:
      "Review the code. Prioritize concrete bugs and missing tests, cite the relevant lines and explain the impact.",
    test: "Propose focused tests for the requested behavior. Include an edge case, expected results and the command to run them.",
  };
  function agentRequest() {
    const { selectionStart: start, selectionEnd: end, value } = area;
    const selected = start !== end;
    const content = selected ? value.slice(start, end) : value;
    const firstLine = selected ? value.slice(0, start).split("\n").length : 1;
    const lastLine =
      firstLine + (content.replace(/\n$/, "").split("\n").length - 1);
    const range = selected
      ? " · lines " + firstLine + "–" + lastLine
      : " · full file";
    const path = "~/workspace/" + active;
    const bytes = encoder.encode(content).length;
    const instruction = el("instruction").value.trim();
    const guidance = intents[el("task-intent").value] || "";
    const prompt = [
      guidance,
      instruction,
      "File: " + path + range,
      "Editor context:\n" + content,
    ]
      .filter(Boolean)
      .join("\n\n");
    return {
      prompt,
      bytes,
      context: active + range + " · " + bytes.toLocaleString() + " bytes",
    };
  }
  function previewRequest() {
    const req = agentRequest();
    el("task-context").textContent = req.context;
    if (el("task-preview").open) el("task-prompt").textContent = req.prompt;
  }
  for (const [id, event] of [
    ["task-preview", "toggle"],
    ["instruction", "input"],
    ["task-intent", "change"],
  ]) {
    el(id).addEventListener(event, previewRequest);
  }
  function drawTabs() {
    el("file-tabs").replaceChildren(
      ...Array.from(docs, ([name, d]) => {
        const b = document.createElement("button");
        b.textContent = name + (d.base !== d.text ? " •" : "");
        b.setAttribute("aria-pressed", String(name === active));
        b.onclick = () => select(name);
        return b;
      }),
    );
  }
  function select(name) {
    active = name;
    area.value = docs.get(name).text;
    drawTabs();
    cursor();
    persist();
    previewRequest();
  }
  function changes() {
    const d = docs.get(active),
      old = d.base.split("\n"),
      next = d.text.split("\n");
    el("change-summary").textContent =
      active +
      " · " +
      (d.text === d.base
        ? "No edits since opening or saving"
        : "Compared with the last opened or saved version");
    const patch = el("patch");
    patch.replaceChildren();
    if (d.text === d.base) return;
    let first = 0,
      endOld = old.length,
      endNew = next.length;
    while (first < endOld && first < endNew && old[first] === next[first])
      first++;
    while (
      endOld > first &&
      endNew > first &&
      old[endOld - 1] === next[endNew - 1]
    ) {
      endOld--;
      endNew--;
    }
    for (const [lines, prefix, cls] of [
      [old.slice(first, endOld), "- ", "removed"],
      [next.slice(first, endNew), "+ ", "added"],
    ]) {
      if (lines.length) {
        const part = document.createElement("span");
        part.className = cls;
        part.textContent = lines.map((s) => prefix + s).join("\n");
        patch.append(part);
      }
    }
  }
  const navLinks = [...document.querySelectorAll("nav a[href^='#']")];
  function showLocation() {
    const hash = location.hash;
    const id =
      hash === "#editor" || hash === "#changes" ? hash.slice(1) : "operations";
    const link =
      id === "operations"
        ? navLinks.find((a) => a.hash === hash) || navLinks[0]
        : undefined;
    for (const a of navLinks) {
      if (a === link) a.setAttribute("aria-current", "location");
      else a.removeAttribute("aria-current");
    }
    view = id;
    for (const t of tabs) {
      const on = t.getAttribute("aria-controls") === id;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      el(t.getAttribute("aria-controls")).hidden = !on;
    }
    el("editor-status").hidden = id === "operations";
    if (id === "changes") changes();
    if (id !== "operations")
      document.querySelector(".crumb b").textContent =
        id === "editor" ? "Code editor" : "Changes";
    else
      document.querySelector(".crumb b").textContent =
        document.querySelector("nav [aria-current]")?.textContent.trim() ||
        "Overview";
  }
  function navigate(id) {
    const hash = id === "operations" ? "#overview" : "#" + id;
    if (location.hash !== hash) history.pushState(null, "", hash);
    showLocation();
  }
  window.addEventListener("hashchange", () => {
    showLocation();
    const destination = navLinks.find((link) => link.hash === location.hash);
    if (destination) el(location.hash.slice(1))?.scrollIntoView();
  });
  tabs.forEach((t, i) => {
    t.onclick = () => navigate(t.getAttribute("aria-controls"));
    t.onkeydown = (e) => {
      let j = {
        ArrowLeft: (i + 2) % 3,
        ArrowRight: (i + 1) % 3,
        Home: 0,
        End: 2,
      }[e.key];
      if (j === undefined) return;
      e.preventDefault();
      tabs[j].click();
      tabs[j].focus();
    };
  });
  el("back-editor").onclick = () => {
    navigate("editor");
    area.focus();
  };
  area.oninput = () => {
    docs.get(active).text = area.value;
    drawTabs();
    cursor();
    persist();
  };
  area.onselect =
    area.onkeyup =
    area.onclick =
      () => {
        cursor();
        previewRequest();
      };
  area.addEventListener("input", previewRequest);
  const shell = (script, args = [], options = {}) =>
    run("/bin/sh", ["-ec", directory + script, "editor", ...args], options);
  function task(fn) {
    if (!ready()) {
      status("Boot the workspace and wait for an available terminal.");
      return;
    }
    const session = guest();
    return action(async () => {
      try {
        await fn(() => guest() === session);
      } catch (e) {
        status(e.message);
        if (view === "operations") el("notice").textContent = e.message;
      }
    });
  }
  async function readFile(name) {
    const content = await shell(
      regular +
        'if test -e "$1"; then test "$(wc -c < "$1")" -le 65536 || { echo "64 KiB editor limit" >&2; exit 1; }; printf y; cat "$1"; else printf n; fi',
      [name],
      { encoding: "buffer", maxBuffer: limit + 2 },
    );
    const bytes = new Uint8Array(content);
    if (bytes.includes(0)) throw Error("Open a UTF-8 text file.");
    return {
      exists: bytes[0] === 121,
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(1),
      ),
    };
  }
  function open(name) {
    if (!namePattern.test(name)) {
      status(
        "Use a filename containing letters, numbers, dots, underscores or hyphens.",
      );
      return;
    }
    if (docs.has(name) && docs.get(name).text !== docs.get(name).base) {
      select(name);
      status("Showing your working copy.");
      return;
    }
    return task(async (current) => {
      const d = await readFile(name);
      if (!current()) return;
      add(name, d.text, d.exists);
      select(name);
      status(
        d.exists
          ? "Opened ~/workspace/" + name
          : "New file. Save to create it in the guest.",
      );
    });
  }
  el("open-form").onsubmit = (e) => {
    e.preventDefault();
    open(el("filename").value.trim());
  };
  el("refresh-files").onclick = () =>
    task(async (current) => {
      const names = String(
        await shell(
          'for f in *; do if test -f "$f" && test ! -L "$f"; then printf "%s\\0" "$f"; fi; done',
        ),
      )
        .split("\0")
        .filter((n) => namePattern.test(n));
      if (!current()) return;
      el("guest-files").replaceChildren(
        ...names.map((n) => {
          const b = document.createElement("button");
          b.textContent = n;
          b.onclick = () => open(n);
          return b;
        }),
      );
      status(names.length + " guest files");
    });
  el("write-file").onclick = () =>
    task(async (current) => {
      const name = active,
        d = docs.get(name),
        snapshot = d.text,
        bytes = encoder.encode(snapshot);
      if (bytes.length > limit)
        throw Error("The editor supports files up to 64 KiB.");
      const digest = Array.from(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", encoder.encode(d.base)),
        ),
        (b) => b.toString(16).padStart(2, "0"),
      ).join("");
      await shell(
        regular +
          'if test -f "$1"; then actual=$(sha256sum -- "$1"); test "$2" = yes && test "${actual%% *}" = "$3" || { echo "Guest file changed. Save your draft under another name before reopening." >&2; exit 1; }; elif test "$2" = yes; then echo "Guest file was removed" >&2; exit 1; fi; tmp=$(mktemp .editor.XXXXXX); trap \'rm -f "$tmp"\' EXIT; cat > "$tmp"; mv -- "$tmp" "$1"',
        [name, d.exists ? "yes" : "no", digest],
        { input: bytes },
      );
      if (!current()) return;
      d.base = snapshot;
      d.exists = true;
      drawTabs();
      persist();
      status("Saved ~/workspace/" + name);
    });
  el("close-buffer").onclick = () => {
    const d = docs.get(active);
    if (
      d.text !== d.base &&
      !window.confirm("Discard unsaved changes to " + active + "?")
    )
      return;
    docs.delete(active);
    if (!docs.size) add("notes.md", "", false);
    select(docs.keys().next().value);
    status("Buffer closed.");
  };
  el("copy-draft").onclick = () => {
    const name = window.prompt("New draft filename");
    if (!name) return;
    if (!namePattern.test(name) || docs.has(name)) {
      status("Choose a valid unused filename.");
      return;
    }
    const text = docs.get(active).text;
    add(name, "", false);
    docs.get(name).text = text;
    select(name);
    status("Draft copied. Save to guest to write it.");
  };
  el("find-code").onclick = () => {
    const term = window.prompt("Find in " + active);
    if (!term) return;
    let at = area.value.indexOf(term, area.selectionEnd);
    if (at < 0) at = area.value.indexOf(term);
    if (at < 0) {
      status("No match");
      return;
    }
    area.focus();
    area.setSelectionRange(at, at + term.length);
    cursor();
  };
  el("agent-form").onsubmit = (e) => {
    e.preventDefault();
    const instruction = el("instruction").value.trim();
    if (!instruction) return;
    const { prompt, bytes, context } = agentRequest();
    const handoff = el("task-handoff");
    const agent = el("editor-agent").value;
    const label = agent === "claude" ? "Claude Code" : "Codex";
    function report(state, message) {
      handoff.dataset.state = state;
      handoff.textContent = message;
    }
    if (bytes > 16384) {
      report("blocked", "Select up to 16 KiB of code before sending.");
      return;
    }
    if (!ready()) {
      report(
        "blocked",
        "Boot the workspace and wait for its terminal before sending.",
      );
      return;
    }
    task(async (current) => {
      report("starting", "Opening " + label + " with " + context);
      const submit = el("agent-form").querySelector(
        'button[type="submit"],.ask-row button',
      );
      submit.disabled = true;
      try {
        await launchAgent(agent, ["--", prompt]);
        if (!current()) {
          report("interrupted", "The workspace stopped during this handoff.");
          return;
        }
        report("connected", "Sent to the " + label + " terminal · " + context);
        navigate("console");
        el("console").scrollIntoView({ block: "center" });
      } catch (e) {
        report(
          current() ? "failed" : "interrupted",
          current()
            ? label + " could not connect. " + e.message
            : "The workspace stopped during this handoff.",
        );
      } finally {
        submit.disabled = false;
      }
    });
  };
  document.addEventListener("keydown", (e) => {
    if (view !== "editor" || !(e.ctrlKey || e.metaKey)) return;
    const cmd = { s: "write-file", f: "find-code" }[e.key.toLowerCase()];
    if (cmd) {
      e.preventDefault();
      el(cmd).click();
    }
  });
  initRunner({
    getDocument: () => ({ name: active, text: docs.get(active).text }),
    task,
    run,
    openExample(text) {
      const name = "hello.mjs";
      if (!docs.has(name)) {
        add(name, "", false);
        docs.get(name).text = text;
      }
      select(name);
    },
  });
  select(active);
  showLocation();
}
