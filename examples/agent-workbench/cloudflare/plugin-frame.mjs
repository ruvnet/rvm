import { embedParent } from "./embed-origin.mjs";
// The guest page is separate from the MCP widget that ChatGPT hosts.
export function frameAncestors(chatgpt, embedOrigin) {
  const parents = ["'self'"];
  if (chatgpt)
    parents.push(
      "https://chatgpt.com",
      "https://rvm-linux-web.ruv.chatgpt.site",
      "https://web-sandbox.oaiusercontent.com",
      "https://*.web-sandbox.oaiusercontent.com",
    );
  const parent = embedParent(embedOrigin);
  if (parent) parents.push(parent);
  return "frame-ancestors " + parents.join(" ");
}
