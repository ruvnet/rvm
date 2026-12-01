// Guest boot code shared by the studio (app.js) and the headless bridge (bridge.js).
import { createKernel, checkSupport } from "/kernel/web.mjs";

export { checkSupport };

export const env = {
  PATH: "/opt/rvm/bin:/usr/local/bin:/usr/bin:/bin",
  TERM: "xterm-256color",
};

// Interactive clients installed on the tools disk, by agent name.
export const AGENTS = ["claude", "codex", "copilot", "ruflo"];

export async function runIn(vm, file, args, options = {}) {
  const result = await vm.exec(file, args, { env, ...options });
  if (result.exitCode !== 0)
    throw Error(
      String(
        result.stderr ||
          result.stdout ||
          file +
            " exited with " +
            (result.signal
              ? "signal " + result.signal
              : "status " + result.exitCode),
      ).slice(-1000),
    );
  return result.stdout;
}

// netUrl is a wss:// Wisp endpoint, or empty for an offline guest.
export function createGuest({ images, netUrl, memoryMiB = 1024 }) {
  return createKernel({
    worker: true,
    memoryMiB,
    distro: images.debian,
    disks: [
      {
        kind: "http",
        url: new URL(images.tools, location.href).href,
        readOnly: true,
        prefetch: false,
      },
    ],
    ...(netUrl && {
      net: { kind: "net", backend: { kind: "wisp", servers: netUrl } },
    }),
  });
}

export function mountTools(vm) {
  return runIn(
    vm,
    "/bin/sh",
    ["-ec", "mkdir -p /opt/rvm && mount -t erofs -o ro /dev/wdb /opt/rvm"],
    { user: "root" },
  );
}

const copilotMcpConfig = JSON.stringify({
  mcpServers: {
    ruflo: {
      type: "local",
      command: "/opt/rvm/bin/ruflo",
      args: ["mcp", "start"],
      tools: ["*"],
    },
  },
});

// Register the guest Ruflo executable with a client once per guest home.
export async function registerMcp(vm, agent) {
  if (agent === "copilot") {
    // Copilot reads MCP servers from ~/.copilot/mcp-config.json.
    await runIn(
      vm,
      "/bin/sh",
      [
        "-ec",
        "umask 077; mkdir -p .copilot; test -e .copilot/mcp-config.json || cat > .copilot/mcp-config.json",
      ],
      { input: new TextEncoder().encode(copilotMcpConfig) },
    );
    return;
  }
  const lookup = await vm.exec(
    "/opt/rvm/bin/" + agent,
    ["mcp", "get", "ruflo"],
    { env },
  );
  if (lookup.exitCode !== 0)
    await runIn(vm, "/opt/rvm/bin/" + agent, [
      "mcp",
      "add",
      "ruflo",
      "--",
      "/opt/rvm/bin/ruflo",
      "mcp",
      "start",
    ]);
}
