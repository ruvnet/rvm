import { serveGuestPackages } from "./guest-package-server.mjs";
import express from "express";
import { fileURLToPath } from "node:url";
import { embedParent, bridgeParentsJson } from "./embed-origin.mjs";

const app = express();
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
app.use((_req, res, next) => {
  res.set({
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  next();
});
// Same framing rule as the Worker: only EMBED_ORIGIN may frame the HTML pages.
const parent = embedParent(process.env.EMBED_ORIGIN);
// Set when the response headers are written, on every text/html response, so
// no URL spelling (case, encoding, // or static fallbacks) can skip the policy.
app.use((_req, res, next) => {
  const writeHead = res.writeHead;
  res.writeHead = function (...args) {
    if (/^text\/html/i.test(String(res.getHeader("Content-Type") || ""))) {
      res.setHeader(
        "Content-Security-Policy",
        "frame-ancestors 'self'" + (parent ? " " + parent : ""),
      );
      if (parent) res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    }
    return writeHead.apply(this, args);
  };
  next();
});
// Who may talk to the bridge: the direct parent only (see embed-origin.mjs).
const parents = bridgeParentsJson(
  process.env.EMBED_ORIGIN,
  process.env.BRIDGE_PARENT,
);
app.get("/bridge-parents.json", (_req, res) =>
  res.set("Cache-Control", "no-store").type("application/json").send(parents),
);
app.get("/bridge", (_req, res) => res.sendFile(here("./public/bridge.html")));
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
app.use(express.static(here("./public")));
const port = Number(process.env.PORT || 4173);
app.listen(port, "127.0.0.1", () =>
  console.log("RVM workbench on http://127.0.0.1:" + port),
);
