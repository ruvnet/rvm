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
  if (embedOrigin) parents.push(new URL(embedOrigin).origin);
  return "frame-ancestors " + parents.join(" ");
}
