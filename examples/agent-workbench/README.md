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

**Launch agent** registers the guest Ruflo executable with the selected CLI and attaches an interactive PTY. For a live provider session, enter your trusted Wisp WebSocket endpoint before boot, then authenticate in the guest terminal. A blank endpoint keeps the guest offline. Model calls use the provider account. Agent approvals and sandbox settings retain their CLI defaults.

**RVF memory** imports a vector store into the guest user's home as `memory.rvf`. **Export guest RVF** reads the guest file back, validates it using RuVector's WASM store reader and downloads the bytes. The file limit is 16 MiB. **Checkpoint RVF** saves the verified bytes in IndexedDB and restores them on the next boot at the same origin. **Forget checkpoint** removes that copy. Other guest changes and logins are ephemeral.

## Verify

```sh
npx playwright install chromium
npm test
```

Set `CHROMIUM_PATH` to use an existing compatible Chromium. The test uses the prepared images, a real browser worker, an actual RVF fixture and the packaged Ruflo process. A second test drives the real Claude CLI from the visible terminal using a deterministic Messages API fixture inside the guest. It checks the returned MCP payload against the file written by Claude. For live provider acceptance, launch a client, authenticate and ask it to call Ruflo's agent list tool and write the result into `agents.json`. Inspect the tool call and read the file in the guest shell. This last step requires a reachable provider and an authorized account.

The tool disk is roughly 2 GB on the host. The browser reads it on demand using HTTP ranges. The guest requests 1 GiB of memory. These tests target desktop Chromium.

### Headless browser automation

[Run the preconfigured hosted check](https://github.com/ruvnet/rvm/actions/workflows/headless-workbench.yml) from the Actions tab with **Run workflow** (requires repository write access). It boots the public workbench in Chromium, verifies Debian via the terminal and opens Agents. Download **workbench-result** for the screenshot and JSON receipt. The job uses Chrome from the GitHub runner image and prints its version. When Chrome is unavailable, it installs the pinned Chromium headless shell and caches it. It also runs automatically on main when the runner, preset or workflow changes.

From this directory, run `npm ci`, `npx playwright install chromium`, then
`npm run --silent headless -- --screenshot workbench.png`. Chromium runs on
your machine or CI runner. It opens the hosted workbench in a fresh browser
context, boots Debian and reads its version through the guest terminal. The
command prints a JSON receipt and exits with a failure status if a check fails.
Use `--url http://127.0.0.1:4173/` for a local workbench.

For custom steps, pass `--script ./workflow.mjs`. This file runs on the host
with your Node account permissions. For example, the following workflow opens
the agent view and returns the accessible page heading.

```js
export default async function ({ page }) {
  await page.locator('nav a[href="#agents"]').click();
  const heading = page.getByRole("heading", { name: "Agents", exact: true }).first();
  await heading.waitFor();
  return { heading: await heading.innerText() };
}
```

## Shared MCP filesystem

1. Open [Agents](https://rvm-mcpfs-preview.ruv.workers.dev/#agents), boot Debian and select **Mount local MCPFS fixture**. Launch Codex or Claude Code. New clients receive a process scoped MCP server called `cognitum` alongside Ruflo. In a connected session, ask it to read the demo episode with sequence 7. The expected result is `episode:demo:7`.
2. Open [Swarm](https://rvm-mcpfs-preview.ruv.workers.dev/#swarm) **in the same tab**. Select **Start swarm**, then **Run mounted episode**. The leader reads the episode and skill once and invokes a distinct bounded read for each worker. Two independent Debian kernels check the results over WireGuard. Open **Inspect episode receipt** for the three guest boot IDs, worker results, traffic counters and MetaHarness receipts.
3. Select **Unmount** to end the session. Each mount has its own generation. Previously launched coding clients lose access and must be relaunched to use a new mount. Stopping the workspace closes the swarm and the mount.

The Debian workspace reserves 1 GiB for the leader and 256 MiB for each of the two optional workers. Only the leader installs the guest package. Ordinary boots do not fetch it. Remounting in the same guest verifies the installed executables and Wasm against the package checksums and fetches the archive again if a file has changed. The Rust adapter checks both the session generation and the opened file's Linux mount ID before invoking the FUSE driver.

Every guest process with the workspace user's permissions, including Ruflo, can also use the mounted files directly. [Open the terminal fixture](https://rvm-mcpfs-preview.ruv.workers.dev/?mcpfs=fixture#terminal) and run these commands after mounting.

```sh
cat /mnt/cognitum/resources/episode/fixture/demo
cat /mnt/cognitum/skills/fixture/inspect/SKILL.md
/mnt/cognitum/tools/read_episode --id=demo --sequence=7
```

The fixture is a Rust stdio server compiled to WASI Preview 1. A native Rust Wasmi interpreter starts the fixed module with standard streams. It passes no environment, preopened directories or network handles. The module serves one synthetic episode, one skill and one scoped read tool. The process checks the requested episode on every call. The native Rust verifier checks distinct responses, requires an explicit denial for a private episode and reports nearest rank p50 and p95. Mount startup includes the optional package download, digest verification, guest installation and discovery. Memory is the change in guest `MemAvailable` across activation, including cache. **Unmount** waits for the mount process and its stdio child to exit. **Stop** also tears down the guest.

To build the optional package on Debian 13 ARM64, install Rust with the `aarch64-unknown-linux-gnu` and `wasm32-wasip1` targets, a C compiler, OpenSSL development headers, pkg-config, Git, curl, binutils and dpkg. Run the following from the workbench directory after preparing the normal workbench and Chromium.

```sh
bash mcpfs/package.sh
MCPFS_E2E=1 npx playwright test tests/mcpfs.spec.js tests/agent-mount.spec.js tests/swarm-mcpfs.spec.js
```

The package pins MCPFS to `48b359f59fb58b7d679594d42dadaa205fd2e62c` and verifies Debian's ARM64 fuse3 archive before extracting its helper. The driver also serves as the invocation helper. The shipped guest provides Bash, glibc and OpenSSL. The mount and verification path runs entirely from the packaged Rust executables, the Wasm module and the Debian FUSE helper. The fixture requires no guest relay or host filesystem driver. Build output stays outside both EROFS images.

For a local session, open `/#agents`, `/#swarm` or `/?mcpfs=fixture#terminal`. The coding client tests drive the packaged Codex app server directly and give the packaged Claude Code client a deterministic loopback provider. Both use the guest FUSE path. The Cloudflare preview handler is a separate Rust crate compiled to WebAssembly. To publish with a configured account, install the `wasm32-unknown-unknown` target and `cargo install --locked worker-build --version 0.9.0`, then run `npx --yes wrangler@4.169.1 deploy --config cloudflare/wrangler.mcpfs.jsonc` after packaging. The preview serves the feature files and reuses the existing workbench's immutable runtime and disk release through a read only service binding. Remove the preview route or roll back its Worker version to withdraw the experiment.

A production Cognitum mount requires a server side broker that authenticates the workspace, limits each tool and resource to its scope, audits decisions and revokes the session. The fixture carries no service credentials.
