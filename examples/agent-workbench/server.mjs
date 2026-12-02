import { dashboardPreviewPolicy } from "./dashboard-preview-policy.mjs";
import { serveGuestPackages } from "./guest-package-server.mjs";
import express from "express";
import { fileURLToPath } from "node:url";

const app = express();
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const previewParent = process.env.RVM_DASHBOARD_PREVIEW_PARENT;
if (previewParent) {
  const url = new URL(previewParent);
  if (url.origin !== previewParent || url.protocol !== "http:" ||
      !["127.0.0.1", "localhost"].includes(url.hostname) || !url.port) {
    throw Error("A loopback origin with a port is required for dashboard preview");
  }
}
app.use((req, res, next) => {
  res.set({
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  if (req.path === "/dashboard-preview.html") {
    res.set("Content-Security-Policy", dashboardPreviewPolicy(previewParent));
    if (previewParent) res.set("Cross-Origin-Resource-Policy", "cross-origin");
  }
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
app.use(express.static(here("./public")));
const port = Number(process.env.PORT || 4173);
app.listen(port, "127.0.0.1", () =>
  console.log("RVM workbench on http://127.0.0.1:" + port),
);
