import { test, expect } from "@playwright/test";

const release = "/hot/" + "b".repeat(64) + ".json";
const disks = {
  debian: { url: "/images/debian.erofs" },
  tools: { url: "/images/tools.erofs" },
};

async function attachRelease(page) {
  await page.evaluate((release) => {
    const tag = document.createElement("meta");
    tag.name = "rvm-release";
    tag.content = release;
    document.head.append(tag);
  }, release);
}

test("a stalled optional registration still boots the real Debian shell", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.serviceWorker, "register", {
      value: () => new Promise(() => {}),
    });
  });
  await page.route("**" + release, (route) => route.fulfill({ json: { disks } }));
  await page.goto("/");
  await attachRelease(page);
  await page.locator("#boot").click();
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await expect(page.locator("[data-health=delivery]")).toHaveText("Direct range reads");
  const input = page.locator("#terminal .xterm-helper-textarea");
  await input.focus();
  await page.keyboard.type("cat /etc/debian_version");
  await page.keyboard.press("Enter");
  await expect(page.locator("#terminal .xterm-accessibility-tree")).toContainText(/13\.\d+/);
});

test("concurrent direct boots share a pinned manifest and retry after failure", async ({ page }) => {
  let requests = 0;
  await page.route("**" + release, (route) => {
    requests++;
    return requests === 1 ? route.fulfill({ status: 503 }) : route.fulfill({ json: { disks } });
  });
  await page.goto("/?delivery=direct");
  await attachRelease(page);
  const result = await page.evaluate(async () => {
    const { disksForBoot } = await import("./edge.js");
    const failed = await Promise.allSettled([disksForBoot(), disksForBoot()]);
    const retried = await Promise.all([disksForBoot(), disksForBoot()]);
    return { failed: failed.map((r) => r.status), retried, later: await disksForBoot() };
  });
  expect(requests).toBe(2);
  expect(result.failed).toEqual(["rejected", "rejected"]);
  expect(result.retried).toEqual([result.later, result.later]);
  expect(result.later.tools).toBe(disks.tools.url + "?direct=1");
});

test("a newly activated accelerator and its next warm boot select packed reads", async ({ page }) => {
  await page.route("**" + release, (route) => route.fulfill({ json: { disks } }));
  await page.goto("/");
  await attachRelease(page);
  const result = await page.evaluate(async () => {
    const { disksForBoot } = await import("./edge.js");
    // Prime the actual browser worker so the warm selection is deterministic on slow CI.
    const script = new URL("./acceleration.js", location.href);
    script.searchParams.set("release", document.querySelector("meta[name=rvm-release]").content);
    const first = await disksForBoot();
    if (navigator.serviceWorker.controller?.scriptURL !== script.href)
      await new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }));
    let calls = 0;
    Object.defineProperty(navigator.serviceWorker, "register", { value: () => { calls++; throw Error("unexpected registration"); } });
    return { first, warm: await disksForBoot(), calls };
  });
  expect(result.first.delivery).toMatch(/Packed reads available|Direct range reads/);
  expect(result.calls).toBe(0);
  expect(result.warm).toEqual({ debian: disks.debian.url, tools: disks.tools.url, delivery: "Packed reads available" });
});

test("a different release's controller cannot enable packed reads", async ({ page }) => {
  await page.route("**" + release, (route) => route.fulfill({ json: { disks } }));
  await page.goto("/");
  await attachRelease(page);
  const delivery = await page.evaluate(async () => {
    const swapped = new EventTarget();
    swapped.controller = { scriptURL: location.origin + "/acceleration.js?release=other" };
    swapped.register = async () => {
      swapped.dispatchEvent(new Event("controllerchange"));
      return { active: swapped.controller };
    };
    Object.defineProperty(navigator, "serviceWorker", { value: swapped });
    const { disksForBoot } = await import("./edge.js");
    return (await disksForBoot()).delivery;
  });
  expect(delivery).toBe("Direct range reads");
});
