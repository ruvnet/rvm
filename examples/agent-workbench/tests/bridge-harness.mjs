// Minimal cross-origin parent for the rvm.guest.v1 bridge tests. Like a real
// embedder it is cross-origin isolated, and it frames the bridge with
// allow="cross-origin-isolated". A sibling page on a third origin plays a
// hostile window that tries to drive the bridge frame.
import http from "node:http";

const BASE_PORT = Number(process.env.E2E_PORT || 4173);
export const PARENT_PORT = BASE_PORT + 1;
export const ROGUE_PORT = BASE_PORT + 2;
export const PARENT_ORIGIN = "http://127.0.0.1:" + PARENT_PORT;
export const ROGUE_ORIGIN = "http://127.0.0.1:" + ROGUE_PORT;
export const CHILD_ORIGIN = "http://127.0.0.1:" + BASE_PORT;

const isolation = {
  "Content-Type": "text/html; charset=utf-8",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "cross-origin",
};

const parentPage = (child) => `<!doctype html><title>parent</title>
<iframe id="bridge" allow="cross-origin-isolated" style="width:800px;height:400px"></iframe>
<script>
const CHILD = ${JSON.stringify(child)};
const frame = document.getElementById("bridge");
frame.src = CHILD + "/bridge" + location.search;
const decoder = new TextDecoder();
window.events = [];
window.text = "";
window.binaryChunks = 0;
window.bytes = 0;
window.rejected = 0;
addEventListener("message", (e) => {
  if (e.source !== frame.contentWindow || e.origin !== CHILD) {
    window.rejected++;
    return;
  }
  const m = e.data;
  if (m.type === "output") {
    if (m.data instanceof ArrayBuffer) window.binaryChunks++;
    window.bytes += m.data.byteLength;
    window.text += decoder.decode(m.data, { stream: true });
  } else window.events.push(m);
});
window.send = (m) => frame.contentWindow.postMessage({ v: 1, ...m }, CHILD);
</script>`;

const roguePage = (target) => `<!doctype html><title>rogue</title>
<script>
// A sibling frame can reach the bridge window through the parent's frames list.
window.attack = () => {
  const victim = top.frames[0];
  victim.postMessage({ v: 1, type: "boot", cols: 80, rows: 24 }, "*");
  victim.postMessage({ v: 1, type: "input", data: "echo pwned\\n" }, "*");
};
</script>`;

// A page on the second allowed origin: /nested frames the first origin, which
// frames the guest (A frames B frames guest); /direct frames the guest itself.
const nestedPage = (child, parent) => `<!doctype html><title>A</title>
<iframe id="f" allow="cross-origin-isolated" style="width:800px;height:400px"></iframe>
<script>
window.got = [];
addEventListener("message", (e) => window.got.push(e.data));
const f = document.getElementById("f");
f.src = location.pathname === "/direct" ? ${JSON.stringify(child)} + "/bridge" : ${JSON.stringify(parent)} + "/";
window.probe = () => {
  for (const m of [{ type: "ping" }, { type: "boot", cols: 80, rows: 24 }])
    f.contentWindow.postMessage({ v: 1, ...m }, "*");
};
</script>`;

export function startNestedHarness(child) {
  const listen = (port, html) =>
    new Promise((resolve) => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, isolation);
        res.end(html(_req.url));
      });
      server.listen(port, "127.0.0.1", () => resolve(server));
    });
  return Promise.all([
    listen(PARENT_PORT, () => parentPage(child)),
    listen(ROGUE_PORT, () => nestedPage(child, PARENT_ORIGIN)),
  ]).then((servers) => ({
    close: () =>
      Promise.all(servers.map((s) => new Promise((r) => s.close(r)))),
  }));
}

export function startHarness(child = CHILD_ORIGIN) {
  const serve = (port, html) =>
    new Promise((resolve) => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, isolation);
        res.end(html);
      });
      server.listen(port, "127.0.0.1", () => resolve(server));
    });
  return Promise.all([
    serve(PARENT_PORT, parentPage(child)),
    serve(ROGUE_PORT, roguePage(child)),
  ]).then((servers) => ({
    close: () =>
      Promise.all(servers.map((s) => new Promise((r) => s.close(r)))),
  }));
}
