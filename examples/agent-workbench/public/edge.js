export async function disksForBoot() {
  const release = document.querySelector("meta[name=rvm-release]")?.content;
  if (!release)
    return {
      debian: "/images/debian.erofs",
      tools: "/images/tools.erofs",
      delivery: "Local disk images",
    };
  const res = await fetch(release);
  if (!res.ok) throw Error("Release manifest unavailable");
  const cfg = await res.json(),
    direct = new URLSearchParams(location.search).get("delivery") === "direct";
  let accelerated = false;
  if (!direct && navigator.serviceWorker) {
    try {
      const script = new URL("./acceleration.js", import.meta.url);
      script.searchParams.set("release", release);
      const registration = await navigator.serviceWorker.register(script, {
        scope: "/",
      });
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
      const controller = navigator.serviceWorker.controller;
      accelerated =
        !!controller &&
        controller === registration.active &&
        controller.scriptURL === script.href;
    } catch {
      /* Unaccelerated reads use the same immutable images. */
    }
  }
  const suffix = accelerated ? "" : "?direct=1";
  return {
    debian: cfg.disks.debian.url + suffix,
    tools: cfg.disks.tools.url + suffix,
    delivery: accelerated ? "Packed reads available" : "Direct range reads",
  };
}
