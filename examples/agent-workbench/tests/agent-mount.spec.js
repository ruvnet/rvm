import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

// Executed by Node in the ARM64 guest. The app server dispatches the tool on an
// ephemeral thread, without a hosted model or an account.
async function checkCodex() {
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const assert = (await import("node:assert/strict")).default;
  const opts = JSON.parse(process.argv[2]);
  const child = spawn("/opt/rvm/bin/codex", [...opts, "app-server"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const stdout = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function call(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    for (;;) {
      const line = await stdout.next();
      assert.equal(line.done, false, "Codex exited before replying");
      const message = JSON.parse(line.value);
      if (message.id !== id) continue;
      assert.ok(!message.error, JSON.stringify(message.error));
      return message.result;
    }
  }
  try {
    await call("initialize", {
      clientInfo: { name: "rvm_workbench_test", version: "1" },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n');
    const { thread } = await call("thread/start", { cwd: "/home/user", ephemeral: true });
    const scope = { threadId: thread.id, server: "cognitum" };
    const { data } = await call("mcpServerStatus/list", { threadId: thread.id, serverName: "cognitum" });
    assert.equal(data[0].runtimeStatus, "connected");
    assert.deepEqual(Object.keys(data[0].tools), ["read_episode"]);
    const invoke = (id) => call("mcpServer/tool/call", {
      ...scope, tool: "read_episode", arguments: { id, sequence: 5 },
    });
    assert.equal((await invoke("demo")).content[0].text, "episode:demo:5");
    const denied = await invoke("private");
    assert.equal(denied.isError, true);
    assert.equal(denied.content[0].text, "DENIED_FIXTURE_SCOPE");
    console.log("Verified Codex mounted tool");
  } finally {
    child.kill("SIGKILL");
  }
}

test.beforeEach(() => {
  test.skip(process.env.MCPFS_E2E !== "1", "Requires the optional ARM64 guest package");
});

test("Codex and Claude use the scoped FUSE tools and stale registrations fail closed", async ({ page }) => {
  const provider = await readFile(new URL("./provider-fixture.mjs", import.meta.url), "utf8");
  await page.goto("/");
  const result = await page.evaluate(async ({ codex, claude }) => {
    const { createKernel } = await import("/kernel/web.mjs");
    const { disksForBoot } = await import("/edge.js");
    const { mountFixture } = await import("/mcpfs-fixture.js");
    const { agentMountArgs } = await import("/agent-mount.js");
    const images = await disksForBoot();
    const guest = await createKernel({
      worker: true, memoryMiB: 1024, distro: images.debian,
      disks: [{ kind: "http", url: new URL(images.tools, location.href).href, readOnly: true, prefetch: false }],
    });
    async function run(file, args, opts = {}) {
      const r = await guest.exec(file, args, { env: { PATH: "/opt/rvm/bin:/usr/local/bin:/usr/bin:/bin" }, ...opts });
      if (r.exitCode) throw Error(file + " " + (r.stderr || r.stdout || r.exitCode));
      return r.stdout;
    }
    try {
      await run("/bin/sh", ["-ec", "mkdir -p /opt/rvm && mount -t erofs -o ro /dev/wdb /opt/rvm"], { user: "root" });
      const first = await mountFixture(guest);
      async function client(name, source) {
        const path = "/tmp/" + name + "-mount.mjs";
        await run("/bin/sh", ["-ec", 'cat > "$1"', "fixture", path], { input: new TextEncoder().encode(source) });
        return run("/usr/bin/timeout", ["-k", "2", "180", "/opt/rvm/bin/node", path, JSON.stringify(agentMountArgs(name, first))]);
      }
      const codexOutput = await client("codex", codex);
      const claudeOutput = await client("claude", claude);
      async function resource(handle, uri) {
        const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri } }) + "\n";
        return JSON.parse(await run("/usr/local/lib/rvm-mcpfs/rvm-mcp-agent", [handle.mountId, handle.generation],
          { input: new TextEncoder().encode(request) }));
      }
      const episode = "episode://fixture/demo";
      const skill = "skill://fixture/inspect/SKILL.md";
      const [read, instructions] = [await resource(first, episode), await resource(first, skill)];
      const differentMount = await resource({ ...first, mountId: "1" }, episode);
      await first.close();
      const closed = await resource(first, episode);
      const second = await mountFixture(guest);
      const stale = await resource(first, episode);
      const reusedId = await resource({ mountId: second.mountId, generation: first.generation }, episode);
      const current = await resource(second, episode);
      await second.close();
      return { codexOutput, claudeOutput, read, instructions, differentMount, closed, stale, reusedId, current };
    } finally {
      await guest.stop();
    }
  }, { codex: "await (" + checkCodex.toString() + ")()", claude: provider });
  expect(result.codexOutput).toContain("Verified Codex mounted tool");
  expect(result.claudeOutput).toContain("Verified Claude mounted tool");
  expect(result.read.result.contents[0].text).toBe("RVM fixture episode 1\n");
  expect(result.instructions.result.contents[0].text).toBe("# Inspect a fixture episode\n");
  for (const reply of [result.differentMount, result.closed, result.stale, result.reusedId]) expect(reply.error.code).toBe(-32001);
  expect(result.current).toEqual(result.read);
});

test("Agents and editor handoffs launch with the active Cognitum session", async ({ page }) => {
  await page.goto("/#agents");
  await page.locator("#boot").click();
  await expect(page.locator("#state")).toHaveText("Ready", { timeout: 90000 });
  await page.locator("#fixture-mount").click();
  await expect(page.locator("#fixture-status")).toHaveText("Mounted at /mnt/cognitum", { timeout: 90000 });
  await page.selectOption("#agent", "claude");
  await page.locator("#launch").click();
  await expect(page.locator("#notice")).toContainText("claude terminal connected with the scoped Cognitum mount", { timeout: 90000 });
  await page.locator("#close-terminal").click();
  await page.locator("#tab-editor").click();
  await page.fill("#instruction", "Inspect the demo episode.");
  await page.getByRole("button", { name: "Ask in terminal" }).click();
  await expect(page.locator("#task-handoff")).toHaveAttribute("data-state", "connected", { timeout: 90000 });
  await expect(page.locator("#notice")).toContainText("codex terminal connected with the scoped Cognitum mount");
  await page.locator("#stop").click();
  await expect(page.locator("#state")).toHaveText("Stopped");
});
