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

## Network egress (opt-in, allowlisted Wisp)

By default the bridge guest has no network. `boot` may carry `net: {token}`, a session token minted by the Wisp service in [`wisp/`](wisp/). The bridge never accepts a URL from its parent: it builds `wss://<WISP_HOST>/wisp?t=<token>` from the constant `WISP_HOST` in `public/net-config.js` (empty in this repo, so an unconfigured build refuses `net` and boots offline with a `detail` note) and a token that matches a fixed format. Any other `net` value is dropped and the guest boots offline (`state.net` is `off`). `hello.net` says whether the build can offer a network; `state.net` says whether the current guest was booted with a token; it does not prove the Wisp connection succeeded (a spent or denied token still reports `on`).

The service is a Wisp v1 server (TCP only, UDP streams refused) that lets the guest reach only the provider endpoints the Claude Code, Codex and Copilot CLIs need, on port 443. The list is the single constant `ALLOWED_HOSTS` in `wisp/policy.mjs`, each entry justified in a comment; no variable or request field extends it. Two hosts run the same code. The Cloudflare Worker (`wisp/worker.mjs`, name `rvm-wisp-egress`) cannot dial Cloudflare-fronted hosts (Cloudflare blocks Workers `connect()` to its own ranges), which covers `api.openai.com`, `auth.openai.com` and `chatgpt.com`, so Codex needs the Node entry (`wisp/node-server.mjs`) on a VM or Cloud Run. Claude Code and Copilot work on either.

**Threat model.**

| Threat | Control |
| --- | --- |
| Open proxy: guest or script reaches arbitrary hosts, internal services or cloud metadata | Exact-host allowlist, port 443 only, IP literals refused in any spelling, no wildcards or normalization (`wisp/policy.test.mjs` has the adversarial table). On the Node entry the name is resolved once, every answer is checked against loopback, RFC1918, CGNAT, link-local and metadata, ULA, mapped and NAT64 forms, and the vetted IP is dialed, so DNS rebinding cannot swap the target. |
| DNS rebinding on the Worker | `connect()` dials by name, so the address cannot be pinned or checked. Mitigation is the exact allowlist (a rebinding needs control of an allowlisted provider's DNS) plus Cloudflare's own refusal to dial private and loopback ranges. Residual, accepted. |
| Another web page drives the proxy | The WebSocket upgrade must carry the workbench origin in `Origin` (the bridge page opens the socket, so this is the workbench origin, not the embedding parent). Browsers set it truthfully. |
| A script that forges `Origin` | Origin proves nothing against a non-browser. The real gate is an HMAC-signed token (`WISP_TOKEN_SECRET`, a Worker secret bound by name, never in source or logs), at most 3 socket opens per token, lifetime capped at one hour (default 10 minutes), reuse only within 5 minutes of the first open. Minting needs a bearer secret (`WISP_MINT_SECRET`, at least 32 characters and different from `WISP_TOKEN_SECRET`, else the endpoint answers 503) held by the backend that authenticated the user; a valid bearer is not rate limited (one backend mints for all users), wrong secrets are. A browser mint path (embed origin, CORS) exists but is off unless `ALLOW_BROWSER_MINT=1`; if enabled it only rate-limits, because a script can forge the origin. |
| Resource abuse | Per session: 16 streams, 60 new connections a minute, 256 MiB total (16 MiB per session on the Worker), 30 minutes, 120 s idle, 10 s connect timeout, per-stream CONTINUE credit (64 packets), write back-pressure. Admission order is stateless first: origin, then token signature and expiry, and only then the per-IP rate limit, the live-session lease and the open count, so an unauthenticated client cannot fill the limiter or the lease book. Per IP: 20 socket opens a minute (new IPs are refused, never evicted, if the limiter is ever full), and 10 failed or browser-path mints a minute (unknown keys share an overflow bucket at capacity). |
| Provider credentials | They are typed into the guest terminal and travel inside TLS to the provider. The proxy sees hostnames, byte counts and timing, never plaintext. The bridge sees no provider credential. |

**TLS gate.** The allowlist names the CONNECT host, but the guest does its own TLS, and a shared-IP host such as Cloudflare-fronted `chatgpt.com` would otherwise relay a ClientHello for any other site on those addresses. So no byte reaches the target until the first client bytes form a TLS ClientHello (reassembled across records and Wisp packets, at most about 16 KiB held) whose SNI is exactly the CONNECT host, ASCII case-insensitive. Non-TLS bytes, a missing or repeated SNI, ECH (the real name would be hidden; a client that sends ECH GREASE is refused too) and anything malformed close the stream with 0x48, and a stream with no ClientHello within 10 s times out. This does not stop a client that sends a correct ClientHello and then a mismatched HTTP `Host` inside TLS; that relies on the provider's edge refusing it.

**Token in the URL.** unkernel passes only a URL, so the token is in `?t=`. Nothing here logs request URLs, and the Worker has `observability` off; on Cloud Run request logs record the URL, so add a log exclusion for `httpRequest.requestUrl` on this service, and keep the access logs of any proxy in front free of query strings. The token is bound by its signature, a lifetime of at most an hour (default 10 minutes; longer-lived tokens are refused at verify time), and at most 3 socket opens, all within 5 minutes of the first (the guest network layer reconnects with the same URL, so strictly single-use would break reconnects). A token read from a log later is useless once that window has passed. Open counts are stored in Durable Object storage on the Worker, so a restart cannot revive a spent token.

**Live sessions.** At most 3 concurrent WebSockets per client (IPv6 clients are keyed on the /64) and 100 overall on the Worker, 50 on the Node entry; the lease is released on close and expires by itself otherwise. Where a socket exposes no send buffer (Workers), unsent bytes are modelled with an assumed 1 MiB/s drain and upstream reads pause above 1 MiB, which also caps throughput. That model cannot tell a client that never reads, so on the Worker every byte sent on a live session also counts against an isolate-wide pool of 48 MiB until that session ends (over budget closes the session with 1013), plus a 16 MiB cap per session; the worst case an isolate can be made to queue is therefore the pool, well under its 128 MiB. The price is that a long, busy session can be cut after about 16 MiB downloaded and must reconnect (3 opens per token within 5 minutes).

**Residual risks.** A guest, or an agent running in it, can send data to any allowlisted host: `github.com` and `api.github.com` accept attacker-owned accounts (gists, issues, repos), and the model APIs accept any API key, so the allowlist limits where data can go but is an exfiltration channel to those providers. The proxy lends its egress IP to those providers (rate limits and bans apply to it, and credential-stuffing against the login hosts is possible within the caps). On the Worker the download direction has no back-pressure (a Worker WebSocket exposes no send buffer), so a slow client is bounded only by the byte and time caps, and the 256 MiB cap may exceed what an isolate can buffer; lower it there if it shows up in testing. Session caps are per socket and per-IP counters live in one Durable Object's memory, so an eviction briefly resets them; a Workers invocation also has a small limit on connections waiting for headers (six), which bounds useful concurrency. Half-close from the guest does not reach the server (unkernel limitation), so a few HTTP/1.0 style exchanges can hang.

**Node host (Cloud Run or a VM).** `wisp/node-server.mjs` listens on `HOST`/`PORT` (loopback by default) and expects TLS to be terminated in front of it. On Cloud Run use a dedicated service account with no roles, ingress open only to the workbench's callers, a low max-instances and request timeout, and `TRUST_PROXY=1`; on a VM put it behind a TLS proxy. Treat the host's egress firewall as defense in depth: allow outbound TCP 443 only to the provider hosts above and DNS to the resolver, and deny RFC1918, link-local and the metadata address at the network layer (a VPC egress rule or a host firewall), so a bug in the process-level checks still cannot reach internal services.

**Who mints tokens.** The intended minter is the pro simulator server: it authenticates the user, holds `WISP_MINT_SECRET` as a server-side secret, calls `POST /token` with the bearer, and hands the token to the embed page, which passes it as `boot.net.token`. The secret never reaches a browser. This needs a token route on the simulator server (a follow-up in the pro repo, not part of this change); until then no token can be minted and the guest stays offline.

**Run and test locally.** `npm run test:wisp` runs the policy, Wisp framing and caps, token and gate, bridge validation and an integration test that drives unkernel's own `wispBackend` against the Node entry and a local TLS echo target (allowed host passes with a real TLS handshake; others are refused; a rebinding answer is refused). The Worker entry needs workerd and is not exercised by those tests; it was smoke tested by hand with `wrangler dev --local` (gating, token mint, and real TLS to `api.github.com` and `api.anthropic.com` through unkernel's client), which does not reproduce Cloudflare's production egress restrictions.

**Deploy (not run by this change).** Create a separate Worker `rvm-wisp-egress` from `wisp/wrangler.jsonc`: set `WORKBENCH_ORIGIN`, `WISP_TOKEN_SECRET`, `WISP_MINT_SECRET`; leave `workers_dev` false until reviewed; set `WISP_HOST` in `public/net-config.js` and publish the workbench; have the pro backend call `POST /token` with the bearer and pass `net: {token}` in `boot`. For Codex run `node wisp/node-server.mjs` behind TLS with the same variables and `TRUST_PROXY=1` if a proxy sets `X-Forwarded-For`.

## Verify

```sh
npx playwright install chromium
npm test
```

Set `CHROMIUM_PATH` to use an existing compatible Chromium. The test uses the prepared images, a real browser worker, an actual RVF fixture and the packaged Ruflo process. A second test drives the real Claude CLI from the visible terminal using a deterministic Messages API fixture inside the guest. It checks the returned MCP payload against the file written by Claude. For live provider acceptance, launch a client, authenticate and ask it to call Ruflo's agent list tool and write the result into `agents.json`. Inspect the tool call and read the file in the guest shell. This last step requires a reachable provider and an authorized account.

The tool disk is roughly 2 GB on the host. The browser reads it on demand using HTTP ranges. The guest requests 1 GiB of memory. These tests target desktop Chromium.

## Embed bridge

`/bridge` is a headless page for another origin to drive a full guest terminal over `postMessage` (contract `rvm.guest.v1`). It has no UI and boots the same guest as the studio. The guest is offline unless the parent opts in with a session token (see [Network egress](#network-egress-opt-in-allowlisted-wisp)). It answers only its direct parent: the origin of `location.ancestorOrigins[0]` (Chromium) must match `event.origin`, `event.source` must be `window.parent`, replies go to that exact origin, and a top-level page ignores and sends nothing. No provider credentials cross the bridge; the only secret is a short-lived Wisp session token.

Parent to bridge (every message has `v:1`): `boot {cols 20..400, rows 5..200, net?: {token}}`, `launch {agent: shell|claude|codex|copilot|ruflo}`, `input {data <= 65536 chars}`, `resize {cols, rows}`, `stop`, `ping`. Bridge to parent: `hello {isolated, supported, net: on|off, reason?}` (on load and on ping), `state {state: idle|booting|ready|launching|stopped|error, net: on|off, agent?, detail?}`, `output {data: ArrayBuffer}` (transferred) and `exit {agent, status}`. `launch` works repeatedly after `boot`: a new agent replaces the current one, and when an agent exits the shell is restored. `boot` and `resize` take integers only: `cols` 20 to 400 and `rows` 5 to 200. Values outside those ranges are not clamped; the whole message is ignored. If the guest shell itself exits, the bridge sends `exit {agent:"shell"}`, respawns it and reports `ready`, or reports `error` if it cannot (or the shell keeps dying). The bridge guest has 2 GiB of memory because Codex and Copilot unpack about 700 MB into its tmpfs; the studio guest stays at 1 GiB. `stop` during `booting` takes effect at once (`stopped`). At most one guest exists at a time: the abandoned boot is torn down first (guest creation cannot be aborted), so a `boot` sent meanwhile is answered with a busy `state` and starts when the old guest is gone (the latest wins, `stop` cancels it). If guest creation never returns, later boots stay queued until the page is reloaded. A boot that does not finish within 120 s ends in `state:error` (the guest is stopped); `error` accepts a new `boot`. A lifecycle command that cannot run now (for example `boot` while booting) is answered with the current state and `detail:"ignored <cmd> while <state>"`, never dropped silently. A shell that exits more than five times in 10 s, or any failed respawn, stops the guest and reports `error`; agents exiting normally never count. Optional flow control: once the parent has sent `ack {bytes}` (integer 1 to 2^31, bytes of `output` it has consumed), the bridge pauses reading the PTY while more than 4 MiB of output is unacknowledged. A parent that never sends `ack` gets unlimited output, as before. Input is rate limited and other invalid messages are ignored.

Frame it with `allow="cross-origin-isolated"` from a parent served with COOP `same-origin` and COEP `require-corp`. The Worker only lets other origins frame HTML when `EMBED_ORIGIN` is set to that parent (for example `https://pro.cognitum.one`); locally set the same variable for `server.mjs`. Tests: `npx playwright test tests/bridge.spec.js`.
