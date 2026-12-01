// The only origin allowed to frame the HTML pages, or "" for same-origin only.
// Accepts a single https origin, or http on exactly localhost / 127.0.0.1.
// The value is placed in a CSP source list, so anything that is not one plain
// host[:port] origin (wildcards, `;`, `,`, spaces, a trailing dot) is rejected.
// Anything else, including unparsable values, is ignored rather than failing.
export function embedParent(raw) {
  try {
    const url = new URL(String(raw ?? ""));
    const origin = url.origin;
    if (!/^https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*(:\d+)?$/.test(origin))
      return "";
    const local = ["localhost", "127.0.0.1"].includes(url.hostname);
    if (url.protocol === "https:" || (url.protocol === "http:" && local))
      return origin;
  } catch {
    /* ignored below */
  }
  return "";
}
