// Read-only Cloudflare Worker component. The creator and grant are part of
// the release; HTTP requests cannot select a peer, signer, grant or endpoint.
export function createMeshPublisher(publicKey) {
  const mesh = "rvm-release";
  const peer = "rvm-genesis";
  const origin = "https://rvm-genesis.ruv.workers.dev";
  const grant = {
    service: "release-origin",
    protocol: "api",
    endpoint: origin + "/v1/genesis.json",
  };
  const text = new TextEncoder();
  const bootstrapPath = "/.well-known/rvm-mesh.json";
  const catalogPath = "/v1/services";
  const bootstrap = {
    schema: "rvm.mesh.bootstrap.v1",
    creator: { name: "Reuven Cohen", handle: "rUv" },
    enrollment: { mesh, members: [{ peer, publicKey, services: [grant] }] },
    catalog: origin + catalogPath,
  };
  const base64 = (data) => btoa(String.fromCharCode(...new Uint8Array(data)));
  function decode(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > 512)
      throw Error("Invalid key");
    const data = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
    if (base64(data) !== value) throw Error("Invalid key encoding");
    return data;
  }
  async function representation(obj) {
    const body = JSON.stringify(obj);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", text.encode(body)),
    );
    const etag =
      '"' +
      Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("") +
      '"';
    return { body, etag };
  }
  let fixed;
  let cached;
  async function signWindow(secret, issuedAt) {
    const algorithm = "Ed25519";
    const [privateKey, verifyKey] = await Promise.all([
      crypto.subtle.importKey("pkcs8", decode(secret), algorithm, false, [
        "sign",
      ]),
      crypto.subtle.importKey("spki", decode(publicKey), algorithm, false, [
        "verify",
      ]),
    ]);
    const sequence = Math.floor(issuedAt / 60) + 1;
    const expiresAt = issuedAt + 120;
    const descriptor = {
      version: 1,
      mesh,
      peer,
      ...grant,
      sequence,
      issuedAt,
      expiresAt,
    };
    const signedBytes = text.encode(
      JSON.stringify([
        "rvm-enrolled-mesh/service/v1",
        1,
        mesh,
        peer,
        grant.service,
        grant.protocol,
        grant.endpoint,
        null,
        sequence,
        issuedAt,
        expiresAt,
      ]),
    );
    const signature = await crypto.subtle.sign(
      algorithm,
      privateKey,
      signedBytes,
    );
    if (
      !(await crypto.subtle.verify(
        algorithm,
        verifyKey,
        signature,
        signedBytes,
      ))
    )
      throw Error("Signer mismatch");
    return representation({
      schema: "rvm.mesh.services.v1",
      services: [{ descriptor, signature: base64(signature) }],
    });
  }
  return async function meshFetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path !== catalogPath && path !== bootstrapPath) return null;
    if (!["GET", "HEAD"].includes(request.method))
      return new Response(null, {
        status: 405,
        headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
      });
    let record, maxAge;
    try {
      if (path === bootstrapPath) {
        fixed ??= representation(bootstrap);
        record = await fixed;
        maxAge = 60;
      } else {
        const secret = env?.MESH_DESCRIPTOR_SIGNER;
        if (typeof secret !== "string" || !secret || secret.length > 512)
          throw Error("Signer unavailable");
        const issuedAt = Math.floor(Date.now() / 60000) * 60;
        if (
          !cached ||
          cached.issuedAt !== issuedAt ||
          cached.secret !== secret
        ) {
          const work = {
            issuedAt,
            secret,
            result: signWindow(secret, issuedAt),
          };
          cached = work;
          work.result.catch(() => {
            if (cached === work) cached = undefined;
          });
        }
        record = await cached.result;
        const now = Math.floor(Date.now() / 1000);
        if (now >= issuedAt + 120 || now < issuedAt)
          throw Error("Catalog outside validity");
        maxAge = Math.max(0, Math.min(30, issuedAt + 60 - now));
      }
    } catch {
      if (path === bootstrapPath) fixed = undefined;
      return new Response(null, {
        status: 503,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": "5",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=" + maxAge + ", must-revalidate",
      ETag: record.etag,
    };
    if (request.headers.get("If-None-Match") === record.etag)
      return new Response(null, { status: 304, headers });
    return new Response(request.method === "GET" ? record.body : null, {
      headers,
    });
  };
}
