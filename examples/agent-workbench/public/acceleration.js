// Each manifest pins the exact backing images and packs by SHA-256.
const release = new URL(self.location.href).searchParams.get("release");
let config;
const decoded = new Map();
const retained = new Map();
let retainedBytes = 0;
function touch(pack, size) {
  if (retained.delete(pack)) retainedBytes -= size;
  retained.set(pack, size);
  retainedBytes += size;
  while (retainedBytes > 192 * 1024 ** 2 && retained.size > 1) {
    const [old, bytes] = retained.entries().next().value;
    retained.delete(old);
    decoded.delete(old);
    retainedBytes -= bytes;
  }
}
self.addEventListener("install", (e) => e.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
async function responseFor(request) {
  try {
    config ??= fetch(release)
      .then(async (r) => {
        if (!r.ok) throw Error("Manifest unavailable");
        return r.json();
      })
      .catch((e) => {
        config = undefined;
        throw e;
      });
    const cfg = await config,
      path = new URL(request.url).pathname;
    const disk = Object.values(cfg.disks).find((d) => d.url === path);
    const m = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("Range") || "");
    if (
      disk &&
      m &&
      (!request.headers.has("If-Range") ||
        request.headers.get("If-Range") === disk.etag)
    ) {
      const start = Number(m[1]),
        end = Math.min(Number(m[2]) + 1, disk.size);
      const extent = disk.extents.find(([s, e]) => s <= start && end <= e);
      if (extent && end > start) {
        const [s, , offset, pack] = extent;
        if (!decoded.has(pack))
          decoded.set(
            pack,
            fetch(pack)
              .then(async (r) => {
                if (!r.ok) throw Error("Pack unavailable");
                const bytes = await new Response(
                  r.body.pipeThrough(new DecompressionStream("gzip")),
                ).arrayBuffer();
                if (bytes.byteLength !== cfg.packs[pack])
                  throw Error("Pack length mismatch");
                return bytes;
              })
              .catch((e) => {
                decoded.delete(pack);
                throw e;
              }),
          );
        const bytes = await decoded.get(pack);
        touch(pack, bytes.byteLength);
        return new Response(
          new Uint8Array(bytes, offset + start - s, end - start),
          {
            status: 206,
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Range":
                "bytes " + start + "-" + (end - 1) + "/" + disk.size,
              "Content-Length": String(end - start),
              "Accept-Ranges": "bytes",
              ETag: disk.etag,
              "Cross-Origin-Resource-Policy": "same-origin",
            },
          },
        );
      }
    }
  } catch {
    /* Retry from R2 whenever the optional accelerator is unavailable. */
  }
  return fetch(request);
}
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (
    e.request.method === "GET" &&
    url.origin === self.location.origin &&
    /^\/images\/[a-f0-9]{64}\//.test(url.pathname) &&
    !url.searchParams.has("direct") &&
    e.request.headers.has("Range")
  )
    e.respondWith(responseFor(e.request));
});
