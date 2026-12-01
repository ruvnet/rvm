export async function disksForBoot() {
  const release = document.querySelector("meta[name=rvm-release]")?.content;
  if (!release)
    return { debian: "/images/debian.erofs", tools: "/images/tools.erofs" };
  const res = await fetch(release);
  if (!res.ok) throw Error("Release manifest unavailable");
  const cfg = await res.json(),
    direct = new URLSearchParams(location.search).get("delivery") === "direct";
  if (!direct && navigator.serviceWorker) {
    try {
      await navigator.serviceWorker.register(
        "/acceleration.js?release=" + encodeURIComponent(release),
      );
      const active = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
      if (!active) throw Error("Service worker activation timed out");
      if (!navigator.serviceWorker.controller)
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            navigator.serviceWorker.removeEventListener(
              "controllerchange",
              done,
            );
            resolve();
          };
          const timer = setTimeout(done, 3000);
          navigator.serviceWorker.addEventListener("controllerchange", done, {
            once: true,
          });
        });
    } catch {
      /* Unaccelerated reads use the same immutable images. */
    }
  }
  const suffix = direct ? "?direct=1" : "";
  return {
    debian: cfg.disks.debian.url + suffix,
    tools: cfg.disks.tools.url + suffix,
  };
}
