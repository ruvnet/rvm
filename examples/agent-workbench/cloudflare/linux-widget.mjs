// Static MCP App resource. Linux runs on the workbench origin in its own frame.
export default function renderLinuxWidget(swarm = false) {
  const title = swarm ? "Unkernel swarm" : "Linux terminal";
  const standalone = swarm ? "/?intent=swarm#swarm" : "/#terminal";
  const framePath = swarm
    ? "/chatgpt/workspace?intent=swarm#swarm"
    : "/chatgpt/workspace#terminal";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>RVM ${title}</title>
  <style>
    :root { color-scheme: light dark; --ink:#192621; --muted:#53645c; --line:#ccd6cf; --surface:#fbfcfa; --soft:#eaf0ea; --accent:#164f39; --cta:#fff; }
    @media(prefers-color-scheme:dark) { :root { --ink:#e8f1eb; --muted:#a5b9ac; --line:#344b3e; --surface:#171f1a; --soft:#23352a; --accent:#a7e9ba; --cta:#12271a; } }
    * { box-sizing:border-box; } body { margin:0; font:15px/1.45 system-ui,sans-serif; color:var(--ink); background:transparent; }
    main { overflow:hidden; border:1px solid var(--line); background:var(--surface); border-radius:16px; }
    header { padding:18px; display:flex; align-items:center; gap:12px; flex-wrap:wrap; }
    .icon { font:700 19px/1 ui-monospace,monospace; color:var(--accent); border:1px solid var(--line); background:var(--soft); border-radius:10px; padding:11px 8px; }
    h1 { font-size:19px; line-height:1.2; margin:0; letter-spacing:-.025em; } .platform { font-size:13px; color:var(--muted); margin-top:3px; }
    #status { margin:0; color:var(--muted); } .intro { padding:0 18px 18px; }
    .actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:14px; }
    button,a { display:inline-flex; align-items:center; justify-content:center; min-height:40px; padding:7px 12px; line-height:1.3; font-family:inherit; border-radius:8px; cursor:pointer; }
    button { font-size:14px; font-weight:600; border:1px solid var(--accent); background:var(--accent); color:var(--cta); }
    a { font-size:14px; font-weight:600; text-decoration:underline; text-underline-offset:3px; color:var(--ink); }
    button:focus-visible,a:focus-visible { outline:3px solid var(--accent); outline-offset:2px; }
    iframe { border:0; border-top:1px solid var(--line); width:100%; height:560px; display:block; background:var(--surface); }
    [hidden] { display:none !important; } #end-session { color:var(--ink); border-color:var(--line); background:var(--soft); }
    @media(max-width:360px) { header { padding:14px; } .intro { padding:0 14px 14px; } iframe { height:490px; } }
  </style>
</head>
<body>
<main>
  <header><span class="icon" aria-hidden="true">&gt;_</span><div><h1>${title}</h1><div class="platform">${swarm ? "Three ARM64 guests · WireGuard · MetaHarness" : "Debian · ARM64 · RVM"}</div></div></header>
  <div class="intro"><p id="status" role="status">${swarm ? "Manage three Linux guests and follow a search over WireGuard." : "Start a Linux shell in this conversation. The guest runs in your browser."}</p>
    <div class="actions">
      <button type="button" id="open-inline">${swarm ? "Start swarm" : "Open terminal"}</button>
      <button type="button" id="end-session" hidden>Close workspace</button>
      <a id="open-workbench" href="https://rvm-agent-workbench.ruv.workers.dev${standalone}" target="_blank" rel="noopener noreferrer">Open in browser</a>
    </div>
  </div>
  <div id="screen"></div>
</main>
<script>
(() => {
  const swarm = ${swarm};
  const screen = document.querySelector("#screen");
  const open = document.querySelector("#open-inline");
  const close = document.querySelector("#end-session");
  const external = document.querySelector("#open-workbench");
  const status = document.querySelector("#status");
  const appOrigin = new URL(external.href).origin;
  let frame, bootTimeout, bridgeOrigin, bridgeReady = false, canOpenLinks = false;
  let lastHeight = -1, forceAnchor = false, linkRequest = 0, linkTimer, nextId = 2;
  let launchRequested = false, autoLaunchUsed = false, tornDown = false;
  let inView = typeof IntersectionObserver !== "function";
  function send(message) {
    if (parent !== window) parent.postMessage({jsonrpc:"2.0", ...message}, bridgeOrigin && bridgeOrigin !== "null" ? bridgeOrigin : "*");
  }
  function maybeOpen() {
    if (launchRequested && !autoLaunchUsed && !tornDown && inView && !document.hidden) start(false);
  }
  function acceptOutput(output) {
    if (parent === window || tornDown || !output) return;
    // Previously saved swarm results point to Terminal. They may open the same
    // fixed swarm action. Never navigate the frame to a URL from a tool result.
    const previousSwarmLink = swarm && output.workspaceUrl === appOrigin + "/?intent=swarm#terminal";
    if ((output.workspaceUrl !== external.href && !previousSwarmLink) ||
        output.distribution !== "Debian" || output.architecture !== "arm64" ||
        output.intent !== (swarm ? "swarm" : undefined)) return;
    launchRequested = true;
    maybeOpen();
  }
  const visibility = inView ? undefined : new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0;
    maybeOpen();
  });
  visibility?.observe(document.querySelector("main"));
  document.addEventListener("visibilitychange", maybeOpen);
  function resized() {
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (bridgeReady && height !== lastHeight) {
      lastHeight = height;
      send({method:"ui/notifications/size-changed", params:{height}});
    }
  }
  function nativeLink() {
    clearTimeout(linkTimer);
    linkRequest = 0;
    forceAnchor = true;
    status.textContent = "Select Open in browser to follow the workspace link.";
  }
  window.addEventListener("message", (event) => {
    const message = event.data;
    if (!message || typeof message !== "object") return;
    if (frame && event.source === frame.contentWindow && event.origin === appOrigin &&
        message.type === "rvm:swarm-state" && swarm) {
      if (message.state === "Starting") status.textContent = "Leader ready. Starting two workers and verifying a search…";
      if (message.state === "Verified") status.textContent = "Swarm verified. Inspect the flow and search receipts below.";
      if (message.state === "Failed") status.textContent = "Swarm verification did not finish. See the swarm status below.";
      return;
    }
    if (frame && event.source === frame.contentWindow && event.origin === appOrigin &&
        message.type === "rvm:workspace-state") {
      if (message.state === "Ready" || message.state === "Stopped") {
        clearTimeout(bootTimeout);
        status.textContent = message.state === "Ready" ? (swarm ? "Leader ready. Starting swarm…" : "Guest running. Enter commands in the terminal below.") :
          "Guest stopped. See Runtime diagnostics below or open the workbench in a browser tab.";
      } else if (message.state === "Booting") {
        status.textContent = "Starting Debian…";
      }
      return;
    }
    if (event.source !== parent || parent === window || message.jsonrpc !== "2.0" ||
        (bridgeOrigin && event.origin !== bridgeOrigin)) return;
    if (message.id === 1 && !bridgeReady && message.result && !message.method) {
      bridgeOrigin = event.origin;
      bridgeReady = true;
      canOpenLinks = !!message.result.hostCapabilities?.openLinks;
      send({method:"ui/notifications/initialized", params:{}});
      resized();
    } else if (bridgeReady && message.method === "ui/notifications/tool-result" &&
               message.id === undefined && !message.params?.isError) {
      acceptOutput(message.params?.structuredContent);
    } else if (linkRequest && message.id === linkRequest && !message.method) {
      if (message.error || message.result?.isError) nativeLink();
      else { clearTimeout(linkTimer); linkRequest = 0; }
    } else if (message.method === "ui/resource-teardown" && message.id != null) {
      tornDown = true;
      end();
      send({id:message.id, result:{}});
    }
  });
  new ResizeObserver(resized).observe(document.body);
  send({id:1, method:"ui/initialize", params:{appInfo:{name:"RVM Linux Terminal",version:"1.0.0"},
    appCapabilities:{}, protocolVersion:"2026-01-26"}});
  window.addEventListener("openai:set_globals", (event) => {
    if (window.openai) acceptOutput(event.detail?.globals?.toolOutput ?? window.openai.toolOutput);
  });
  acceptOutput(window.openai?.toolOutput);
  function end() {
    autoLaunchUsed = true;
    launchRequested = false;
    visibility?.disconnect();
    clearTimeout(bootTimeout);
    frame?.remove();
    frame = undefined;
    close.hidden = true;
    open.hidden = false;
    status.textContent = swarm ? "Workspace closed. Start a fresh swarm when ready." : "Workspace closed. Open the terminal to start a fresh guest.";
  }
  close.onclick = () => { end(); open.focus(); };
  open.onclick = () => start(true);
  function start(manual) {
    if (frame || tornDown) return;
    autoLaunchUsed = true;
    visibility?.disconnect();
    frame = document.createElement("iframe");
    frame.id = "workbench-frame";
    frame.title = ${JSON.stringify(swarm ? "Unkernel swarm workspace" : "RVM Linux agent workspace")};
    frame.allow = "cross-origin-isolated";
    frame.src = appOrigin + ${JSON.stringify(framePath)};
    screen.append(frame);
    open.hidden = true;
    close.hidden = false;
    if (manual) close.focus();
    status.textContent = "Opening the Debian guest…";
    bootTimeout = setTimeout(() => {
      status.textContent = "Still waiting for the guest. If the terminal is unavailable here, choose Open in browser.";
    }, 25000);
  }
  external.onclick = (event) => {
    if (forceAnchor || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (bridgeReady && canOpenLinks) {
      event.preventDefault();
      if (linkRequest) return;
      linkRequest = nextId++;
      send({id:linkRequest, method:"ui/open-link", params:{url:external.href}});
      linkTimer = setTimeout(nativeLink, 4000);
    } else if (typeof window.openai?.openExternal === "function") {
      event.preventDefault();
      try { Promise.resolve(window.openai.openExternal({href:external.href, redirectUrl:false})).catch(nativeLink); }
      catch { nativeLink(); }
    }
  };
})();
</script>
</body></html>`;
}
