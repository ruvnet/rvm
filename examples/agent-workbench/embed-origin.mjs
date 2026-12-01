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
  // Judge the text as typed: the URL parser silently drops or maps characters
  // (zero-width spaces, IDNA, userinfo), so the result could differ from what
  // the operator wrote. Printable ASCII and a plain host[:port] authority only.
  const m = /^https?:\/\/([A-Za-z0-9.-]+)(:\d+)?([\/?#][\x21-\x7e]*)?$/.exec(
    raw,
  );
  if (!m) return "";
  try {
    const url = new URL(raw);
    // The parser must not have rewritten the host (127.1, 0x7f.1, ...).
    if (url.hostname !== m[1].toLowerCase()) return "";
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

// Returns the space-joined origin list, ready for frame-ancestors. Only ASCII
// space, tab, newline and comma separate entries; any other character (such as
// a Unicode space) makes its entry invalid and so drops the whole value.
export function embedParent(raw) {
  if (raw == null) return "";
  const text = String(raw);
  if (text.length > 1024) return "";
  const origins = [];
  for (const entry of text.split(/[ \t\r\n,]+/)) {
    if (!entry) continue;
    const origin = oneOrigin(entry);
    if (!origin) return "";
    if (origins.includes(origin)) continue;
    // Stop at the first excess origin instead of validating the rest.
    if (origins.length === MAX_EMBED_ORIGINS) return "";
    origins.push(origin);
  }
  return origins.join(" ");
}

// The origins whose pages may talk to the bridge. frame-ancestors cannot say
// "direct parent only": it admits every origin listed, at any depth, so extra
// ancestors added for a nested embed must not widen who can drive the guest.
// BRIDGE_PARENT, when set, is the list (same strict parser, and an invalid
// value means nobody). Otherwise only the FIRST EMBED_ORIGIN entry is the
// direct parent, so a single EMBED_ORIGIN behaves as it always did.
export function bridgeParents(embedRaw, bridgeRaw) {
  const explicit = bridgeRaw == null ? "" : String(bridgeRaw).trim();
  if (explicit) return embedParent(explicit);
  return embedParent(embedRaw).split(" ")[0];
}

// Body of /bridge-parents.json, which the bridge fetches from its own origin.
export function bridgeParentsJson(embedRaw, bridgeRaw) {
  const first = bridgeParents(embedRaw, bridgeRaw);
  return JSON.stringify({ v: 1, parents: first ? first.split(" ") : [] });
}
