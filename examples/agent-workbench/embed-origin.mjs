// The origins allowed to frame the HTML pages, or "" for same-origin only.
// Accepts one origin or a space- or comma-separated list of at most four.
// Each is an https origin, or http on exactly localhost / 127.0.0.1.
// CSP frame-ancestors is checked against every ancestor, so a page embedded
// two levels deep (pro.cognitum.one inside cognitum.one) needs both listed.
// The value is placed in a CSP source list, so anything that is not a plain
// host[:port] origin (wildcards, `;`, a trailing dot, userinfo) is rejected.
// One invalid entry, or more than four, drops the whole value: fail closed.
const MAX_EMBED_ORIGINS = 4;

function oneOrigin(raw) {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return "";
    const origin = url.origin;
    if (!/^https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*(:\d+)?$/.test(origin))
      return "";
    const local = ["localhost", "127.0.0.1"].includes(url.hostname);
    if (url.protocol === "https:" || (url.protocol === "http:" && local))
      return origin;
  } catch {
    /* rejected below */
  }
  return "";
}

// Returns the space-joined origin list, ready for frame-ancestors.
export function embedParent(raw) {
  if (raw == null) return "";
  const entries = String(raw)
    .split(/[\s,]+/)
    .filter(Boolean);
  if (!entries.length) return "";
  const origins = [];
  for (const entry of entries) {
    const origin = oneOrigin(entry);
    if (!origin) return "";
    if (!origins.includes(origin)) origins.push(origin);
  }
  return origins.length > MAX_EMBED_ORIGINS ? "" : origins.join(" ");
}
