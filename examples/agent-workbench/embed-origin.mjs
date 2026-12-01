// The only origin allowed to frame the HTML pages, or "" for same-origin only.
// Accepts an https origin, or http on exactly localhost / 127.0.0.1. Anything
// else, including unparsable values, is ignored rather than failing requests.
export function embedParent(raw) {
  try {
    const url = new URL(String(raw ?? ""));
    const local = ["localhost", "127.0.0.1"].includes(url.hostname);
    if (url.protocol === "https:" || (url.protocol === "http:" && local))
      return url.origin;
  } catch {
    /* ignored below */
  }
  return "";
}
