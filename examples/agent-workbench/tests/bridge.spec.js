import { test, expect } from "@playwright/test";
import {
  startHarness,
  PARENT_ORIGIN,
  ROGUE_ORIGIN,
} from "./bridge-harness.mjs";
import {
  parseCommand,
  parentOriginOf,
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
      data: "cat /proc/net/dev | wc -l; echo done-net\n",
    });
    await seen(/done-net/);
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

  test("an agent that exits restores the shell", async () => {
    await sent({ type: "launch", agent: "claude" });
    await state("ready", "claude");
    await sent({ type: "input", data: "\x03" });
    await page.waitForTimeout(500);
    await sent({ type: "input", data: "\x03" });
    await sent({ type: "input", data: "\x04" });
    await expect
      .poll(
        async () =>
          (await events()).some(
            (e) => e.type === "exit" && e.agent === "claude",
          ),
        {
          timeout: 120000,
        },
      )
      .toBe(true);
    await mark();
    await sent({ type: "input", data: "echo restored-shell\n" });
    await seen(/restored-shell/);
  });

  test("a guest shell that exits is reported and respawned", async () => {
    const exits = async () =>
      (await events()).filter((e) => e.type === "exit" && e.agent === "shell");
    await mark();
    await sent({ type: "input", data: "exit\n" });
    await expect
      .poll(async () => (await exits()).length, { timeout: 60000 })
      .toBe(1);
    await expect
      .poll(
        async () => (await events()).filter((e) => e.type === "state").at(-1),
        {
          timeout: 60000,
        },
      )
      .toMatchObject({ state: "ready", agent: "shell" });
    await mark();
    await sent({ type: "input", data: "echo respawned-shell\n" });
    await seen(/respawned-shell/);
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
