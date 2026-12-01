import assets from "./assets.json";
import { bridgeAssets } from "./bridge-release.mjs";
import { handleLinuxMcp } from "./embedded-linux.mjs";
import { frameAncestors } from "./plugin-frame.mjs";
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};
const types = {
  html: "text/html; charset=utf-8",
  js: "application/javascript",
  mjs: "application/javascript",
  css: "text/css",
  wasm: "application/wasm",
  json: "application/json",
  gz: "application/gzip",
};
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  return start >= 0 && start <= end
    ? { offset: start, length: end - start + 1 }
    : null;
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp" || url.pathname === "/mcp/")
      return handleLinuxMcp(request);
    const pluginFrame = url.pathname === "/chatgpt/workspace";
    if (!["GET", "HEAD"].includes(request.method))
      return new Response(null, {
        status: 405,
        headers: { Allow: "GET, HEAD", ...isolation },
      });
    if (url.pathname === "/swarm" || url.pathname === "/swarm/") {
      url.pathname = "/";
      url.searchParams.set("view", "swarm");
      url.hash = "swarm";
      return Response.redirect(url.toString(), 302);
    }
    const path =
      url.pathname === "/" || pluginFrame
        ? "/index.html"
        : url.pathname === "/embed"
          ? "/embed.html"
          : url.pathname === "/bridge" ? "/bridge.html"
          : url.pathname === "/copilot" ? "/copilot.html" : url.pathname;
    const pinned = /^\/ui\/([0-9a-f]{64})(\/.+)$/.exec(path);
    let manifest = assets,
      route = path;
    if (pinned) {
      route = pinned[2];
      if (!Object.hasOwn(assets, "/ui/" + pinned[1] + ".json")) {
        // Historical tabs resolve only files published in their own release.
        const index = await env.BUCKET.get(
          "ui-releases/" + pinned[1] + ".json",
        );
        if (!index)
          return new Response("Release unavailable", {
            status: 404,
            headers: isolation,
          });
        manifest = await index.json();
      } else if (
        route.endsWith(".html") ||
        /^\/(?:images|hot|ui)\//.test(route)
      ) {
        return new Response("Not found", { status: 404, headers: isolation });
      }
    }
    const asset = Object.hasOwn(manifest, route) ? manifest[route] :
      !pinned && Object.hasOwn(bridgeAssets, route) ? bridgeAssets[route] : null;
    if (!asset)
      return new Response("Not found", { status: 404, headers: isolation });
    const [digest, size, source] = asset;
    const tag = '"' + digest + '"',
      headers = new Headers(isolation);
    if (path.endsWith(".html")) {
      headers.set(
        "Content-Security-Policy",
        frameAncestors(pluginFrame, env.EMBED_ORIGIN),
      );
      if (pluginFrame || env.EMBED_ORIGIN)
        headers.set("Cross-Origin-Resource-Policy", "cross-origin");
    }
    if (route === "/acceleration.js")
      headers.set("Service-Worker-Allowed", "/");
    headers.set("ETag", tag);
    headers.set("Accept-Ranges", "bytes");
    headers.set(
      "Content-Type",
      types[path.split(".").pop()] || "application/octet-stream",
    );
    headers.set(
      "Cache-Control",
      pinned || path.startsWith("/hot/")
        ? "public,max-age=31536000,immutable"
        : "public,max-age=0,must-revalidate",
    );
    if (request.headers.get("If-None-Match") === tag)
      return new Response(null, { status: 304, headers });
    const rangeHeader = request.headers.get("Range");
    const useRange =
      rangeHeader &&
      (!request.headers.has("If-Range") ||
        request.headers.get("If-Range") === tag);
    const range = useRange ? parseRange(rangeHeader, size) : null;
    if (useRange && !range) {
      headers.set("Content-Range", "bytes */" + size);
      return new Response(null, { status: 416, headers });
    }
    const length = range?.length ?? size;
    headers.set("Content-Length", String(length));
    if (range)
      headers.set(
        "Content-Range",
        "bytes " +
          range.offset +
          "-" +
          (range.offset + length - 1) +
          "/" +
          size,
      );
    const init = { status: range ? 206 : 200, headers };
    if (request.method === "HEAD") return new Response(null, init);
    // Cache completed immutable representations under a private synthetic key.
    const cacheKey = new Request(
      url.origin +
        "/__edge_cache/" +
        digest +
        "/" +
        (range ? range.offset + "-" + length : "full"),
    );
    const cacheable = length <= 16 * 1024 * 1024;
    const cached = cacheable ? await caches.default.match(cacheKey) : null;
    if (cached) return new Response(cached.body, init);
    let obj = await env.BUCKET.get(
      "objects/" + digest,
      range ? { range } : undefined,
    );
    if (!obj && source && route.startsWith("/guest-packages/")) {
      // Only URLs from a release manifest are fetched. R2 verifies the expected
      // SHA256 before the object becomes visible, including during a racing fill.
      try {
        const upstream = await fetch(source);
        if (!upstream.ok) throw Error("Package fetch failed");
        const bytes = await upstream.arrayBuffer();
        if (bytes.byteLength !== size) throw Error("Package size mismatch");
        await env.BUCKET.put("objects/" + digest, bytes, { sha256: digest });
        obj = {
          body: range
            ? bytes.slice(range.offset, range.offset + length)
            : bytes,
        };
      } catch {
        return new Response("Verified guest package unavailable", {
          status: 503,
          headers: isolation,
        });
      }
    }
    if (!obj)
      return new Response("Object unavailable", {
        status: 503,
        headers: isolation,
      });
    const response = new Response(obj.body, init);
    if (cacheable) {
      const copy = response.clone();
      ctx.waitUntil(
        caches.default.put(
          cacheKey,
          new Response(copy.body, {
            headers: {
              "Cache-Control": "public,max-age=604800",
              "Content-Length": String(length),
            },
          }),
        ),
      );
    }
    return response;
  },
};
