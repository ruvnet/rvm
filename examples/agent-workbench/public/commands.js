export function initCommands() {
  const byId = (id) => document.getElementById(id);
  const trigger = byId("commands");
  const dialog = document.createElement("dialog");
  dialog.className = "command-dialog";
  dialog.setAttribute("aria-label", "Workspace commands");
  dialog.innerHTML = `<form method="dialog"><label for="command-filter">Commands</label><button aria-label="Close commands">Esc</button></form>
  <input id="command-filter" type="search" placeholder="Find a command…" autocomplete="off" aria-label="Find a command">
  <div class="command-list"></div>`;
  document.body.append(dialog);
  const filter = byId("command-filter"),
    list = dialog.querySelector(".command-list");
  const commands = [
    ["Boot workspace", "Runtime", "boot", "operations"],
    ["Open code editor", "Workspace", "tab-editor"],
    ["Open runnable example", "Editor", "open-example", "editor"],
    ["Review changes", "Editor", "tab-changes"],
    ["Compose agent task", "Agent", "instruction", "editor"],
    ["New terminal tab", "Terminal", "new-terminal", "terminal"],
    ["Choose a terminal tool", "Terminal", "terminal-tool", "terminal"],
    ["Open WireGuard peer terminals", "Network", "wg-create", "terminal"],
    ["Verify WireGuard tunnel", "Network", "wg-verify", "terminal"],
    ["Open swarm management", "Workspace", "tab-swarm"],
    ["Start Unkernel swarm", "MetaHarness", "swarm-desk-start", "swarm"],
    ["Open guest terminal", "Runtime", "console", "terminal"],
    ["Test Ruflo MCP", "Agent", "probe", "agents"],
    ["Configure networking", "Runtime", "network", "network"],
    ["Open vector memory", "Workspace", "memory", "memory"],
    ["Open session activity", "Workspace", "activity", "activity"],
    ["Open agents", "Workspace", "agents", "agents"],
  ];
  function render() {
    list.replaceChildren();
    for (const [name, section, id, view] of commands) {
      const target = byId(id);
      if (
        !target ||
        !(name + " " + section)
          .toLowerCase()
          .includes(filter.value.trim().toLowerCase())
      )
        continue;
      const button = document.createElement("button");
      button.type = "button";
      button.disabled = !!target.disabled;
      const label = document.createElement("span");
      label.textContent = name;
      const group = document.createElement("small");
      group.textContent = section;
      button.append(label, group);
      button.onclick = () => {
        dialog.close();
        if (view)
          (
            byId("tab-" + view) ||
            document.querySelector('nav a[href="#' + view + '"]')
          ).click();
        if (target.matches("button")) target.click();
        else {
          target.scrollIntoView({ block: "center" });
          if (id === "console")
            document.querySelector(".xterm-helper-textarea")?.focus();
          else target.focus();
        }
      };
      list.append(button);
    }
    if (!list.childElementCount) list.textContent = "No matching commands";
  }
  function open() {
    if (dialog.open) return;
    filter.value = "";
    render();
    dialog.showModal();
    filter.focus();
  }
  trigger.disabled = false;
  trigger.onclick = open;
  filter.oninput = render;
  dialog.addEventListener("keydown", (e) => {
    const buttons = [...list.querySelectorAll("button:enabled")];
    if (e.target === filter && e.key === "Enter") {
      e.preventDefault();
      buttons[0]?.click();
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && buttons.length) {
      e.preventDefault();
      const i = buttons.indexOf(document.activeElement);
      buttons[
        (i + (e.key === "ArrowDown" ? 1 : i === -1 ? 0 : -1) + buttons.length) %
          buttons.length
      ].focus();
    }
  });
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (dialog.open) dialog.close();
      else open();
    }
  });
}
