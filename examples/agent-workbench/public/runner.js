const example = [
  'import os from "node:os";',
  "",
  'console.log("Hello from Unkernel");',
  'console.log(os.type(), os.arch(), "· Node", process.versions.node);',
  "",
].join("\n");

export function initRunner({ getDocument, openExample, task, run }) {
  const panel = document.querySelector("#code-runner");
  panel.innerHTML = `<div class="runner-bar"><strong>Guest runner</strong>
    <button id="open-example" type="button">Open example</button>
    <button id="run-js" type="button">Run JavaScript</button></div>
    <output id="run-result" aria-live="polite"></output><pre id="run-output" hidden></pre>`;
  const result = panel.querySelector("output"),
    output = panel.querySelector("pre");
  panel.querySelector("#open-example").onclick = () => openExample(example);
  panel.querySelector("#run-js").onclick = () => {
    const { name, text } = getDocument();
    if (!/\.(?:js|mjs|cjs)$/i.test(name)) {
      result.textContent = "Open a JavaScript file or choose Open example.";
      return;
    }
    return task(async (current) => {
      const start = performance.now();
      result.textContent = "Running " + name + " inside Debian…";
      output.hidden = true;
      try {
        // Fixed command. Source crosses the process boundary only as stdin.
        const args = [
          "-ec",
          'umask 077; test ! -L workspace; mkdir -p workspace; cd workspace; exec timeout -k 1 10 /opt/rvm/bin/node "$@" - 2>&1',
          "runner",
        ];
        if (name.endsWith(".mjs")) args.push("--input-type=module");
        if (name.endsWith(".cjs")) args.push("--input-type=commonjs");
        const stdout = await run("/bin/sh", args, {
          input: new TextEncoder().encode(text),
          maxBuffer: 32768,
        });
        if (!current()) return;
        result.textContent =
          name +
          " · Exit 0 · " +
          ((performance.now() - start) / 1000).toFixed(2) +
          " s";
        output.textContent = stdout || "(no output)";
      } catch (error) {
        if (!current()) return;
        result.textContent = name + " · Run failed";
        output.textContent = error.message;
      } finally {
        if (current()) output.hidden = false;
        else result.textContent = "Run interrupted by workspace stop.";
      }
    });
  };
  const tryExample = document.querySelector("#try-example");
  tryExample.disabled = false;
  tryExample.onclick = async () => {
    tryExample.disabled = true;
    try {
      const boot = document.querySelector("#boot");
      if (!boot.disabled) await boot.onclick();
      if (document.querySelector("#state").textContent !== "Ready") return;
      document.querySelector("#tab-editor").click();
      openExample(example);
      if (getDocument().text === example) {
        await panel.querySelector("#run-js").onclick();
      } else {
        result.textContent =
          "Your example has edits. Review them, then choose Run JavaScript.";
        output.hidden = true;
      }
      panel.scrollIntoView({ block: "center" });
    } finally {
      tryExample.disabled = false;
    }
  };
}
