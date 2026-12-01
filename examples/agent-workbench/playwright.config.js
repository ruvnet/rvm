import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests",
  timeout: 360_000,
  workers: 1,
  use: {
    baseURL: process.env.E2E_BASE_URL || "http://127.0.0.1:4173",
    launchOptions: {
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: [
        "--js-flags=--experimental-wasm-jspi",
        ...(process.env.BENCH_PROXY_SPKI
          ? [
              "--ignore-certificate-errors-spki-list=" +
                process.env.BENCH_PROXY_SPKI,
            ]
          : []),
      ],
      ...(process.env.BENCH_PROXY && {
        proxy: { server: process.env.BENCH_PROXY },
      }),
    },
  },
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: "node server.mjs",
        url: "http://127.0.0.1:4173",
        reuseExistingServer: false,
        env: { ...process.env, EMBED_ORIGIN: "http://127.0.0.1:4174" },
      },
});
