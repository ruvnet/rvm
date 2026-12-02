let pinnedManifest;

function readManifest(release) {
  if (pinnedManifest?.release === release) return pinnedManifest.promise;
  const promise = fetch(release).then(async (response) => {
    if (!response.ok) throw Error("Release manifest unavailable");
    return response.json();
  });
  // Only content-addressed manifests can be reused across guest boots.
  if (/^\/hot\/[a-f0-9]{64}\.json$/.test(release)) {
    pinnedManifest = { release, promise };
    promise.catch(() => {
      if (pinnedManifest?.promise === promise) pinnedManifest = undefined;
    });
  }
  return promise;
}

function packedReadsAvailable(release) {
  let workers;
  try {
    workers = navigator.serviceWorker;
  } catch {
    // Embedded pages may be denied service worker access.
    return false;
  }
  if (!workers) return false;
  const script = new URL("./acceleration.js", import.meta.url);
  script.searchParams.set("release", release);
  const matches = () => workers.controller?.scriptURL === script.href;
  if (matches()) return true;
  // A stalled registration must never hold up direct disk reads.
  return new Promise((resolve) => {
    const finish = (available) => {
      clearTimeout(timer);
      workers.removeEventListener("controllerchange", changed);
      resolve(available);
    };
    const changed = () => {
      if (matches()) finish(true);
    };
    const timer = setTimeout(() => finish(matches()), 1200);
    workers.addEventListener("controllerchange", changed);
    try {
      workers.register(script, { scope: "/" }).then(changed, () => finish(false));
    } catch {
      finish(false);
    }
  });
}

export async function disksForBoot() {
  const release = document.querySelector("meta[name=rvm-release]")?.content;
  if (!release)
    return {
      debian: "/images/debian.erofs",
      tools: "/images/tools.erofs",
      delivery: "Local disk images",
    };
  const direct = new URLSearchParams(location.search).get("delivery") === "direct";
  const [cfg, accelerated] = await Promise.all([
    readManifest(release),
    !direct && packedReadsAvailable(release),
  ]);
  const suffix = accelerated ? "" : "?direct=1";
  return {
    debian: cfg.disks.debian.url + suffix,
    tools: cfg.disks.tools.url + suffix,
    delivery: accelerated ? "Packed reads available" : "Direct range reads",
  };
}
