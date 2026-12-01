import express from "express";
import { fileURLToPath } from "node:url";
import { embedParent } from "./embed-origin.mjs";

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
const pages = new Set(["/", "/index.html", "/bridge", "/bridge.html"]);
app.use((req, res, next) => {
  // Express matches routes case-insensitively, so the lookup must too.
  const path = req.path.toLowerCase().replace(/\/+$/, "") || "/";
  if (pages.has(path)) {
    res.set(
      "Content-Security-Policy",
      "frame-ancestors 'self'" + (parent ? " " + parent : ""),
    );
    if (parent) res.set("Cross-Origin-Resource-Policy", "cross-origin");
  }
  next();
});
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
app.use(express.static(here("./public")));
const port = Number(process.env.PORT || 4173);
app.listen(port, "127.0.0.1", () =>
  console.log("RVM workbench on http://127.0.0.1:" + port),
);
