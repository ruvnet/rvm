// Reuse the production release's immutable disks and runtime on the preview origin.
const ui = "/ui/236894a4eb78cf8f0cd49486ecb39af4e016f0a54000fd608407c0d3d7479c43";
const release = "/hot/6b62315027d533f6477c8e93d04bd4e9ee4a64061b279ee9405221b7f791bae1.json";
export default {
  async fetch(request, env) {
    if (!["GET", "HEAD"].includes(request.method))
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    const path = new URL(request.url).pathname;
    let route;
    if (/^\/(?:kernel|terminal|fit|rvf|guest-packages)\//.test(path)) route = ui + path;
    else if (/^\/images\/[a-f0-9]{64}\/(?:debian|tools)\.erofs$/.test(path) ||
             /^\/hot\/[a-f0-9]{64}\.(?:gz|json)$/.test(path)) route = path;
    let response;
    if (route) {
      const headers = new Headers();
      for (const name of ["Range", "If-Range", "If-None-Match"])
        if (request.headers.has(name)) headers.set(name, request.headers.get(name));
      response = await env.WORKBENCH.fetch(new Request("https://rvm-agent-workbench.ruv.workers.dev" + route, { method: request.method, headers }));
    } else {
      response = await env.ASSETS.fetch(request);
      if (path === "/" && response.ok && request.method === "GET") {
        response = new HTMLRewriter().on("head", { element(el) {
          el.append('<meta name="rvm-release" content="' + release + '">', { html: true });
        }}).transform(response);
      }
    }
    const result = new Response(response.body, response);
    result.headers.set("Cross-Origin-Opener-Policy", "same-origin");
    result.headers.set("Cross-Origin-Embedder-Policy", "require-corp");
    result.headers.set("Cross-Origin-Resource-Policy", "same-origin");
    result.headers.set("X-Content-Type-Options", "nosniff");
    result.headers.set("Content-Security-Policy", "frame-ancestors 'self'");
    return result;
  },
};
