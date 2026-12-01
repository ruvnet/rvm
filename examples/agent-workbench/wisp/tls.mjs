// TLS ClientHello inspection for the egress proxy. Pure, no I/O.
//
// The CONNECT hostname is checked against the allowlist, but the guest does its
// own TLS, so on a shared-IP host (Cloudflare-fronted chatgpt.com) a client
// could dial an allowed name and then send a ClientHello for a different site.
// So the first bytes of every stream must be a TLS ClientHello whose SNI is
// exactly the CONNECT host. Anything else fails closed: non-TLS bytes, no SNI,
// several SNI names, ECH (the real name would be hidden), malformed or oversized.

export const MAX_HELLO = 16384; // handshake body cap; larger is refused
const MAX_BUFFER = MAX_HELLO + 4 + 6 * 5 + 64; // wire bytes we will buffer

const bad = (reason) => ({ status: "bad", reason });
const NEED = { status: "need-more" };

// Collect the ClientHello handshake message from (possibly several) records.
function handshake(buf) {
  let at = 0;
  let hs = new Uint8Array(0);
  while (at < buf.length) {
    if (buf[at] !== 0x16) return bad("not-tls-handshake"); // decided on byte one
    if (buf.length - at < 5) return NEED;
    if (buf[at + 1] !== 3 || buf[at + 2] > 4) return bad("bad-record-version");
    const len = (buf[at + 3] << 8) | buf[at + 4];
    if (len === 0 || len > 16384) return bad("bad-record-length");
    if (buf.length - at - 5 < len) {
      // Partial record: the handshake header may already be decidable.
      const have = buf.subarray(at + 5);
      const joined = concat(hs, have);
      const early = header(joined);
      return early.status === "bad" ? early : NEED;
    }
    hs = concat(hs, buf.subarray(at + 5, at + 5 + len));
    at += 5 + len;
    const h = header(hs);
    if (h.status === "bad") return h;
    if (h.status === "ok" && hs.length >= 4 + h.length) return { status: "ok", body: hs.subarray(4, 4 + h.length) };
  }
  return NEED;
}
function header(hs) {
  if (hs.length >= 1 && hs[0] !== 1) return bad("not-client-hello");
  if (hs.length < 4) return NEED;
  const length = (hs[1] << 16) | (hs[2] << 8) | hs[3];
  if (length > MAX_HELLO || length < 38) return bad("bad-hello-length");
  return { status: "ok", length };
}
function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

// -> { sni: string[], ech: boolean } or null when malformed.
export function parseClientHello(b) {
  let p = 2 + 32; // client_version + random
  const need = (n) => p + n <= b.length;
  if (!need(1)) return null;
  p += 1 + b[p]; // session id
  if (!need(2)) return null;
  p += 2 + ((b[p] << 8) | b[p + 1]); // cipher suites
  if (!need(1)) return null;
  p += 1 + b[p]; // compression methods
  if (!need(2)) return null;
  const extLen = (b[p] << 8) | b[p + 1];
  p += 2;
  if (p + extLen !== b.length) return null; // extensions must end the message
  const seen = new Set();
  const out = { sni: [], ech: false };
  const end = p + extLen;
  while (p < end) {
    if (p + 4 > end) return null;
    const type = (b[p] << 8) | b[p + 1];
    const len = (b[p + 2] << 8) | b[p + 3];
    p += 4;
    if (p + len > end) return null;
    if (seen.has(type)) return null; // duplicate extension
    seen.add(type);
    if (type === 0xfe0d || type === 0xffce) out.ech = true; // ECH, old ESNI
    if (type === 0) {
      let q = p;
      if (len < 2) return null;
      const list = (b[q] << 8) | b[q + 1];
      q += 2;
      if (list !== len - 2) return null;
      while (q < p + len) {
        if (q + 3 > p + len) return null;
        const nameType = b[q];
        const n = (b[q + 1] << 8) | b[q + 2];
        q += 3;
        if (q + n > p + len) return null;
        out.sni.push(nameType === 0 ? decode(b.subarray(q, q + n)) : "\0other");
        q += n;
      }
    }
    p += len;
  }
  return out;
}
function decode(u8) {
  let s = "";
  for (const c of u8) {
    if (c < 0x21 || c > 0x7e) return "\0invalid";
    s += String.fromCharCode(c);
  }
  return s;
}

// buf: everything the client has sent on the stream so far.
// -> { status: "ok" } | { status: "need-more" } | { status: "bad", reason }
export function checkClientHello(buf, expectedHost) {
  if (buf.length > MAX_BUFFER) return bad("hello-too-large");
  const hs = handshake(buf);
  if (hs.status !== "ok") return hs;
  const hello = parseClientHello(hs.body);
  if (!hello) return bad("malformed-hello");
  if (hello.ech) return bad("ech");
  if (hello.sni.length !== 1) return bad(hello.sni.length ? "multiple-sni" : "no-sni");
  const name = hello.sni[0].replace(/[A-Z]/g, (c) => c.toLowerCase()); // ASCII only
  return name === expectedHost ? { status: "ok" } : bad("sni-mismatch");
}
