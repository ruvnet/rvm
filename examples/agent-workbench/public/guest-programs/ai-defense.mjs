// Executed by Node inside Debian. Input stays on this PTY.
import { createInterface } from "node:readline";
import { createAIDefence } from "/opt/rvm/node_modules/@claude-flow/aidefence/dist/index.js";

const detector = createAIDefence({
  enableLearning: false,
  enablePIIDetection: true,
});
const lines = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
  terminal: false,
});
console.log("Ruflo AI Defense ready. Enter one line to scan, or .exit.");
for await (const text of lines) {
  if (text === ".exit") break;
  if (!text.trim()) continue;
  if (Buffer.byteLength(text) > 16384) {
    console.log("Select at most 16 KiB per scan.");
    continue;
  }
  try {
    const result = await detector.detect(text);
    console.log(
      JSON.stringify({
        safe: result.safe && !result.piiFound,
        piiFound: result.piiFound,
        threats: result.threats.map(({ type, severity }) => ({
          type,
          severity,
        })),
      }),
    );
  } catch (error) {
    console.error("Scan failed:", error.message);
  }
}
lines.close();
