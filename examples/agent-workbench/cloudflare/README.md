# Cloudflare workbench

[Open the workspace](https://rvm-agent-workbench.ruv.workers.dev/) or [open the embedded version](https://rvm-agent-workbench.ruv.workers.dev/embed).

A Worker serves the UI, WebAssembly and immutable ARM64 disk objects from a private R2 bucket. Linux, the agents and user data run in the browser. Only release files are public. There is no hosted model account or shared network proxy. The guest can use a trusted Wisp endpoint supplied before boot.

## Delivery

The profile builder boots the prepared images, makes a Ruflo tool call, and launches each coding client. It records successful disk reads, merges overlapping ranges per image and phase, and compresses them into independently addressable packs. The measured release has 20 packs. The browser requests only those it needs. Filenames pin the pack contents and disk versions. A same origin service worker inflates a pack on first use and retains up to 192 MiB of decoded packs across requests. Reads outside the measured ranges go straight to R2. Opening the workspace with `?delivery=direct` bypasses the accelerator for comparison. RVF checkpoints remain scoped to the origin and browser profile.

## Measured results

Three fresh Chromium runs per mode on the same deployed Worker produced the following medians. The trials interleaved modes and retained normal Cloudflare edge caching. [Raw measurements and deployed version](benchmark.json).

| Measurement | Direct R2 reads | Profiled packs |
| --- | ---: | ---: |
| Boot click to shell ready | 1.969 s | 1.495 s |
| Ruflo probe click to verified tool result | 27.739 s | 12.806 s |
| Disk network transfers | 217 | 4 |
| Disk bytes transferred | 104,963,660 | 45,741,605 |

All five hosted checks passed, including the isolated iframe, RVF restore after reload, both client launches and a Claude tool call that wrote the verified Ruflo response to disk using a local provider fixture.

## First guest result

On the agent studio release, seven fresh Chromium contexts reached an actionable example button in a median 3.28 s from navigation. From activation, the median time to verified Node output was 3.78 s, including 1.29 s to attach the guest shell. The median navigation to output was 7.02 s. These timings include the test proxy and normal edge caching. [Raw samples and deployment](first-result.json).

```sh
RUNS=7 node cloudflare/bench-first-result.mjs https://rvm-agent-workbench.ruv.workers.dev/
```

## Run the benchmark

From the workbench directory, install the dependencies and Chromium as described in the parent README. Each run creates a fresh browser context and measures clicks through confirmed UI results. Worker Resource Timing counts network disk and pack transfers. Page assets, the kernel WASM download and model inference are excluded from disk byte counts.

```sh
RUNS=3 node cloudflare/bench.mjs 'https://rvm-agent-workbench.ruv.workers.dev/?delivery=direct'
RUNS=3 node cloudflare/bench.mjs 'https://rvm-agent-workbench.ruv.workers.dev/'
E2E_BASE_URL=https://rvm-agent-workbench.ruv.workers.dev npm test
```

## Build and deploy

Prepare the guest first. The build needs Node 24, Chromium, GNU coreutils, curl and the local prerequisites in the parent README.

```sh
npm ci
npm run prepare:guest
npx playwright install chromium
bash cloudflare/profile.sh
npx --yes wrangler@4.169.1 deploy --dry-run --config cloudflare/wrangler.jsonc
```

For a UI change with a previous build present, run `node cloudflare/build.mjs --ui-only` to reuse the guest images and disk packs. HTML pins browser modules and styles to one release. The Worker can resolve an older tab’s imports using that release’s retained R2 index.

For publication, create the R2 bucket named in `wrangler.jsonc`. Set `CLOUDFLARE_ACCOUNT_ID`, a Workers deployment token in `CLOUDFLARE_API_TOKEN`, and the bucket scoped S3 access key in `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. Install the AWS CLI and run `bash cloudflare/publish.sh`. It uploads content addressed objects, using multipart transfers for large files, before deploying the manifest. Prior objects remain available for a Worker version rollback. User files and credentials are outside the published directory.

## Embed

The live `/embed` page includes a working same origin iframe. A parent on another origin requires an explicit HTTPS origin in the Worker's `EMBED_ORIGIN` variable, plus cross origin isolation on the parent page. Serve the parent with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Delegate `cross-origin-isolated` to the child in the parent permissions policy if that policy otherwise restricts the feature. Keep the child at a dedicated origin.

```html
<iframe
  title="RVM Linux agent workspace"
  src="https://rvm-agent-workbench.ruv.workers.dev/"
  allow="cross-origin-isolated"
  style="width:100%;height:85vh;border:0"
></iframe>
```

The headless `/bridge` page (see the parent README) is framed the same way and needs the same `EMBED_ORIGIN`. `EMBED_ORIGIN` is one origin or a space- or comma-separated list of at most four, because CSP `frame-ancestors` is checked against every ancestor, not just the direct parent (a pro page framed by `https://cognitum.one` needs both). Each must be an `https://` origin (or `http://localhost` / `http://127.0.0.1` for development), with no userinfo; path, query and fragment are dropped and duplicates collapse. **Order matters:** the bridge talks only to its direct parent, which is the FIRST entry unless `BRIDGE_PARENT` (one origin or a list, same parser) is set; later entries only pass the CSP chain, so a page on one of them that frames the guest directly gets no handshake. The Worker serves the pinned list at `/bridge-parents.json`; if it cannot be read the bridge stays silent (a same-origin parent is always allowed). An unset `EMBED_ORIGIN` keeps today's no-embed behaviour. The Wisp egress service (#98) compares `embedParent(EMBED_ORIGIN)` by exact string, so its `EMBED_ORIGIN` / `WORKBENCH_ORIGIN` must stay single-valued and `ALLOW_BROWSER_MINT` must stay off. One invalid entry, or more than four, drops the whole value: the Worker then sends `frame-ancestors 'self'` and no other origin can frame either page. Publish with `EMBED_ORIGIN=https://pro.cognitum.one bash cloudflare/publish.sh`; the variable is passed to `wrangler deploy` as `--var`, so a later deploy without it removes framing again.

## Repeated Ruflo requests

The browser opens a guest stdio session on the first probe. It discovers tools once and issues a new agent_list request for each click. Stop ends the session. This optimization affects the workbench probe; the interactive coding clients manage their own MCP connections.

Run the session benchmark against the deployed URL to collect the first call and ten subsequent requests per guest. It measures from button dispatch through verified response in the browser, with increasing JSON-RPC request IDs.

```sh
RUNS=3 CALLS=11 node cloudflare/bench-session.mjs https://rvm-agent-workbench.ruv.workers.dev/
```

[Hosted before and after samples](session-benchmark.json)
