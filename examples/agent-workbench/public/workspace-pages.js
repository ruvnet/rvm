const pages = {
  agents: {
    title: "Agents",
    description:
      "Launch a coding client, inspect its installation, and verify its Ruflo connection.",
    cards: ["agents", "tools"],
  },
  swarm: {
    title: "Swarm",
    description:
      "Manage the Linux kernels and follow a search from dispatch to verified result.",
    cards: [],
  },
  terminal: {
    title: "Terminal",
    description:
      "Run tools in concurrent shells or connect two guest network namespaces with WireGuard.",
    cards: ["console"],
  },
  memory: {
    title: "Memory",
    description:
      "Move RVF stores between Debian and this device, then verify their contents.",
    cards: ["memory"],
  },
  activity: {
    title: "Activity",
    description:
      "Inspect the latest 40 session events and export a filtered record.",
    cards: ["activity"],
  },
  network: {
    title: "Network",
    description:
      "Configure a relay before boot and inspect the running guest’s interfaces and routes.",
    cards: ["network"],
  },
};

export function initWorkspacePages(onView) {
  const get = (id) => document.getElementById(id);
  const nav = [...document.querySelectorAll("nav a")],
    tabs = [...document.querySelectorAll(".workspace-tabs button")];
  const title = document.querySelector(".heading h1"),
    subtitle = document.querySelector(".heading p");
  const homeTitle = title.textContent,
    homeDescription = subtitle.textContent;
  const jump = get("workspace-jump");
  for (const link of nav)
    jump.add(new Option(link.textContent.trim(), link.hash.slice(1)));
  jump.add(new Option("Code editor", "editor"));
  jump.add(new Option("Changes", "changes"));
  jump.hidden = false;
  jump.onchange = () => navigate(jump.value);
  const placeholders = new Map();
  for (const { cards } of Object.values(pages)) {
    for (const name of cards) {
      const slot = document.createComment(name);
      get(name).before(slot);
      placeholders.set(name, slot);
    }
  }
  let previous;
  function showLocation() {
    let id = location.hash.slice(1);
    if (id === "console") id = "terminal";
    const dedicated = Object.hasOwn(pages, id);
    if (!dedicated && id !== "editor" && id !== "changes") id = "operations";
    if (previous && previous !== id && Object.hasOwn(pages, previous)) {
      for (const name of pages[previous].cards)
        placeholders.get(name).after(get(name));
    }
    if (dedicated && previous !== id) {
      const target = get("page-" + id).querySelector(".page-primary");
      for (const card of pages[id].cards) target.append(get(card));
    }
    previous = id;
    for (const name of Object.keys(pages))
      get("page-" + name).hidden = name !== id;
    const activeTab = tabs.find((t) => t.id === "tab-" + id);
    for (const t of tabs) {
      const panel = t.getAttribute("aria-controls");
      const selected = t === activeTab;
      t.setAttribute("aria-selected", String(selected));
      t.tabIndex = selected || (!activeTab && panel === "operations") ? 0 : -1;
      get(panel).hidden = !selected;
    }
    for (const link of nav) {
      if (link.hash === "#" + (id === "operations" ? "overview" : id))
        link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    const label =
      pages[id]?.title ||
      { operations: "Overview", editor: "Code editor", changes: "Changes" }[id];
    jump.value = id === "operations" ? "overview" : id;
    document.querySelector(".crumb b").textContent = label;
    title.textContent = dedicated ? label : homeTitle;
    subtitle.textContent = dedicated ? pages[id].description : homeDescription;
    document.title = label + " · RVM Studio";
    onView(id);
  }
  function navigate(id) {
    const hash = "#" + (id === "operations" ? "overview" : id);
    if (location.hash !== hash) history.pushState(null, "", hash);
    showLocation();
    window.scrollTo(0, 0);
  }
  for (const a of nav)
    a.addEventListener("click", (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
        return;
      event.preventDefault();
      navigate(a.hash.slice(1));
    });
  window.addEventListener("hashchange", () => {
    showLocation();
    window.scrollTo(0, 0);
  });
  return { navigate, showLocation };
}
