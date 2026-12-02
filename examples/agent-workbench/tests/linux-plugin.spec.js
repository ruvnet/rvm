import { test, expect } from "@playwright/test";

const sandbox = "https://rvm-fixture.web-sandbox.oaiusercontent.com";
const workbench = "https://rvm-agent-workbench.ruv.workers.dev";
const hostPath = "/__rvm_host_fixture__";

// This fixture models the Apps host and component origins in a clean browser
// context. Only the host bridge is synthetic. The MCP requests, widget HTML,
// guest kernel, Debian disk and PTY command all use the workbench under test.
async function discoverWidget(page, baseURL, toolName) {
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
  return page.evaluate(async (name) => {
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
    const tool = listing.tools.find((item) => item.name === name);
    const result = await call("tools/call", { name: tool.name, arguments: {} });
    const template = await call("resources/read", {
      uri: tool._meta.ui.resourceUri,
    });
    return { result, resource: template.contents[0] };
  }, toolName);
}

function hostDocument(isolated) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RVM Apps protocol test</title>
    <style>body{margin:0}#widget{display:block;border:0;width:100%;height:720px}</style>
    ${isolated ? '<div style="height:200vh" aria-hidden="true"></div>' : ""}
    <iframe id="widget" sandbox="allow-scripts allow-same-origin allow-popups" ${isolated ? 'allow="cross-origin-isolated"' : ""}></iframe>
    <script>
    const widget = document.querySelector("#widget");
    window.initialized = false;
    window.deliver = result => widget.contentWindow.postMessage({
      jsonrpc:"2.0", method:"ui/notifications/tool-result", params:result
    }, ${JSON.stringify(sandbox)});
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

async function notifyWidget(page, widget, result) {
  // Wait for the actual cross-origin notification to finish dispatching before
  // checking negative assertions, such as duplicate delivery after close.
  await widget.locator("body").evaluate(() => {
    window.resultDelivered = new Promise((resolve) => {
      const onMessage = (event) => {
        if (
          event.source !== parent ||
          event.data?.method !== "ui/notifications/tool-result"
        )
          return;
        window.removeEventListener("message", onMessage);
        resolve();
      };
      window.addEventListener("message", onMessage);
    });
  });
  await page.evaluate((payload) => window.deliver(payload), result);
  await widget.locator("body").evaluate(() => window.resultDelivered);
}

for (const mode of ["messages", "shared", "legacy", "swarm", "swarm-desktop"]) {
  const swarm = mode === "swarm" || mode === "swarm-desktop";
  const isolated = mode === "shared" || mode === "swarm-desktop";
  test(
    "MCP Linux widget automatically boots visible Debian in " + mode + " mode",
    async ({ page, context, baseURL }, testInfo) => {
      if (!isolated) await page.setViewportSize({ width: 390, height: 844 });
      const { result, resource } = await discoverWidget(
        page,
        baseURL,
        swarm ? "open_unkernel_swarm" : "open_linux_workspace",
      );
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
              body: hostDocument(isolated),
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
      const frame = widget.locator("#workbench-frame");
      await expect(frame).toHaveCount(0);
      await notifyWidget(page, widget, { ...result, isError: true });
      await expect(frame).toHaveCount(0);
      const invalid = {
        ...result,
        structuredContent: {
          ...result.structuredContent,
          workspaceUrl: "https://example.invalid/",
        },
      };
      await notifyWidget(page, widget, invalid);
      await expect(frame).toHaveCount(0);
      await notifyWidget(page, widget, {
        ...result,
        structuredContent: {
          ...result.structuredContent,
          intent: swarm ? undefined : "swarm",
        },
      });
      await expect(frame).toHaveCount(0);
      if (isolated) {
        await expect(widget.locator("#open-inline")).not.toBeInViewport();
        await notifyWidget(page, widget, result);
        await expect(frame).toHaveCount(0);
      }
      expect(framesRequested).toBe(0);
      const start = Date.now();
      if (isolated) {
        await page.locator("#widget").scrollIntoViewIfNeeded();
      } else if (mode === "legacy") {
        await widget.locator("body").evaluate((_body, output) => {
          window.openai = { toolOutput: output };
          window.dispatchEvent(
            new CustomEvent("openai:set_globals", {
              detail: { globals: { toolOutput: output } },
            }),
          );
        }, result.structuredContent);
      } else if (swarm) {
        // A previous conversation can replay a result recorded on the old
        // Terminal launch URL. The current widget opens its fixed Swarm tab.
        await notifyWidget(page, widget, {
          ...result,
          structuredContent: {
            ...result.structuredContent,
            workspaceUrl: workbench + "/?intent=swarm#terminal",
          },
        });
      } else {
        await notifyWidget(page, widget, result);
      }
      const guest = widget.frameLocator("#workbench-frame");
      await expect(guest.locator("#state")).toHaveText("Ready", {
        timeout: 120000,
      });
      expect(
        await guest.locator("body").evaluate(() => crossOriginIsolated),
      ).toBe(isolated);
      const transport = await guest
        .locator('[data-health="transport"]')
        .textContent();
      expect(transport).toMatch(isolated ? /shared|sab/i : /message/i);
      if (swarm) {
        await expect(frame).toHaveAttribute(
          "src",
          workbench + "/chatgpt/workspace?intent=swarm#swarm",
        );
        const desk = guest.locator("#page-swarm");
        const flow = desk.locator(".swf-map");
        await expect(guest.locator("#tab-swarm")).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await expect(
          flow.getByRole("heading", { name: "Kernel topology" }),
        ).toBeInViewport();
        await notifyWidget(page, widget, result);
        await expect(flow).toHaveAttribute("data-phase", "verified", {
          timeout: 180_000,
        });
        await expect(widget.locator("#status")).toContainText("Swarm verified");
        const elapsedMs = Date.now() - start;
        const state = flow.locator(".swf-state");
        await expect(state).toHaveText("Verified");
        await expect(state).toBeInViewport({
          ratio: 1,
        });
        const verdict = await state.boundingBox();
        const viewport = page.viewportSize();
        expect(verdict.y).toBeGreaterThanOrEqual(0);
        expect(verdict.y + verdict.height).toBeLessThanOrEqual(viewport.height);
        await expect(
          flow.locator('[data-flow-role][data-online="true"]'),
        ).toHaveCount(3);
        expect(
          await guest
            .locator("html")
            .evaluate((el) => el.scrollWidth <= el.clientWidth),
        ).toBe(true);
        await testInfo.attach("verified-swarm-flow", {
          body: await page.screenshot(),
          contentType: "image/png",
        });
        await desk
          .getByRole("tab", { name: "Verification", exact: true })
          .click();
        await expect(
          desk.getByRole("heading", { name: "Search verified" }),
        ).toBeVisible();
        const receipt = JSON.parse(
          await desk.locator("#swarm-desk-json").textContent(),
        );
        expect(receipt.rows).toBe(512);
        expect(receipt.verified).toBe(true);
        expect(receipt.harness.receiptsValid).toBe(true);
        expect(receipt.top).toHaveLength(5);
        expect(framesRequested).toBe(1);
        await testInfo.attach("inline-swarm-receipt", {
          body: JSON.stringify({
            elapsedMs,
            transport,
            viewport,
            verdict,
            receipt,
          }),
          contentType: "application/json",
        });
        await widget.locator("#end-session").click();
        await notifyWidget(page, widget, result);
        await expect(frame).toHaveCount(0);
        expect(framesRequested).toBe(1);
        return;
      }
      await expect(frame).toHaveAttribute(
        "src",
        workbench + "/chatgpt/workspace#terminal",
      );
      await expect(guest.locator("#swarm-start")).toBeEnabled();
      await expect(widget.locator("#status")).toContainText("Guest running");
      const readyMs = Date.now() - start;
      await notifyWidget(page, widget, result);
      await expect(guest.locator("#state")).toHaveText("Ready");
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
      await notifyWidget(page, widget, result);
      await expect(frame).toHaveCount(0);
      expect(framesRequested).toBe(1);
      await widget.locator("#open-workbench").click();
      await expect
        .poll(() => page.evaluate(() => window.openedLink))
        .toBe(result.structuredContent.workspaceUrl);
      if (mode === "messages") {
        await widget.locator("#open-inline").click();
        await expect(guest.locator("#state")).toHaveText("Ready", {
          timeout: 120000,
        });
        expect(framesRequested).toBe(2);
        await widget.locator("#end-session").click();
        await expect(frame).toHaveCount(0);
      }
    },
  );
}

test("bookmarked swarm verifies the same job on an explicit standalone launch", async ({
  page,
}) => {
  await page.goto("/?intent=swarm#terminal");
  await expect(page.locator("#swarm-result")).toHaveAttribute(
    "data-verified",
    "true",
    { timeout: 180_000 },
  );
  await expect(page.locator("#swarm-nodes li")).toHaveCount(3);
  await expect(page.locator("#swarm-matches li")).toHaveCount(5);
  await page.locator("#stop").click();
  await expect(page.locator("#state")).toHaveText("Stopped");
});
