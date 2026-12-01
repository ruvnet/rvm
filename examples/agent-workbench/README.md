# RVM agent workbench

A local browser UI boots Debian ARM64 using Unkernel in a Web Worker. The terminal, coding client and Ruflo process run inside the guest as the Debian user. The example runs alongside RVM's Rust crates. It does not implement the RVM kernel's capability or witness policies.

![Where the agent processes, RVF store, checkpoint and activity live](workbench.svg)

[Launch on Cloudflare](https://rvm-agent-workbench.ruv.workers.dev/) · [Embedded workspace](https://rvm-agent-workbench.ruv.workers.dev/embed) · [Screenshot](workbench.png) · [Delivery and benchmarks](cloudflare/README.md)

## Embedded Linux in ChatGPT

The **RVM Linux for Web** plugin embeds this workbench directly in a conversation. Ask it to open a Linux workspace. The visible tool card starts Debian and displays an interactive terminal. The **Open terminal** button also starts or reopens the guest manually. Run `uname -srm` and `id -u` to read the guest kernel and user ID. The guest runs in a browser worker and reads the Debian and tools disks on demand. Opening an unrelated conversation or loading the widget shell alone allocates no guest. In browsers without shared memory the worker can exchange messages with a single virtual CPU. WebAssembly JSPI and a compatible browser are required.

To connect your own account on the web, open **ChatGPT → Plugins → + → Add custom MCP server**. Enter `https://rvm-agent-workbench.ruv.workers.dev/mcp`, select no authentication, and create and install the plugin. In a new Work chat, select it with `@`. An owner-private MCP-enabled ChatGPT Site can also provision a web app and its plugin. The [portable ZIP](chatgpt-plugin/) is a desktop distribution.

The Streamable HTTP endpoint exposes two tools with no arguments. `open_linux_workspace` opens one Debian terminal. `open_unkernel_swarm` opens the three kernel swarm and runs a verified search. Input and output in the terminal stay inside the browser workspace. The widget includes a link to the standalone terminal for hosts that cannot embed it. In a modeled chat host using the production guest, the median click-to-shell time across three fresh contexts was 2.04 seconds at 390 px using message transport, and 2.03 seconds on desktop using shared memory.

## Workspace pages

### Unkernel swarm

Open the [Swarm tab](https://rvm-agent-workbench.ruv.workers.dev/#swarm) and select **Start swarm**, or ask **RVM Linux for Web** to create one in ChatGPT. The tab opens with a planned topology. Starting it boots the leader if needed and provisions two Unkernel workers. Each worker has one CPU, 256 MiB of guest RAM, and a private writable filesystem. All three kernels can read the same immutable Debian and tools images. Total configured guest RAM is 1.5 GiB with the default leader, plus browser overhead.

Select **Run search** to see each shard leave the leader and return from its worker. The coordinator emits these events while the job runs. **Replay flow** plays the recorded dispatches, replies and reduction at a fixed pace. The completed job supplies the measured WireGuard byte counts. Select a kernel to inspect its identity and open its terminal. **Verification** shows the ranked results and downloadable receipt, and **Events** lists the session milestones. Swarm and Terminal control the same running guests.

**Configure run** changes the seed and shard size. **Run laboratory** keeps the latest 20 verified receipts in this browser. Compare two runs to check their inputs, result hashes, durations and encrypted transfer counts. **Rerun selected** restores the recorded inputs.

**Benchmark 3 runs** measures three sequential searches on the same swarm and reports each verified sample, the median and range. Worker boot and mesh setup are measured once per swarm. **Run failure drill** terminates the selected worker’s search process before dispatch. **Restart and rerun** rebuilds the mesh and verifies the saved search again.

![The Swarm tab after a verified 512 vector search, showing both WireGuard links, the top five matches and three MetaHarness receipts.](swarm-workbench.webp)

| Role | WireGuard address | Work |
| --- | --- | --- |
| Leader | `10.78.0.1` | Dispatch two search tasks, verify each shard, merge the winners and check the receipt chain |
| Worker 1 | `10.78.0.2` | Rank the first shard |
| Worker 2 | `10.78.0.3` | Rank the second shard |

WireGuard encrypts traffic between the kernels. Browser pipes carry the encrypted UDP packets between fixed guest endpoints on the same device. The compute processes run as UID 1000. Each worker accepts a bounded vector search from the leader on its tunnel address. The swarm works without a Wisp relay, model account or provider calls.

**Run search** ranks seeded 12-dimensional vectors. Choose 16 to 4,096 vectors per worker. The bundled `@metaharness/harness` verifies each worker’s best five matches against an exhaustive local reference, then checks the merged result. The run receipt includes three hash-linked records, both worker identities and measured WireGuard RX/TX deltas. This reference check intentionally repeats the computation to verify correctness.

To verify isolation, run `cat /proc/sys/kernel/random/boot_id` in each swarm terminal. The three IDs should differ. **Stop swarm** removes the tunnels, closes the three role terminals and shuts down both worker kernels. Ordinary workspace terminals stay open.

| Page | What you can do |
| --- | --- |
| [Agents](https://rvm-agent-workbench.ruv.workers.dev/#agents) | Select Codex or Claude Code. **Inspect client** reads the installed version and executable path from Debian. Launch the client with Ruflo registered over stdio. |
| [Swarm](https://rvm-agent-workbench.ruv.workers.dev/#swarm) | Start and stop the swarm, follow shard dispatch and return, select a kernel, and inspect its verified search results. |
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

**Launch agent** registers the guest Ruflo executable with the selected CLI and attaches an interactive PTY. For a live provider session, enter your trusted Wisp WebSocket endpoint before boot, then authenticate in the guest terminal. A blank endpoint keeps the guest offline. Model calls use the provider account. Agent approvals and sandbox settings retain their CLI defaults.

**RVF memory** imports a vector store into the guest user's home as `memory.rvf`. **Export guest RVF** reads the guest file back, validates it using RuVector's WASM store reader and downloads the bytes. The file limit is 16 MiB. **Checkpoint RVF** saves the verified bytes in IndexedDB and restores them on the next boot at the same origin. **Forget checkpoint** removes that copy. Other guest changes and logins are ephemeral.

## Verify

```sh
npx playwright install chromium
npm test
```

Set `CHROMIUM_PATH` to use an existing compatible Chromium. The test uses the prepared images, a real browser worker, an actual RVF fixture and the packaged Ruflo process. A second test drives the real Claude CLI from the visible terminal using a deterministic Messages API fixture inside the guest. It checks the returned MCP payload against the file written by Claude. For live provider acceptance, launch a client, authenticate and ask it to call Ruflo's agent list tool and write the result into `agents.json`. Inspect the tool call and read the file in the guest shell. This last step requires a reachable provider and an authorized account.

The tool disk is roughly 2 GB on the host. The browser reads it on demand using HTTP ranges. The guest requests 1 GiB of memory. These tests target desktop Chromium.
