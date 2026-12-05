import { Terminal } from "/terminal/lib/xterm.mjs";
import { FitAddon } from "/fit/addon-fit.mjs";

const MAX_TABS = 8;
const MAX_PENDING_INPUT = 64 * 1024;

// Each PTY keeps its own emulator, input route and scrollback. Only the active
// emulator's host is attached to the document, so keyboard focus is unambiguous.
export function createTerminalSessions({ guest, env, ready, changed, notice }) {
  const root = document.getElementById("terminal");
  const bar = document.createElement("div");
  bar.className = "session-bar";
  bar.innerHTML =
    '<div id="session-tabs" role="tablist" aria-label="Guest terminals"></div>' +
    '<button type="button" id="new-terminal">New shell</button>' +
    '<button type="button" id="close-terminal">Close tab</button>';
  root.closest(".screen").before(bar);
  const tools = document.createElement("div");
  tools.id = "terminal-tools";
  bar.after(tools);
  const list = bar.querySelector('[role="tablist"]');
  const add = bar.querySelector("#new-terminal");
  const remove = bar.querySelector("#close-terminal");
  const tabs = new Map();
  let active,
    nextId = 0;

  function sync() {
    for (const tab of tabs.values()) {
      const on = tab === active;
      tab.button.setAttribute("aria-selected", String(on));
      tab.button.tabIndex = on ? 0 : -1;
      tab.button.textContent = tab.label + (tab.ended ? " · ended" : "");
    }
    add.disabled = !ready() || tabs.size >= MAX_TABS;
    remove.disabled = !active || !ready();
  }
  function fitActive() {
    if (!active || !root.clientWidth || !root.clientHeight) return;
    const item = active.button.getBoundingClientRect();
    const strip = list.getBoundingClientRect();
    if (item.right > strip.right) list.scrollLeft += item.right - strip.right;
    if (item.left < strip.left) list.scrollLeft -= strip.left - item.left;
    active.fit.fit();
    if (!active.ended) active.pty?.resize(active.term.cols, active.term.rows);
  }
  new ResizeObserver(fitActive).observe(root);
  function select(tab, focus = true) {
    active = tab;
    root.replaceChildren(...(tab ? [tab.host] : []));
    sync();
    if (tab) {
      root.setAttribute("role", "tabpanel");
      root.setAttribute("aria-labelledby", tab.button.id);
      fitActive();
      if (focus) tab.term.focus();
    } else {
      root.removeAttribute("role");
      root.removeAttribute("aria-labelledby");
    }
    root.dispatchEvent(new Event("sessionchange"));
    changed(tab?.label);
  }
  async function close(id) {
    const tab = tabs.get(id);
    if (!tab) return;
    const order = [...tabs.values()];
    const index = order.indexOf(tab);
    tabs.delete(id);
    tab.button.remove();
    if (active === tab) select(order[index + 1] || order[index - 1]);
    else sync();
    tab.flush?.();
    try {
      await tab.pty?.close();
    } finally {
      tab.term.dispose();
      await tab.onClose?.();
    }
  }
  function writeNotice(e) {
    notice(e?.message || String(e));
  }
  async function open(file, args = [], options = {}) {
    const workspace = guest();
    if (!workspace) throw Error("Boot the workspace first.");
    const vm = options.vm ?? workspace;
    if (tabs.size >= MAX_TABS)
      throw Error(
        "Close a terminal before opening another. The limit is eight tabs.",
      );
    const id = ++nextId;
    const host = document.createElement("div");
    host.style.height = "100%";
    const term = new Terminal({
      cursorBlink: true,
      screenReaderMode: true,
      theme: { background: "#141724" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const button = document.createElement("button");
    button.type = "button";
    button.id = "terminal-tab-" + id;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", "terminal");
    const label =
      options.label ||
      (file === "/bin/sh" ? "Shell " + id : file.split("/").pop());
    const tab = {
      id,
      host,
      term,
      fit,
      button,
      label,
      onClose: options.onClose,
      ended: false,
    };
    button.onclick = () => select(tab);
    button.onkeydown = (e) => {
      const all = [...tabs.values()],
        i = all.indexOf(tab);
      const target = {
        ArrowRight: all[(i + 1) % all.length],
        ArrowLeft: all[(i + all.length - 1) % all.length],
        Home: all[0],
        End: all.at(-1),
      }[e.key];
      if (target) {
        e.preventDefault();
        select(target, false);
        target.button.focus();
      }
    };
    tabs.set(id, tab);
    list.append(button);
    root.replaceChildren(host);
    term.open(host);
    let pendingInput = "";
    term.onData((data) => {
      if (tab.ended || tabs.get(id) !== tab) return;
      if (tab.pty) {
        tab.pty.write(data).catch(writeNotice);
      } else if (pendingInput.length + data.length <= MAX_PENDING_INPUT) {
        pendingInput += data;
      } else {
        notice("Shell is still opening. Wait before sending more input.");
      }
    });
    select(tab);
    async function attach(program, argv, spawnOptions) {
      const pty = await vm.spawn(program, argv, {
        ...spawnOptions,
        env: { ...env, ...spawnOptions?.env },
        cols: term.cols,
        rows: term.rows,
      });
      if (guest() !== workspace || tabs.get(id) !== tab) {
        await pty.close();
        throw Error("Terminal closed during startup.");
      }
      tab.pty = pty;
      if (pendingInput) {
        pty.write(pendingInput).catch(writeNotice);
        pendingInput = "";
      }
      pty.output
        .pipeTo(
          new WritableStream({
            write(bytes) {
              if (tabs.get(id) !== tab) return;
              return new Promise((done) => {
                tab.flush = done;
                term.write(bytes, () => {
                  tab.flush = undefined;
                  done();
                });
              });
            },
          }),
        )
        .catch(() => {});
      pty.ended
        .then(async (result) => {
          if (tabs.get(id) !== tab || tab.pty !== pty || workspace !== guest())
            return;
          tab.ended = true;
          const reason =
            result.type === "exit" ? "exit " + result.code : result.type;
          term.writeln("\r\n[" + reason + "]");
          if (program !== "/bin/sh" && options.restoreShell) {
            term.writeln("Opening a shell in this tab.");
            tab.pty = undefined;
            tab.ended = false;
            tab.label = "Shell " + id;
            try {
              await attach("/bin/sh", ["-i"]);
            } catch (error) {
              if (tabs.get(id) === tab) {
                tab.ended = true;
                writeNotice(error);
              }
            }
          }
          sync();
          if (active === tab) changed(tab.label);
        })
        .catch((error) => {
          if (tabs.get(id) === tab) {
            tab.ended = true;
            sync();
            writeNotice(error);
          }
        });
    }
    try {
      await attach(file, args, options.spawnOptions);
      return id;
    } catch (error) {
      if (tabs.get(id) === tab) await close(id);
      throw error;
    }
  }
  add.onclick = () => open("/bin/sh", ["-i"]).catch(writeNotice);
  remove.onclick = () => close(active?.id).catch(writeNotice);
  return {
    open,
    close,
    sync,
    activate(id) {
      const tab = tabs.get(id);
      if (tab) select(tab);
    },
    available: () => MAX_TABS - tabs.size,
    get activeId() {
      return active?.id;
    },
    get terminal() {
      return active?.term;
    },
    async reset() {
      const result = await Promise.allSettled([...tabs.keys()].map(close));
      nextId = 0;
      for (const item of result)
        if (item.status === "rejected") writeNotice(item.reason);
    },
  };
}
