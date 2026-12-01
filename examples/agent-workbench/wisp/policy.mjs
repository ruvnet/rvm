// Egress policy for the allowlisted Wisp proxy. Pure, no I/O, no environment.
//
// Rule: REJECT, never normalize. The host from a Wisp CONNECT packet must be
// strict lowercase-able ASCII and, after ASCII lowercasing only, an EXACT member
// of ALLOWED_HOSTS. Nothing is canonicalized through URL, IDN or DNS logic, so
// a spelling that is not literally an allowed name (trailing dot, userinfo,
// punycode, decimal/hex/octal IP, subdomain, lookalike) cannot match.
// No environment variable or request field can extend the list: it is this
// constant, changed only by a reviewed commit.

// Exact hostnames only, TCP port 443 only. Each entry says which CLI needs it.
// Checked 2026-12-01 against cloudflare.com/ips-v4 and ips-v6: a Cloudflare
// Worker cannot dial entries marked CF (see README, "Where it can run").
export const ALLOWED_HOSTS = Object.freeze([
  // --- Claude Code ---
  "api.anthropic.com", // Messages API: every model call
  "console.anthropic.com", // OAuth token exchange and refresh for Claude login
  "claude.ai", // OAuth authorize and subscription login flow
  "platform.claude.com", // newer OAuth/console host the login flow redirects to
  // --- Codex CLI (all Cloudflare-fronted: needs the Node host) ---
  "api.openai.com", // model calls with an API key (CF)
  "auth.openai.com", // ChatGPT-account OAuth device/browser login (CF)
  "chatgpt.com", // ChatGPT-account backend used by Codex after login (CF)
  // --- GitHub Copilot CLI ---
  "github.com", // device-flow login (github.com/login/device/code, oauth/access_token)
  "api.github.com", // token exchange, user and entitlement lookup
  "api.githubcopilot.com", // Copilot chat/completions endpoint
  "api.individual.githubcopilot.com", // per-plan Copilot endpoint (individual)
  "api.business.githubcopilot.com", // per-plan Copilot endpoint (business)
  "copilot-proxy.githubusercontent.com", // Copilot model proxy
]);

export const ALLOWED_PORTS = Object.freeze([443]);

export const REASON = Object.freeze({
  malformed: "malformed",
  ipLiteral: "ip-literal",
  notAllowed: "host-not-allowed",
  badPort: "port-not-allowed",
  privateAddress: "private-address",
});

// Bytes of a CONNECT hostname -> string, or null. Fatal UTF-8 decode, then the
// result must be pure ASCII: IDN must arrive as punycode, and punycode never
// equals an allowed name.
export function decodeHost(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > 253)
    return null;
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  return /^[\x21-\x7e]+$/.test(text) ? text : null;
}

// A name that is, or could be parsed by a resolver or inet_aton as, an address.
// Applied only to produce a clearer refusal reason; membership alone is what
// actually admits a host, so a miss here cannot open anything.
function looksLikeIp(h) {
  if (h.includes(":")) return true; // IPv6, [v6], v4-mapped, host:port
  if (/^[0-9.]+$/.test(h)) return true; // dotted/decimal
  return /^0x[0-9a-f.x]*$/i.test(h); // hex forms
}

// -> { ok: true, host } | { ok: false, reason }
export function checkTarget(rawHost, port, hosts = ALLOWED_HOSTS, ports = ALLOWED_PORTS) {
  const text = typeof rawHost === "string" ? rawHost : decodeHost(rawHost);
  if (text === null || text === "" || text.length > 253 || !/^[\x21-\x7e]+$/.test(text))
    return { ok: false, reason: REASON.malformed };
  const host = text.replace(/[A-Z]/g, (c) => c.toLowerCase()); // ASCII only
  if (looksLikeIp(host)) return { ok: false, reason: REASON.ipLiteral };
  if (!hosts.includes(host)) return { ok: false, reason: REASON.notAllowed };
  if (!Number.isInteger(port) || !ports.includes(port))
    return { ok: false, reason: REASON.badPort };
  return { ok: true, host };
}

// ---- resolved-address vetting (for hosts that can dial a vetted IP) ----

function parseV4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : null;
}

// Expand an IPv6 text address to 8 groups, or null.
function parseV6(input) {
  let s = input.split("%")[0].toLowerCase();
  let tail = null;
  const lastColon = s.lastIndexOf(":");
  if (lastColon >= 0 && s.slice(lastColon + 1).includes(".")) {
    const v4 = parseV4(s.slice(lastColon + 1));
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    s = s.slice(0, lastColon + 1) + "0:0";
  }
  const parts = s.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const rest = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const fill = parts.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < (parts.length === 2 ? 1 : 0)) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...rest];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g)))
    return null;
  const out = groups.map((g) => parseInt(g, 16));
  if (tail) {
    out[6] = tail[0];
    out[7] = tail[1];
  }
  return out;
}

const V4_BLOCKED = [
  [0, 0, 0, 0, 8], // "this network"
  [10, 0, 0, 0, 8], // RFC1918
  [100, 64, 0, 0, 10], // CGNAT (tailnets, carrier NAT)
  [127, 0, 0, 0, 8], // loopback
  [169, 254, 0, 0, 16], // link-local, cloud metadata 169.254.169.254
  [172, 16, 0, 0, 12], // RFC1918
  [192, 0, 0, 0, 24], // IETF protocol assignments
  [192, 0, 2, 0, 24], // TEST-NET-1
  [192, 88, 99, 0, 24], // 6to4 relay anycast
  [192, 168, 0, 0, 16], // RFC1918
  [198, 18, 0, 0, 15], // benchmarking (the guest's placeholder range)
  [198, 51, 100, 0, 24], // TEST-NET-2
  [203, 0, 113, 0, 24], // TEST-NET-3
  [224, 0, 0, 0, 4], // multicast
  [240, 0, 0, 0, 4], // reserved and broadcast
];

function v4Blocked(o) {
  const n = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
  return V4_BLOCKED.some(([a, b, c, d, bits]) => {
    const base = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === (base & mask);
  });
}

// true when the address must not be dialed. Unparsable input counts as blocked.
export function isBlockedAddress(addr) {
  if (typeof addr !== "string") return true;
  const v4 = parseV4(addr);
  if (v4) return v4Blocked(v4);
  const g = parseV6(addr);
  if (!g) return true;
  const zeroTo = (n) => g.slice(0, n).every((x) => x === 0);
  if (zeroTo(7) && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
  // IPv4-embedded forms: judge the embedded v4.
  const embedded = [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255];
  if (zeroTo(5) && g[5] === 0xffff) return v4Blocked(embedded); // ::ffff:a.b.c.d
  if (zeroTo(4) && g[4] === 0xffff && g[5] === 0) return true; // SIIT ::ffff:0:a.b.c.d
  if (zeroTo(6)) return true; // deprecated ::a.b.c.d compatible form
  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // NAT64 64:ff9b::/96 and /48
  if (g[0] === 0x2002) return v4Blocked([g[1] >> 8, g[1] & 255, g[2] >> 8, g[2] & 255]); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  if ((g[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
  return false;
}

// Every address a name resolved to must pass; one bad answer blocks the host
// (an attacker-controlled record set could mix public and private answers).
export function vetResolved(addrs) {
  if (!Array.isArray(addrs) || addrs.length === 0)
    return { ok: false, reason: REASON.privateAddress };
  return addrs.every((a) => !isBlockedAddress(a))
    ? { ok: true, addrs }
    : { ok: false, reason: REASON.privateAddress };
}
