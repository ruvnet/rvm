import { initCommands } from "./commands.js";
const byId = (id) => document.getElementById(id);
let calls = 0;
const state = byId("state");
const notice = byId("notice");
const agent = byId("agent");
export function recordWorkspaceEvent(source, message) {
  const events = byId("events");
  events.querySelector(".empty")?.remove();
  const row = document.createElement("li"),
    time = document.createElement("time");
  const now = new Date();
  time.dateTime = now.toISOString();
  time.textContent = now.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  row.dataset.source = source;
  const category = document.createElement("small");
  category.className = "event-source";
  category.textContent = source;
  const content = document.createElement("span");
  content.className = "event-message";
  content.textContent = message;
  row.append(time, category, content);
  events.prepend(row);
  if (events.children.length > 40) events.lastChild.remove();
  const count = events.children.length;
  byId("event-count").textContent =
    count + (count === 1 ? " event" : " events");
}
new MutationObserver(() => {
  const status = state.textContent;
  state.closest(".runtime").dataset.state = status;
  byId("terminal-empty").hidden = status === "Ready";
  if (status === "Stopped") setTerminal("Disconnected");
  recordWorkspaceEvent("Runtime", "Runtime " + status.toLowerCase());
}).observe(state, { childList: true });
new MutationObserver(() => {
  if (notice.textContent) recordWorkspaceEvent("Workspace", notice.textContent);
}).observe(notice, { childList: true });
for (const tile of document.querySelectorAll("[data-client]")) {
  tile.onclick = () => {
    if (!agent.disabled) {
      agent.value = tile.dataset.client;
      agent.dispatchEvent(new Event("change"));
    }
  };
}
function syncClients() {
  for (const button of document.querySelectorAll("[data-client]")) {
    button.disabled = agent.disabled;
    button.setAttribute(
      "aria-pressed",
      String(agent.value === button.dataset.client),
    );
  }
}
agent.addEventListener("change", syncClients);
new MutationObserver(syncClients).observe(agent, {
  attributes: true,
  attributeFilter: ["disabled"],
});
syncClients();
export function setTerminal(name) {
  byId("terminal-name").textContent = name;
}
export function recordCall(ms) {
  byId("calls").textContent = String(++calls);
  byId("latency").textContent =
    ms >= 1000 ? (ms / 1000).toFixed(2) + " s" : Math.round(ms) + " ms";
}

initCommands();
