import { serveGuestPackages } from "./guest-package-server.mjs";
import { handleLinuxMcp } from "./cloudflare/embedded-linux.mjs";
import { frameAncestors } from "./cloudflare/plugin-frame.mjs";
import express from "express";
import { fileURLToPath } from "node:url";

const app = express();
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
app.all(
  "/mcp",
  express.raw({ type: () => true, limit: "64kb" }),
  async (req, res) => {
    const host = req.hostname === "localhost" ? "localhost" : "127.0.0.1";
    const request = new Request(`http://${host}:${req.socket.localPort}/mcp`, {
      method: req.method,
      headers: req.headers,
      body: req.method === "POST" ? req.body : undefined,
    });
    const response = await handleLinuxMcp(request);
    res.status(response.status).set(Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  },
);
app.use((_req, res, next) => {
  res.set({
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  next();
});
app.use(
  "/images",
  express.static(here("./.cache/images"), {
    etag: false,
    setHeaders(res, _path, stat) {
      res.set("ETag", '"' + stat.size + "-" + stat.mtimeMs + '"');
      res.set("Cache-Control", "no-cache");
    },
  }),
);
for (const [route, dir] of Object.entries({
  kernel: "unkernel/dist",
  terminal: "@xterm/xterm",
  fit: "@xterm/addon-fit/lib",
  rvf: "@ruvector/rvf-wasm/pkg",
}))
  app.use("/" + route, express.static(here("./node_modules/" + dir)));
serveGuestPackages(app);
app.get("/chatgpt/workspace", (_req, res) => {
  res.set({
    "Content-Security-Policy": frameAncestors(true, process.env.EMBED_ORIGIN),
    "Cross-Origin-Resource-Policy": "cross-origin",
  });
  res.sendFile(here("./public/index.html"));
});
app.use(express.static(here("./public")));
const port = Number(process.env.PORT || 4173);
app.listen(port, "127.0.0.1", () =>
  console.log("RVM workbench on http://127.0.0.1:" + port),
);
