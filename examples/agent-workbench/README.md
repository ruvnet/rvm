# RVM agent workbench

A local browser UI boots Debian ARM64 using Unkernel in a Web Worker. The terminal, coding client and Ruflo process run inside the guest as the Debian user. The example runs alongside RVM's Rust crates. It does not implement the RVM kernel's capability or witness policies.

![Where the agent processes, RVF store, checkpoint and activity live](workbench.svg)

[Launch on Cloudflare](https://rvm-agent-workbench.ruv.workers.dev/) · [Embedded workspace](https://rvm-agent-workbench.ruv.workers.dev/embed) · [Screenshot](workbench.png) · [Delivery and benchmarks](cloudflare/README.md)

## Workspace pages

| Page | What you can do |
| --- | --- |
| [Agents](https://rvm-agent-workbench.ruv.workers.dev/#agents) | Select Codex or Claude Code. **Inspect client** reads the installed version and executable path from Debian. Launch the client with Ruflo registered over stdio. |
| [Terminal](https://rvm-agent-workbench.ruv.workers.dev/#terminal) | Open up to eight concurrent guest shells, coding clients, and tool sessions. Each tab has its own input, scrollback, search, and transcript export. |
| [Memory](https://rvm-agent-workbench.ruv.workers.dev/#memory) | Import, export, checkpoint and restore RVF stores. **Inspect stores** compares the guest file and the browser checkpoint by vector count, byte length and SHA256 digest. |
| [Activity](https://rvm-agent-workbench.ruv.workers.dev/#activity) | Filter this tab’s recent events by text or source. **Export visible events** downloads only the matching records as JSON, newest first. The tab retains up to 40 events. |
| [Network](https://rvm-agent-workbench.ruv.workers.dev/#network) | Set a Wisp relay before boot or leave the guest offline. **Inspect guest network** reads interface byte counters and IPv4 routes from the running guest. |

Use the sidebar to move between pages without restarting the guest. The [editor](https://rvm-agent-workbench.ruv.workers.dev/#editor) and [changes view](https://rvm-agent-workbench.ruv.workers.dev/#changes) support direct links too. Existing [console links](https://rvm-agent-workbench.ruv.workers.dev/#console) open Terminal.

## Terminal sessions

Boot the guest, open **Terminal**, and choose **New shell**. Each tab has its own shell process, working directory, environment and command output. A command keeps running when you switch tabs. All ordinary shells use the same guest filesystem, so a file saved in one is available in the others. **Close tab** closes that PTY. **Stop** shuts down the guest and all its sessions.

| Tool option | What runs inside Debian |
| --- | --- |
| `npx ruflo@latest` | Installs npm/npx on demand. With a Wisp relay configured before boot, it resolves the registry’s current release. An exact version, tarball URL and SHA512 match lets npx run the bundled copy. A changed release follows npm’s usual install and confirmation flow. Offline, the launcher displays the npx version and opens a shell. |
| Ruflo (installed) | Opens help for the Ruflo CLI on the guest tools image. Use this for a repeatable, offline launch. |
| Ruflo AI Defense | Scans each entered line inside Debian for manipulation patterns and personal data. Returns a JSON result with threat type and severity. Enter `.exit` to finish. |
| ruv-fann | Runs the installed neural network WASM package. Try `predict 1 2 3` to get `[3,5,7]` from the initial linear model. Enter `train [[1,2],[2,4]]` to train it, `model` to inspect it, or `.exit` to finish. |

The browser retrieves the pinned npm archive (2.59 MiB) on first use in a guest. WireGuard uses two pinned Debian packages (1.04 MiB combined). The workbench checks their lengths and SHA256 digests before installation. These package downloads use the workbench origin and are independent of the guest relay.

Choose an option and select **Launch tool**. The tool gets its own tab. To verify two shells are live, run `echo $$` in each tab and compare the two guest process IDs.

### Connect two peer terminals

Select **Open WireGuard peers** with two terminal slots available. The workbench installs the pinned ARM64 WireGuard tools and starts the two peer shells. Peer A uses `10.77.0.1` and peer B uses `10.77.0.2`. Select **Verify tunnel** to check the connection. Run this in peer A to inspect the remote service directly.

```sh
curl --noproxy '*' http://10.77.0.2:8080/
```

The response identifies peer B and shows peer A’s tunnel address as the client. The verification panel shows each peer’s public key, handshake time and transferred bytes. **Close peers** shuts down the pair while ordinary terminal tabs keep running.

Each peer shell runs as the Debian user in its own Linux network namespace. WireGuard encrypts traffic between the two namespaces over a private link inside this Debian guest. The peer shells share the guest kernel and filesystem. Wisp separately controls optional external networking for the ordinary guest sessions.

In three fresh Chromium sessions using the Cloudflare Dallas edge, the median time from **Open WireGuard peers** to two verified terminals was 8.20 seconds (range 7.59 to 8.55). **Verify tunnel** on a running pair took a median of 413 milliseconds (range 399 to 414). The first measurement includes package delivery and setup after guest boot. The second includes HTTP in both directions and reading WireGuard counters inside the guest.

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

**Launch agent** registers the guest Ruflo executable with the selected CLI (Codex, Claude Code or GitHub Copilot CLI; Copilot reads it from `~/.copilot/mcp-config.json`) and attaches an interactive PTY. For a live provider session, enter your trusted Wisp WebSocket endpoint before boot, then authenticate in the guest terminal. A blank endpoint keeps the guest offline. Model calls use the provider account. Agent approvals and sandbox settings retain their CLI defaults.

**RVF memory** imports a vector store into the guest user's home as `memory.rvf`. **Export guest RVF** reads the guest file back, validates it using RuVector's WASM store reader and downloads the bytes. The file limit is 16 MiB. **Checkpoint RVF** saves the verified bytes in IndexedDB and restores them on the next boot at the same origin. **Forget checkpoint** removes that copy. Other guest changes and logins are ephemeral.

## Verify

```sh
npx playwright install chromium
npm test
```

Set `CHROMIUM_PATH` to use an existing compatible Chromium. The test uses the prepared images, a real browser worker, an actual RVF fixture and the packaged Ruflo process. A second test drives the real Claude CLI from the visible terminal using a deterministic Messages API fixture inside the guest. It checks the returned MCP payload against the file written by Claude. For live provider acceptance, launch a client, authenticate and ask it to call Ruflo's agent list tool and write the result into `agents.json`. Inspect the tool call and read the file in the guest shell. This last step requires a reachable provider and an authorized account.

The tool disk is roughly 2 GB on the host. The browser reads it on demand using HTTP ranges. The guest requests 1 GiB of memory. These tests target desktop Chromium.

## Embed bridge

`/bridge` is a headless page for another origin to drive a full guest terminal over `postMessage` (contract `rvm.guest.v1`). It has no UI, boots the same guest as the studio, and is always offline. It answers only its direct parent: the origin of `location.ancestorOrigins[0]` (Chromium) must match `event.origin`, `event.source` must be `window.parent`, replies go to that exact origin, and a top-level page ignores and sends nothing. No credentials cross the bridge.

Parent to bridge (every message has `v:1`): `boot {cols 20..400, rows 5..200}`, `launch {agent: shell|claude|codex|copilot|ruflo}`, `input {data <= 65536 chars}`, `resize {cols, rows}`, `stop`, `ping`. Bridge to parent: `hello {isolated, supported, reason?}` (on load and on ping), `state {state: idle|booting|ready|launching|stopped|error, agent?, detail?}`, `output {data: ArrayBuffer}` (transferred) and `exit {agent, status}`. `launch` works repeatedly after `boot`: a new agent replaces the current one, and when an agent exits the shell is restored. `boot` and `resize` take integers only: `cols` 20 to 400 and `rows` 5 to 200. Values outside those ranges are not clamped; the whole message is ignored. If the guest shell itself exits, the bridge sends `exit {agent:"shell"}`, respawns it and reports `ready`, or reports `error` if it cannot (or the shell keeps dying). The bridge guest has 2 GiB of memory because Codex and Copilot unpack about 700 MB into its tmpfs; the studio guest stays at 1 GiB. `stop` during `booting` takes effect at once (`stopped`). At most one guest exists at a time: the abandoned boot is torn down first (guest creation cannot be aborted), so a `boot` sent meanwhile is answered with a busy `state` and starts when the old guest is gone (the latest wins, `stop` cancels it). If guest creation never returns, later boots stay queued until the page is reloaded. A boot that does not finish within 120 s ends in `state:error` (the guest is stopped); `error` accepts a new `boot`. A lifecycle command that cannot run now (for example `boot` while booting) is answered with the current state and `detail:"ignored <cmd> while <state>"`, never dropped silently. A shell that exits more than five times in 10 s, or any failed respawn, stops the guest and reports `error`; agents exiting normally never count. Optional flow control: once the parent has sent `ack {bytes}` (integer 1 to 2^31, bytes of `output` it has consumed), the bridge pauses reading the PTY while more than 4 MiB of output is unacknowledged. A parent that never sends `ack` gets unlimited output, as before. Input is rate limited and other invalid messages are ignored.

Frame it with `allow="cross-origin-isolated"` from a parent served with COOP `same-origin` and COEP `require-corp`. The Worker only lets other origins frame HTML when `EMBED_ORIGIN` is set to that parent (for example `https://pro.cognitum.one`). If the parent is itself framed, list every ancestor, space- or comma-separated, at most four, direct parent FIRST (for example `https://pro.cognitum.one https://cognitum.one`). `frame-ancestors` admits every listed origin at any depth, so the bridge pins its own direct parent separately: only the first `EMBED_ORIGIN` entry (or `BRIDGE_PARENT`, same syntax, when set) may talk to it; a listed ancestor framing the guest directly gets no handshake. The list reaches the page as `/bridge-parents.json`; locally set the same variable for `server.mjs`. Tests: `npx playwright test tests/bridge.spec.js`.
