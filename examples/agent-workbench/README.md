# RVM agent workbench

A local browser UI boots Debian ARM64 using Unkernel in a Web Worker. The terminal, coding client and Ruflo process run inside the guest as the Debian user. The example runs alongside RVM's Rust crates. It does not implement the RVM kernel's capability or witness policies.

![Where the agent processes, RVF store, checkpoint and activity live](workbench.svg)

[Launch on Cloudflare](https://rvm-agent-workbench.ruv.workers.dev/) · [Embedded workspace](https://rvm-agent-workbench.ruv.workers.dev/embed) · [Screenshot](workbench.png) · [Delivery and benchmarks](cloudflare/README.md)

## Workspace pages

| Page | What you can do |
| --- | --- |
| [Agents](https://rvm-agent-workbench.ruv.workers.dev/#agents) | Select Codex or Claude Code. **Inspect client** reads the installed version and executable path from Debian. Launch the client with Ruflo registered over stdio. |
| [Terminal](https://rvm-agent-workbench.ruv.workers.dev/#terminal) | Work in the live guest shell or connected coding client. Search its scrollback, follow new output, or download the buffered transcript as plain text. |
| [Memory](https://rvm-agent-workbench.ruv.workers.dev/#memory) | Import, export, checkpoint and restore RVF stores. **Inspect stores** compares the guest file and the browser checkpoint by vector count, byte length and SHA256 digest. |
| [Activity](https://rvm-agent-workbench.ruv.workers.dev/#activity) | Filter this tab’s recent events by text or source. **Export visible events** downloads only the matching records as JSON, newest first. The tab retains up to 40 events. |
| [Network](https://rvm-agent-workbench.ruv.workers.dev/#network) | Set a Wisp relay before boot or leave the guest offline. **Inspect guest network** reads interface byte counters and IPv4 routes from the running guest. |

Use the sidebar to move between pages without restarting the guest. The [editor](https://rvm-agent-workbench.ruv.workers.dev/#editor) and [changes view](https://rvm-agent-workbench.ruv.workers.dev/#changes) support direct links too. Existing [console links](https://rvm-agent-workbench.ruv.workers.dev/#console) open Terminal.

## Try a task in the browser

1. Choose **Try guest example** to boot, open a sample, and run it in Debian with one click. Or boot the workspace directly. Open **Runtime diagnostics** to see browser compatibility, disk delivery, and the measured time through shell attachment.
2. Open **Commands** (Ctrl/Cmd+K), search for **Open runnable example**, then choose **Run JavaScript**. The editor runs the active buffer using Node inside Debian and displays the actual output and elapsed time. A run has a ten second guest time limit and a 32 KiB output limit.
3. Select a line in the editor and choose an agent task. Expand the request preview to inspect what the CLI will receive. **Ask in terminal** opens Codex or Claude with that context. The handoff receipt records the CLI connection. Agent responses appear in the terminal.
4. Review your working copy in **Changes**. Use **Save to guest** to write it to the workspace. JavaScript runs and file edits work offline after the guest assets load.

## Run

On Linux install Node 24+, npm 11+, GNU tar and erofs-utils. Allow about 8 GiB of free working space for packages, staging and images.

```sh
cd examples/agent-workbench
npm ci
npm run prepare:guest
npm start
```

Open http://127.0.0.1:4173 in a browser with WebAssembly JSPI and shared memory support. Choose **Boot workspace**. Image preparation downloads the versioned Debian release and ARM64 tools into a local cache. The server binds to loopback and serves byte ranges. No provider credentials are needed to boot.

**Code editor** opens UTF-8 files up to 64 KiB in the guest’s `~/workspace` directory. Switch among open file tabs, find text, and use Ctrl/Cmd+S to save. Working copies survive a refresh in the same browser tab. **Changes** compares the active draft with its last opened or saved version. If the terminal or an agent edits that file separately, the editor checks its content before replacing it. Copy a conflicting draft under a new name or close and reopen it to load the guest version.

**Ask in terminal** starts the selected coding CLI with your instruction and selected text as context. With no selection it includes the active buffer, up to 16 KiB. Review the agent’s actions in its terminal. Provider authentication and network access are required for model responses.

**Test Ruflo MCP** starts Ruflo over stdio, completes initialization, discovers tools and invokes its agent list tool. Later clicks reuse that guest process and issue a fresh MCP request. The terminal shows each response and request ID. Stopping the workspace ends the session.

**Launch agent** registers the guest Ruflo executable with the selected CLI and attaches an interactive PTY. For a live provider session, enter your trusted Wisp WebSocket endpoint before boot, then authenticate in the guest terminal. A blank endpoint keeps the guest offline. Model calls use the provider account. Agent approvals and sandbox settings retain their CLI defaults.

**RVF memory** imports a vector store into the guest user's home as `memory.rvf`. **Export guest RVF** reads the guest file back, validates it using RuVector's WASM store reader and downloads the bytes. The file limit is 16 MiB. **Checkpoint RVF** saves the verified bytes in IndexedDB and restores them on the next boot at the same origin. **Forget checkpoint** removes that copy. Other guest changes and logins are ephemeral.

## Verify

```sh
npx playwright install chromium
npm test
```

Set `CHROMIUM_PATH` to use an existing compatible Chromium. The test uses the prepared images, a real browser worker, an actual RVF fixture and the packaged Ruflo process. A second test drives the real Claude CLI from the visible terminal using a deterministic Messages API fixture inside the guest. It checks the returned MCP payload against the file written by Claude. For live provider acceptance, launch a client, authenticate and ask it to call Ruflo's agent list tool and write the result into `agents.json`. Inspect the tool call and read the file in the guest shell. This last step requires a reachable provider and an authorized account.

The tool disk is roughly 2 GB on the host. The browser reads it on demand using HTTP ranges. The guest requests 1 GiB of memory. These tests target desktop Chromium.
