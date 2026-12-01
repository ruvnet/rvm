import { test, expect } from "@playwright/test";

const sandbox = "https://rvm-fixture.web-sandbox.oaiusercontent.com";
const workbench = "https://rvm-agent-workbench.ruv.workers.dev";
const hostPath = "/__rvm_host_fixture__";

// This fixture models the Apps host and component origins in a clean browser
// context. Only the host bridge is synthetic. The MCP requests, widget HTML,
// guest kernel, Debian disk and PTY command all use the workbench under test.
async function discoverWidget(page, baseURL) {
  // Send same-origin RPC over Chromium's real transport without preloading
  // the workbench UI or any guest assets before the user opens the widget.
  const client = new URL("/__rvm_rpc_fixture__", baseURL).href;
  await page.route(client, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>MCP test client</title>",
    }),
  );
  await page.goto(client);
  return page.evaluate(async () => {
    let id = 0;
    let version;
    async function call(method, params, notification = false) {
      const response = await fetch("/mcp", {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          ...(version && { "MCP-Protocol-Version": version }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          ...(notification ? {} : { id: ++id }),
          method,
          params,
        }),
      });
      if (notification && response.status === 202) return;
      const message = await response.json();
      if (!response.ok || message.error) throw Error(JSON.stringify(message));
      return message.result;
    }
    const init = await call("initialize", {
      protocolVersion: "2025-11-25",
      clientInfo: { name: "rvm-browser-test", version: "1" },
      capabilities: {},
    });
    version = init.protocolVersion;
    await call("notifications/initialized", {}, true);
    const listing = await call("tools/list", {});
    const tool = listing.tools.find(
      (item) => item.name === "open_linux_workspace",
    );
    const result = await call("tools/call", { name: tool.name, arguments: {} });
    const template = await call("resources/read", {
      uri: tool._meta.ui.resourceUri,
    });
    return { result, resource: template.contents[0] };
  });
}

function hostDocument(result, isolated) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RVM Apps protocol test</title>
    <style>body{margin:0}#widget{display:block;border:0;width:100%;height:720px}</style>
    <iframe id="widget" sandbox="allow-scripts allow-same-origin allow-popups" ${isolated ? 'allow="cross-origin-isolated"' : ""}></iframe>
    <script>
    const widget = document.querySelector("#widget");
    window.initialized = false;
    addEventListener("message", event => {
      if (event.source !== widget.contentWindow || event.origin !== ${JSON.stringify(sandbox)}) return;
      const request = event.data;
      if (request.method === "ui/initialize") {
        widget.contentWindow.postMessage({jsonrpc:"2.0",id:request.id,result:{
          protocolVersion:request.params.protocolVersion,
          hostInfo:{name:"RVM test fixture",version:"1"},
          hostCapabilities:{openLinks:{}},hostContext:{displayMode:"inline",theme:"light"}
        }}, event.origin);
      } else if (request.method === "ui/notifications/initialized") {
        window.initialized = true;
        widget.contentWindow.postMessage({jsonrpc:"2.0",method:"ui/notifications/tool-result",params:${JSON.stringify(result).replaceAll("<", "\\u003c")}},event.origin);
      } else if (request.method === "ui/notifications/size-changed" && request.params.height > 0) {
        widget.style.height = Math.min(request.params.height, 1600) + "px";
      } else if (request.method === "ui/open-link") {
        window.openedLink = request.params.url;
        widget.contentWindow.postMessage({jsonrpc:"2.0",id:request.id,result:{}},event.origin);
      }
    });
    widget.src = ${JSON.stringify(sandbox + hostPath)};
    </script>`;
}

for (const isolated of [false, true]) {
  test(
    "MCP Linux widget boots Debian in a " +
      (isolated ? "shared-memory" : "message-only") +
      " host",
    async ({ page, context, baseURL }, testInfo) => {
      if (!isolated) await page.setViewportSize({ width: 390, height: 844 });
      const { result, resource } = await discoverWidget(page, baseURL);
      expect(result.structuredContent.distribution).toBe("Debian");
      expect(resource.mimeType).toBe("text/html;profile=mcp-app");
      expect(resource._meta.ui.csp.frameDomains).toContain(workbench);
      // Serve the host and sandbox HTML entirely in this test. Their URL origins
      // exercise the real workbench frame-ancestors policy without contacting ChatGPT.
      const responseHeaders = {
        "Content-Type": "text/html; charset=utf-8",
        "Cross-Origin-Resource-Policy": "cross-origin",
        ...(isolated && {
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Permissions-Policy": "cross-origin-isolated=*",
        }),
      };
      await context.route(sandbox + "/**", (route) =>
        route.request().url() === sandbox + hostPath
          ? route.fulfill({
              headers: {
                ...responseHeaders,
                "Content-Security-Policy":
                  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-src " +
                  resource._meta.ui.csp.frameDomains.join(" "),
              },
              body: resource.text,
            })
          : route.abort(),
      );
      if (new URL(baseURL).origin !== workbench) {
        // Map the canonical workbench host to our local HTTP server in dev/CI.
        // Preserve the real response, especially CSP, isolation and Range headers.
        await context.route(workbench + "/**", async (route) => {
          const url = new URL(route.request().url());
          const response = await route.fetch({
            url: new URL(url.pathname + url.search, baseURL).href,
          });
          try {
            await route.fulfill({ response });
          } finally {
            await response.dispose();
          }
        });
      }
      // The top-level fixture uses the actual workbench origin. Intercept every
      // reserved fixture path, including invalid paths, before it reaches a server.
      await context.route(workbench + "/__rvm_*", (route) =>
        route.request().url() === workbench + hostPath
          ? route.fulfill({
              headers: responseHeaders,
              body: hostDocument(result, isolated),
            })
          : route.abort(),
      );
      let framesRequested = 0;
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/chatgpt/workspace")
          framesRequested++;
      });
      await page.goto(workbench + hostPath);
      const widget = page.frameLocator("#widget");
      await expect
        .poll(() => page.evaluate(() => window.initialized))
        .toBe(true);
      await expect(widget.locator("#open-workbench")).toHaveAttribute(
        "href",
        result.structuredContent.workspaceUrl,
      );
      await widget.locator("#open-workbench").click();
      await expect
        .poll(() => page.evaluate(() => window.openedLink))
        .toBe(result.structuredContent.workspaceUrl);
      expect(framesRequested).toBe(0);
      const start = Date.now();
      await widget.locator("#open-inline").click();
      const guest = widget.frameLocator("#workbench-frame");
      await expect(guest.locator("#state")).toHaveText("Ready", {
        timeout: 120000,
      });
      await expect(widget.locator("#status")).toContainText("Guest running");
      const readyMs = Date.now() - start;
      expect(
        await guest.locator("body").evaluate(() => crossOriginIsolated),
      ).toBe(isolated);
      const transport = await guest
        .locator('[data-health="transport"]')
        .textContent();
      expect(transport).toMatch(isolated ? /shared|sab/i : /message/i);
      if (!isolated) {
        const viewport = await guest.locator("html").evaluate((html) => ({
          width: html.clientWidth,
          contentWidth: html.scrollWidth,
        }));
        expect(viewport.contentWidth).toBeLessThanOrEqual(viewport.width);
        const screen = await guest.locator("#terminal").boundingBox();
        expect(screen.y).toBeGreaterThanOrEqual(0);
        expect(screen.y + screen.height).toBeLessThanOrEqual(844);
        await testInfo.attach("mobile-layout", {
          contentType: "application/json",
          body: JSON.stringify({ viewport, terminal: screen }),
        });
        await testInfo.attach("mobile-terminal", {
          body: await page.screenshot(),
          contentType: "image/png",
        });
      }
      const terminal = guest.locator("#terminal .xterm-helper-textarea");
      await terminal.pressSequentially(
        `printf 'GUEST_%s_%s_%s\\n' "$(uname -s)" "$(uname -m)" "$(id -u)"`,
      );
      await terminal.press("Enter");
      await expect(guest.locator(".xterm-accessibility-tree")).toContainText(
        "GUEST_Linux_aarch64_1000",
      );
      expect(framesRequested).toBe(1);
      await testInfo.attach("guest-receipt", {
        contentType: "application/json",
        body: JSON.stringify({
          readyMs,
          transport,
          receipt: "GUEST_Linux_aarch64_1000",
        }),
      });
      await guest.locator("#stop").click();
      await expect(guest.locator("#state")).toHaveText("Stopped");
      await widget.locator("#end-session").click();
      await expect(widget.locator("#workbench-frame")).toHaveCount(0);
    },
  );
}
