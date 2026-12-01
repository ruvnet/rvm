import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  startHarness,
  startNestedHarness,
  PARENT_ORIGIN,
  ROGUE_ORIGIN,
  CHILD_ORIGIN,
} from "./bridge-harness.mjs";
import {
  parseCommand,
  parentOriginOf,
  parseParents,
  pinnedParentOf,
  loadParents,
  acceptsEvent,
  createRateLimiter,
} from "../public/bridge-protocol.js";

test.describe("rvm.guest.v1 message validation", () => {
  test("accepts exactly the contract and nothing else", () => {
    const ok = (m) => expect(parseCommand(m)).not.toBeNull();
    const bad = (m) => expect(parseCommand(m)).toBeNull();
    ok({ v: 1, type: "boot", cols: 80, rows: 24 });
    ok({ v: 1, type: "boot", cols: 80, rows: 24, net: "wss://x" });
    expect(
      parseCommand({ v: 1, type: "boot", cols: 80, rows: 24, net: "x" }),
    ).toEqual({
      type: "boot",
      cols: 80,
      rows: 24,
    });
    for (const a of ["shell", "claude", "codex", "copilot", "ruflo"])
      ok({ v: 1, type: "launch", agent: a });
    ok({ v: 1, type: "input", data: "x".repeat(65536) });
    ok({ v: 1, type: "resize", cols: 400, rows: 200 });
    ok({ v: 1, type: "stop" });
    ok({ v: 1, type: "ping" });
    bad(null);
    bad("boot");
    bad([]);
    bad({ type: "boot", cols: 80, rows: 24 });
    bad({ v: 2, type: "ping" });
    bad({ v: 1, type: "boot", cols: 19, rows: 24 });
    bad({ v: 1, type: "boot", cols: 401, rows: 24 });
    bad({ v: 1, type: "boot", cols: 80, rows: 4 });
    bad({ v: 1, type: "boot", cols: 80.5, rows: 24 });
    bad({ v: 1, type: "boot", cols: "80", rows: 24 });
    bad({ v: 1, type: "launch", agent: "bash" });
    bad({ v: 1, type: "launch", agent: "__proto__" });
    bad({ v: 1, type: "input", data: "x".repeat(65537) });
    bad({ v: 1, type: "input", data: "" });
    bad({ v: 1, type: "input", data: new Uint8Array(4) });
    bad({ v: 1, type: "eval", data: "1" });
  });
  test("rate limiter bounds input per window", () => {
    let t = 0;
    const allow = createRateLimiter(
      { messages: 3, chars: 100, windowMs: 1000 },
      () => t,
    );
    expect([allow(10), allow(10), allow(10), allow(10)]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(allow(10)).toBe(false);
    t = 1000;
    expect(allow(101)).toBe(false);
    expect(allow(100)).toBe(true);
  });
  test("acceptsEvent trusts only the direct parent at its exact origin", () => {
    const parent = {},
      grand = {};
    const win = { parent };
    const ok = (source, origin, allowed = "https://pro.example.com") =>
      acceptsEvent({ source, origin }, win, allowed);
    expect(ok(parent, "https://pro.example.com")).toBe(true);
    expect(ok(parent, "https://evil.example.com")).toBe(false);
    expect(ok(parent, "https://pro.example.com.evil.net")).toBe(false);
    expect(ok(parent, "http://pro.example.com")).toBe(false);
    expect(ok(parent, "null")).toBe(false);
    expect(ok(grand, "https://pro.example.com")).toBe(false);
    expect(ok({}, "https://pro.example.com")).toBe(false);
    expect(ok(parent, "https://pro.example.com", null)).toBe(false);
  });
  test("the bridge never posts to a wildcard origin or configures a network", async () => {
    for (const file of ["bridge.js", "bridge-protocol.js", "guest-boot.js"]) {
      const source = await readFile(
        new URL("../public/" + file, import.meta.url),
        "utf8",
      );
      expect(source, file).not.toMatch(/postMessage\([^)]*["'`]\*["'`]/);
    }
    const bridge = await readFile(
      new URL("../public/bridge.js", import.meta.url),
      "utf8",
    );
    expect(bridge).toContain('netUrl: ""');
    expect(bridge).not.toMatch(/wisp|wss:/i);
    expect(bridge).not.toMatch(/\beval\(|innerHTML|new Function/);
  });
  test("ack is validated", () => {
    expect(parseCommand({ v: 1, type: "ack", bytes: 65536 })).toEqual({
      type: "ack",
      bytes: 65536,
    });
    for (const bytes of [0, -1, 1.5, "9", 2 ** 31 + 1, undefined])
      expect(parseCommand({ v: 1, type: "ack", bytes })).toBeNull();
  });
  test("a window without a parent has no allowed origin", () => {
    const top = { location: {} };
    top.parent = top;
    expect(parentOriginOf(top)).toBeNull();
    expect(
      parentOriginOf({ parent: {}, location: { ancestorOrigins: [] } }),
    ).toBeNull();
    expect(
      parentOriginOf({ parent: {}, location: { ancestorOrigins: ["null"] } }),
    ).toBeNull();
    expect(
      parentOriginOf({
        parent: {},
        location: { ancestorOrigins: ["https://pro.cognitum.one"] },
      }),
    ).toBe("https://pro.cognitum.one");
  });
});

test.describe("bridge in a cross-origin parent", () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    "needs the local server's EMBED_ORIGIN",
  );
  test.describe.configure({ mode: "serial" });
  let harness, page;
  const events = () => page.evaluate(() => window.events);
  const state = (s, agent) =>
    expect
      .poll(
        async () =>
          (await events()).some(
            (e) =>
              e.type === "state" &&
              e.state === s &&
              (!agent || e.agent === agent),
          ),
        { timeout: 240000, message: "state " + s + " " + (agent || "") },
      )
      .toBe(true);
  const sent = (m) => page.evaluate((x) => window.send(x), m);
  const seen = (re, timeout = 120000) =>
    expect
      .poll(() => page.evaluate(() => window.text), { timeout })
      .toMatch(re);
  const mark = () => page.evaluate(() => (window.text = ""));

  test.beforeAll(async ({ browser }) => {
    harness = await startHarness();
    page = await (await browser.newContext()).newPage();
    page.on("pageerror", (e) => console.error(e));
    await page.goto(PARENT_ORIGIN + "/");
  });
  test.afterAll(async () => {
    await page?.context().close();
    await harness?.close();
  });

  test("hello reports an isolated, supported frame, and answers ping", async () => {
    await expect
      .poll(async () => (await events()).find((e) => e.type === "hello"), {
        timeout: 30000,
      })
      .toMatchObject({ v: 1, type: "hello", isolated: true, supported: true });
    await sent({ type: "ping" });
    await expect
      .poll(
        async () => (await events()).filter((e) => e.type === "hello").length,
      )
      .toBe(2);
  });

  test("a sibling window on another origin cannot drive the bridge", async () => {
    // The hostile frame sits beside the bridge inside the same parent.
    await page.evaluate((origin) => {
      const f = document.createElement("iframe");
      f.src = origin + "/";
      document.body.append(f);
    }, ROGUE_ORIGIN);
    const rogue = () =>
      page.frames().find((f) => f.url().startsWith(ROGUE_ORIGIN));
    await expect.poll(() => !!rogue()).toBe(true);
    await rogue().evaluate(() => window.attack());
    await page.waitForTimeout(3000);
    expect((await events()).filter((e) => e.type === "state")).toEqual([]);
    expect(await page.evaluate(() => window.text)).toBe("");
  });

  test("stop during boot is honoured and a later boot reaches ready", async () => {
    await sent({ type: "boot", cols: 80, rows: 24 });
    await state("booting");
    await sent({ type: "stop" });
    await state("stopped");
    await sent({ type: "boot", cols: 80, rows: 24 });
    // A boot while one is running is answered, not silently dropped.
    await sent({ type: "boot", cols: 80, rows: 24 });
    await expect
      .poll(async () =>
        (await events()).some((e) => e.detail?.startsWith("ignored boot")),
      )
      .toBe(true);
    await state("ready", "shell");
    const states = (await events())
      .filter((e) => e.type === "state" && !e.detail)
      .map((e) => e.state);
    expect(states.slice(0, 4)).toEqual([
      "booting",
      "stopped",
      "booting",
      "ready",
    ]);
    await sent({ type: "stop" });
    await expect
      .poll(
        async () =>
          (await events()).filter((e) => e.state === "stopped" && !e.detail)
            .length,
      )
      .toBe(2);
    await page.evaluate(() => (window.events.length = 0));
  });

  test("repeated boot and stop never stack guests", async () => {
    const live = new Set();
    let max = 0;
    page.on("worker", (w) => {
      live.add(w);
      max = Math.max(max, live.size);
      w.on("close", () => live.delete(w));
    });
    const lastState = async () =>
      (await events()).filter((e) => e.type === "state" && !e.detail).at(-1);
    // Calibrate: workers one healthy guest uses.
    await page.evaluate(() => (window.events.length = 0));
    await sent({ type: "boot", cols: 80, rows: 24 });
    await state("ready", "shell");
    const perGuest = max;
    expect(perGuest).toBeGreaterThan(0);
    await sent({ type: "stop" });
    await state("stopped");
    await expect.poll(() => live.size).toBe(0);
    max = 0;
    await page.evaluate(() => (window.events.length = 0));
    // Hammer: each cycle stops the guest while its boot is still creating it.
    for (let i = 0; i < 5; i++) {
      await sent({ type: "boot", cols: 80, rows: 24 });
      await sent({ type: "stop" });
    }
    await sent({ type: "boot", cols: 80, rows: 24 });
    await expect
      .poll(async () => (await lastState())?.state, { timeout: 240000 })
      .toBe("ready");
    expect(max).toBeLessThanOrEqual(perGuest);
    await sent({ type: "stop" });
    await expect
      .poll(async () => (await lastState())?.state, { timeout: 60000 })
      .toBe("stopped");
    await expect.poll(() => live.size).toBe(0);
    // Nothing may appear after the parent's last command.
    const quiet = (await events()).length;
    await page.waitForTimeout(3000);
    expect(await events()).toHaveLength(quiet);
    page.removeAllListeners("worker");
    await page.evaluate(() => (window.events.length = 0));
  });

  test("stop cancels a boot queued behind an abandoned one", async () => {
    const live = new Set();
    page.on("worker", (w) => {
      live.add(w);
      w.on("close", () => live.delete(w));
    });
    await page.evaluate(() => (window.events.length = 0));
    await sent({ type: "boot", cols: 80, rows: 24 });
    await sent({ type: "stop" });
    await sent({ type: "boot", cols: 80, rows: 24 }); // queued
    await sent({ type: "stop" }); // must cancel it
    // Wait well past the abandoned boot settling.
    await page.waitForTimeout(8000);
    const states = (await events())
      .filter((e) => e.type === "state")
      .map((e) => e.state + (e.detail ? "*" : ""));
    expect(states.filter((x) => x === "ready" || x === "error")).toEqual([]);
    expect(states.at(-1)).toMatch(/^stopped\*?$/);
    expect(states.filter((x) => x === "stopped")).toHaveLength(2);
    // The only "booting" is the first boot; the queued one never started.
    expect(states.filter((x) => x === "booting")).toHaveLength(1);
    await expect.poll(() => live.size).toBe(0);
    page.removeAllListeners("worker");
    // A fresh boot still works afterwards.
    await page.evaluate(() => (window.events.length = 0));
    await sent({ type: "boot", cols: 80, rows: 24 });
    await state("ready", "shell");
    await sent({ type: "stop" });
    await state("stopped");
    await page.evaluate(() => (window.events.length = 0));
  });

  test("boot reaches ready and input yields bytes", async () => {
    await sent({
      type: "boot",
      cols: 80,
      rows: 24,
      net: "wss://ignored.example",
    });
    await state("booting");
    await state("ready", "shell");
    await mark();
    await sent({ type: "input", data: "echo bridge-ok\n" });
    await seen(/bridge-ok/);
    expect(await page.evaluate(() => window.binaryChunks)).toBeGreaterThan(0);
    // Offline always: nothing but loopback is configured in the guest.
    await mark();
    await sent({
      type: "input",
      data: "ls /sys/class/net | tr '\\n' ' '; echo; echo done-net\n",
    });
    await seen(/done-net/);
    expect(await page.evaluate(() => window.text)).not.toMatch(
      /\b(?:eth|ens|enp|wlan|tun|wg)\d/,
    );
  });

  test("resize reaches the pty", async () => {
    await sent({ type: "resize", cols: 100, rows: 30 });
    await mark();
    await sent({ type: "input", data: "stty size\n" });
    await seen(/30 100/);
  });

  test("invalid messages are ignored", async () => {
    const before = (await events()).length;
    await sent({ type: "launch", agent: "bash" });
    await sent({ type: "resize", cols: 5, rows: 5 });
    await page.evaluate(() =>
      document.getElementById("bridge").contentWindow.postMessage("boot", "*"),
    );
    await page.waitForTimeout(1000);
    expect(await events()).toHaveLength(before);
  });

  test("copilot, claude and ruflo are on the tools disk and run offline", async () => {
    await mark();
    await sent({
      type: "input",
      data: "copilot --version; echo copilot-rc=$?\n",
    });
    await seen(/copilot-rc=\d+/, 240000);
    const out = await page.evaluate(() => window.text);
    console.log("copilot --version ->", JSON.stringify(out.slice(0, 400)));
    expect(out).toMatch(/copilot-rc=0/);
    expect(out).toMatch(/\d+\.\d+\.\d+/);
    await mark();
    await sent({
      type: "input",
      data: "claude --version; echo claude-rc=$?\n",
    });
    await seen(/claude-rc=0/, 240000);
    expect(await page.evaluate(() => window.text)).toContain("2.1.333");
  });

  test("launch ruflo, then switch to claude, copilot and back to shell in one guest", async () => {
    await mark();
    await sent({ type: "launch", agent: "ruflo" });
    await state("launching");
    await state("ready", "ruflo");
    await seen(/ruflo/i, 180000);
    // The interactive CLI may exit on its own; either way the shell comes back.
    await sent({ type: "launch", agent: "claude" });
    await state("ready", "claude");
    await seen(/claude/i, 240000);
    // Codex unpacks hundreds of MB into the guest; Copilot must still start.
    await sent({ type: "launch", agent: "codex" });
    await state("ready", "codex");
    await seen(/codex/i, 240000);
    await mark();
    await sent({ type: "launch", agent: "copilot" });
    await state("ready", "copilot");
    await seen(/Copilot v\d+\.\d+\.\d+ uses AI/, 240000);
    expect(await page.evaluate(() => window.text)).not.toMatch(
      /ENOSPC|no space/i,
    );
    await sent({ type: "launch", agent: "shell" });
    await expect
      .poll(async () => {
        const e = (await events()).filter((x) => x.type === "state");
        return e.at(-1);
      })
      .toMatchObject({ state: "ready", agent: "shell" });
    await mark();
    await sent({ type: "input", data: "echo back-in-shell\n" });
    await seen(/back-in-shell/);
  });

  const shellReady = async () =>
    (await events()).filter(
      (e) => e.type === "state" && e.state === "ready" && e.agent === "shell",
    ).length;
  test("an agent that exits restores the shell", async () => {
    await page.evaluate(() => (window.events.length = 0));
    await sent({ type: "launch", agent: "claude" });
    await state("ready", "claude");
    const claudeExited = async () =>
      (await events()).some((e) => e.type === "exit" && e.agent === "claude");
    await sent({ type: "input", data: "\x03" });
    await page.waitForTimeout(500);
    await sent({ type: "input", data: "\x03" });
    // Ctrl-D only if Claude is still running: it must not reach the new shell.
    await page.waitForTimeout(15000);
    if (!(await claudeExited())) await sent({ type: "input", data: "\x04" });
    await expect.poll(claudeExited, { timeout: 120000 }).toBe(true);
    await expect.poll(shellReady, { timeout: 60000 }).toBeGreaterThan(0);
    await mark();
    await sent({ type: "input", data: "echo restored-shell\n" });
    await seen(/restored-shell/);
  });

  test("a guest shell that exits is reported and respawned", async () => {
    await page.evaluate(() => (window.events.length = 0));
    const exits = async () =>
      (await events()).filter((e) => e.type === "exit" && e.agent === "shell");
    await mark();
    await sent({ type: "input", data: "exit\n" });
    await expect
      .poll(async () => (await exits()).length, { timeout: 60000 })
      .toBe(1);
    await expect.poll(shellReady, { timeout: 60000 }).toBeGreaterThan(0);
    await mark();
    await sent({ type: "input", data: "echo respawned-shell\n" });
    await seen(/respawned-shell/);
  });

  test("a crash-looping shell tears the guest down and boot recovers", async () => {
    await page.evaluate(() => (window.events.length = 0));
    const last = async () =>
      (await events()).filter((e) => e.type === "state").at(-1);
    for (let i = 1; i <= 8; i++) {
      await sent({ type: "input", data: "exit\n" });
      await expect
        .poll(
          async () =>
            (await events()).filter(
              (e) => e.type === "exit" && e.agent === "shell",
            ).length,
          { timeout: 60000 },
        )
        .toBe(i);
      await expect
        .poll(async () => (await last())?.state, { timeout: 60000 })
        .toMatch(/^(ready|error)$/);
      if ((await last()).state === "error") break;
      expect(i).toBeLessThan(8);
    }
    await expect
      .poll(
        async () => (await events()).filter((e) => e.type === "state").at(-1),
        { timeout: 60000 },
      )
      .toMatchObject({
        state: "error",
        detail: expect.stringContaining("keeps exiting"),
      });
    // The guest is gone, so input is dropped and boot is accepted from error.
    await page.evaluate(() => (window.events.length = 0));
    await sent({ type: "boot", cols: 80, rows: 24 });
    await state("ready", "shell");
    await mark();
    await sent({ type: "input", data: "echo after-recovery\n" });
    await seen(/after-recovery/);
  });

  test("unacknowledged output pauses the pty and ack or stop releases it", async () => {
    // Fresh bridge with a lowered 64 KiB window (it can only be lowered).
    await page.goto(PARENT_ORIGIN + "/?maxUnacked=65536");
    await expect
      .poll(async () => (await events()).some((e) => e.type === "hello"))
      .toBe(true);
    await sent({ type: "boot", cols: 80, rows: 24 });
    await state("ready", "shell");
    await sent({ type: "ack", bytes: 1 }); // opt in to flow control
    const flood = "yes x | head -c 3000000; echo; echo FLOOD-END-$((6*7))\n";
    await mark();
    await page.evaluate(() => (window.bytes = 0));
    await sent({ type: "input", data: flood });
    await page.waitForTimeout(4000);
    const paused = await page.evaluate(() => window.bytes);
    expect(paused).toBeGreaterThan(0);
    expect(paused).toBeLessThan(1000000);
    expect(await page.evaluate(() => window.text)).not.toContain(
      "FLOOD-END-42",
    );
    // Consume and acknowledge until the flood finishes.
    let acked = 0;
    await expect
      .poll(
        async () => {
          const got = await page.evaluate(() => window.bytes);
          if (got > acked) {
            await sent({ type: "ack", bytes: got - acked });
            acked = got;
          }
          return page.evaluate(() => window.text.includes("FLOOD-END-42"));
        },
        { timeout: 120000, intervals: [100] },
      )
      .toBe(true);
    // Pause again, then stop: the blocked reader must be released and the
    // bridge boots a new guest afterwards.
    await mark();
    await sent({ type: "input", data: flood });
    await page.waitForTimeout(3000);
    await page.evaluate(() => (window.events.length = 0));
    await sent({ type: "stop" });
    await state("stopped");
    await sent({ type: "boot", cols: 80, rows: 24 });
    await state("ready", "shell");
    await mark();
    await sent({ type: "input", data: "echo released-ok\n" });
    await seen(/released-ok/);
    await sent({ type: "stop" });
  });

  test("stop ends the guest and allows a fresh boot", async () => {
    await sent({ type: "stop" });
    await state("stopped");
    await sent({ type: "input", data: "echo nope\n" });
    await sent({ type: "launch", agent: "shell" });
    await page.waitForTimeout(500);
    const last = (await events()).filter((e) => e.type === "state").at(-1);
    expect(last.state).toBe("stopped");
  });
});

test("a bridge with no framing parent never answers", async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, "local only");
  await page.addInitScript(() => {
    window.__received = [];
    addEventListener("message", (e) => window.__received.push(e.data));
  });
  await page.goto("/bridge");
  await page.evaluate(() => {
    for (const m of [{ type: "ping" }, { type: "boot", cols: 80, rows: 24 }])
      window.postMessage({ v: 1, ...m }, "*");
  });
  await page.waitForTimeout(2500);
  const received = await page.evaluate(() => window.__received);
  // Only the page's own probes arrive; the bridge posted nothing back.
  expect(
    received.every((m) => m && !m.type?.match(/^(hello|state|output|exit)$/)),
  ).toBe(true);
  expect(received).toHaveLength(2);
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
});

test("a boot that cannot finish in time ends in error and can be retried", async ({
  browser,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, "local only");
  const harness = await startHarness();
  const page = await (await browser.newContext()).newPage();
  try {
    await page.goto(PARENT_ORIGIN + "/?bootTimeout=300");
    const states = () =>
      page.evaluate(() => window.events.filter((e) => e.type === "state"));
    await expect
      .poll(() => page.evaluate(() => window.events.length))
      .toBeGreaterThan(0);
    await page.evaluate(() =>
      window.send({ type: "boot", cols: 80, rows: 24 }),
    );
    await expect
      .poll(async () => (await states()).at(-1), { timeout: 30000 })
      .toMatchObject({
        state: "error",
        detail: expect.stringMatching(/timed out/i),
      });
    // Error accepts a new boot (which times out again here, proving it ran).
    await page.evaluate(() =>
      window.send({ type: "boot", cols: 80, rows: 24 }),
    );
    await expect
      .poll(
        async () =>
          (await states()).filter((e) => e.state === "booting").length,
        { timeout: 30000 },
      )
      .toBe(2);
  } finally {
    await page.context().close();
    await harness.close();
  }
});

test("HTML pages are framable only by the configured parent, in any URL spelling", async ({
  request,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, "local only");
  const must = [
    "/",
    "/bridge",
    "/BRIDGE",
    "/%62ridge.html",
    "/%69ndex.html",
    "//bridge.html",
  ];
  for (const path of [
    ...must,
    "/Bridge/",
    "/bridge.html",
    "/INDEX.HTML",
    "//index.html",
    "/./bridge.html",
  ]) {
    // Absolute URL so "//x" is a path, not a protocol-relative host.
    const res = await request.get(CHILD_ORIGIN + path);
    if (must.includes(path)) expect(res.status(), path).toBe(200);
    if (res.status() !== 200) continue;
    expect(res.headers()["content-security-policy"], path).toBe(
      "frame-ancestors 'self' " + PARENT_ORIGIN,
    );
  }
});

test.describe("the bridge pins its direct parent", () => {
  test("parents are parsed strictly and pinned against the direct parent", async () => {
    const pro = "https://pro.cognitum.one";
    expect(parseParents({ v: 1, parents: [pro] })).toEqual([pro]);
    for (const bad of [
      null,
      "x",
      {},
      { v: 2, parents: [pro] },
      { v: 1, parents: pro },
      { v: 1, parents: [pro, 5] },
      { v: 1, parents: [pro, "*"] },
      { v: 1, parents: [pro, "https://a.com/x"] },
      { v: 1, parents: Array(5).fill(pro) },
    ])
      expect(parseParents(bad), JSON.stringify(bad)).toEqual([]);
    const win = (origin, self = "https://guest.example") => ({
      parent: {},
      location: { ancestorOrigins: [origin], origin: self },
    });
    expect(pinnedParentOf(win(pro), [pro])).toBe(pro);
    // A framer that is not named is refused, even if it is a listed ancestor
    // elsewhere in the chain; no list means nobody.
    expect(pinnedParentOf(win("https://cognitum.one"), [pro])).toBeNull();
    expect(pinnedParentOf(win(pro), [])).toBeNull();
    expect(pinnedParentOf(win("null"), [pro])).toBeNull();
    expect(pinnedParentOf(win("https://guest.example"), [])).toBe(
      "https://guest.example",
    );
  });
  test("an unreachable or malformed list fails closed", async () => {
    const reply =
      (body, ok = true) =>
      async () => ({
        ok,
        json: async () => body,
      });
    expect(
      await loadParents(reply({ v: 1, parents: ["https://a.com"] })),
    ).toEqual(["https://a.com"]);
    expect(
      await loadParents(reply({ v: 1, parents: ["https://a.com"] }, false)),
    ).toEqual([]);
    expect(await loadParents(reply("{"))).toEqual([]);
    expect(
      await loadParents(async () => {
        throw new TypeError("offline");
      }),
    ).toEqual([]);
  });
});

test.describe("nested embed: only the direct parent drives the guest", () => {
  test.skip(!!process.env.E2E_BASE_URL, "local only");
  const NESTED_PORT = Number(process.env.E2E_PORT || 4173) + 3;
  const NESTED_ORIGIN = "http://127.0.0.1:" + NESTED_PORT;
  let server, harness;
  test.beforeAll(async () => {
    // A second workbench whose EMBED_ORIGIN lists both pages: B is first (the
    // direct parent), A is only a chain ancestor.
    server = spawn(process.execPath, ["server.mjs"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        ...process.env,
        PORT: String(NESTED_PORT),
        EMBED_ORIGIN: PARENT_ORIGIN + " " + ROGUE_ORIGIN,
        BRIDGE_PARENT: "",
      },
      stdio: "ignore",
    });
    for (let i = 0; i < 100; i++) {
      try {
        await fetch(NESTED_ORIGIN + "/bridge-parents.json");
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    harness = await startNestedHarness(NESTED_ORIGIN);
  });
  test.afterAll(async () => {
    server?.kill();
    await harness?.close();
  });

  test("the server lists every ancestor but delivers only the first as bridge parent", async ({
    request,
  }) => {
    const bridge = await request.get(NESTED_ORIGIN + "/bridge");
    expect(bridge.headers()["content-security-policy"]).toBe(
      "frame-ancestors 'self' " + PARENT_ORIGIN + " " + ROGUE_ORIGIN,
    );
    const parents = await request.get(NESTED_ORIGIN + "/bridge-parents.json");
    expect(parents.headers()["cache-control"]).toBe("no-store");
    expect(await parents.json()).toEqual({ v: 1, parents: [PARENT_ORIGIN] });
  });

  test("A frames B frames guest: B, the direct parent, gets the handshake", async ({
    browser,
  }) => {
    const page = await (await browser.newContext()).newPage();
    try {
      await page.goto(ROGUE_ORIGIN + "/nested");
      const inner = () =>
        page.frames().find((f) => f.url().startsWith(PARENT_ORIGIN));
      await expect.poll(() => !!inner()).toBe(true);
      await expect
        .poll(
          () =>
            inner()
              .evaluate(() => window.events.find((e) => e.type === "hello"))
              .catch(() => null),
          { timeout: 30000 },
        )
        .toMatchObject({ v: 1, type: "hello" });
    } finally {
      await page.context().close();
    }
  });

  test("a listed ancestor framing the guest directly gets no handshake", async ({
    browser,
  }) => {
    const page = await (await browser.newContext()).newPage();
    try {
      await page.goto(ROGUE_ORIGIN + "/direct");
      // The guest really is framed by A (a negative needs a positive control).
      await expect
        .poll(() =>
          page.frames().some((f) => f.url() === NESTED_ORIGIN + "/bridge"),
        )
        .toBe(true);
      await page.waitForTimeout(3000);
      await page.evaluate(() => window.probe());
      await page.waitForTimeout(2500);
      const got = await page.evaluate(() => window.got);
      expect(got).toEqual([]);
    } finally {
      await page.context().close();
    }
  });
});
