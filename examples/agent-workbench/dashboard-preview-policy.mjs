export function dashboardPreviewPolicy(parent) {
  return "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; " +
    "worker-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; " +
    "frame-ancestors " + (parent ? new URL(parent).origin : "'none'");
}
