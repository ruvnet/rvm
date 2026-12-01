// Loaded only by the profile builder in the local asset server process.
import { subscribe } from "node:diagnostics_channel";
import { appendFileSync, readFileSync } from "node:fs";
subscribe("http.server.response.finish", ({ request, response }) => {
  if (
    !(request.originalUrl || request.url).startsWith("/images/") ||
    response.statusCode !== 206
  )
    return;
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
    response.getHeader("Content-Range"),
  );
  if (match)
    appendFileSync(
      process.env.RVM_TRACE,
      JSON.stringify([
        readFileSync(process.env.RVM_PHASE, "utf8").trim(),
        request.originalUrl || request.url,
        Number(match[1]),
        Number(match[2]) + 1,
      ]) + "\n",
    );
});
