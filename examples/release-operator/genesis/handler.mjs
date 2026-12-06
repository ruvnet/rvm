// The build prepends an immutable route table of verified public records.
export default {
  async fetch(request, env) {
    const meshResponse = await publishMesh(request, env);
    if (meshResponse) return meshResponse;
    if (!["GET", "HEAD"].includes(request.method))
      return new Response(null, {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    const pathname = new URL(request.url).pathname;
    const path = pathname === "/" ? "/v1/genesis.json" : pathname;
    if (!Object.hasOwn(routes, path))
      return new Response(null, { status: 404 });
    const { body, type, etag } = routes[path];
    const headers = {
      "content-type": type + "; charset=utf-8",
      etag,
      "cache-control":
        pathname === "/"
          ? "public, max-age=300"
          : "public, max-age=86400, immutable",
      "x-content-type-options": "nosniff",
    };
    if (pathname === "/" || pathname === "/v1/genesis.json")
      headers.link = '</.well-known/rvm-mesh.json>; rel="service-desc"';
    if (request.headers.get("if-none-match") === etag)
      return new Response(null, { status: 304, headers });
    return new Response(request.method === "HEAD" ? null : body, { headers });
  },
};
