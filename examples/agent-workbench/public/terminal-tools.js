import { ensureNpx } from "./guest-assets.js";

const tools = {
  latest: {
    label: "npx ruflo@latest",
    program: new URL("./guest-programs/ruflo-latest.mjs", import.meta.url),
    description:
      "Install npx in this guest. Resolving the latest Ruflo version requires a Wisp relay configured before boot.",
  },
  defense: {
    label: "Ruflo AI Defense",
    program: new URL("./guest-programs/ai-defense.mjs", import.meta.url),
    description:
      "Scan one line at a time for prompt manipulation and personal data using the installed AI Defense engine.",
  },
  fann: {
    label: "ruv-fann",
    program: new URL("./guest-programs/fann.mjs", import.meta.url),
    description:
      "Run dense neural inference and train a small linear model with the guest WASM runtime.",
  },
  offline: {
    label: "Ruflo (installed)",
    description:
      "Show the installed Ruflo CLI commands, then continue in a guest shell.",
  },
};

async function loadProgram(url) {
  const response = await fetch(url);
  if (!response.ok) throw Error("Guest tool source could not be loaded.");
  return response.text();
}

export function initToolLauncher({ open, guestReady, run }) {
  const mount = document.getElementById("terminal-tools");
  mount.innerHTML = `<form id="tool-form"><label for="terminal-tool">Terminal tool</label>
    <select id="terminal-tool"></select><button id="launch-terminal-tool" type="submit">Launch tool</button></form>
    <p id="terminal-tool-hint"></p><output id="terminal-tool-status" role="status"></output>`;
  const select = mount.querySelector("select"),
    hint = mount.querySelector("p"),
    button = mount.querySelector("button"),
    status = mount.querySelector("output"),
    state = document.getElementById("state");
  let busy = false,
    generation = 0;
  for (const [key, tool] of Object.entries(tools))
    select.add(new Option(tool.label, key));
  function sync() {
    button.disabled = busy || !guestReady();
    hint.textContent = tools[select.value].description;
  }
  select.onchange = () => {
    status.textContent = "";
    sync();
  };
  new MutationObserver(() => {
    generation++;
    sync();
  }).observe(state, { childList: true });
  new MutationObserver(sync).observe(document.getElementById("agent"), {
    attributes: true,
    attributeFilter: ["disabled"],
  });
  mount.querySelector("form").onsubmit = async (event) => {
    event.preventDefault();
    if (busy || !guestReady()) return;
    const current = generation,
      key = select.value,
      tool = tools[key];
    busy = true;
    sync();
    status.textContent = "Opening " + tool.label + "…";
    try {
      let file = "/bin/sh",
        args;
      if (key === "latest") {
        await ensureNpx(run);
        const relay = !!document.getElementById("proxy").value.trim();
        // npx keeps its own normal package confirmation and registry resolution.
        args = [
          "-c",
          relay
            ? 'printf "%s\\n" "$ npx ruflo@latest"; /opt/rvm/bin/node --input-type=module --eval "$1"; code=$?; printf "npx exited %s\\n" "$code"; exec /bin/sh -i'
            : 'printf "npx version "; npx --version; printf "%s\\n" "Offline guest. Configure a Wisp relay before boot to run npx ruflo@latest." "Use ruflo for the installed release."; exec /bin/sh -i',
        ];
        if (relay) args.push("ruflo-launch", await loadProgram(tool.program));
      } else if (tool.program) {
        file = "/opt/rvm/bin/node";
        args = [
          "--input-type=module",
          "--eval",
          await loadProgram(tool.program),
        ];
      } else args = ["-c", "/opt/rvm/bin/ruflo --help; exec /bin/sh -i"];
      if (generation !== current || !guestReady())
        throw Error("The workspace changed during launch.");
      await open(file, args, { label: tool.label });
      if (generation === current)
        status.textContent = "Opened " + tool.label + " terminal.";
    } catch (error) {
      if (generation === current)
        status.textContent =
          "Could not open " + tool.label + ": " + error.message;
    } finally {
      busy = false;
      sync();
    }
  };
  sync();
}
