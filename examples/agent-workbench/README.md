# RVM agent workbench

A local browser UI boots Debian ARM64 using Unkernel in a Web Worker. The terminal, coding client and Ruflo process run inside the guest as the Debian user. The example runs alongside RVM's Rust crates. It does not implement the RVM kernel's capability or witness policies.

## Run

On Linux install Node 24+, npm 11+, GNU tar and erofs-utils. Allow about 6 GiB of free working space for packages, staging and images.

```sh
cd examples/agent-workbench
npm ci
npm run prepare:guest
npm start
```

Open http://127.0.0.1:4173 in a browser with WebAssembly JSPI and shared memory support. Choose **Boot workspace**. Image preparation downloads the versioned Debian release and ARM64 tools into a local cache. The server binds to loopback and serves byte ranges. No provider credentials are needed to boot.

**Test Ruflo MCP** starts Ruflo over stdio, completes initialization, discovers tools and invokes its agent list tool. The terminal displays Ruflo's actual JSON response.

**Launch agent** registers the guest Ruflo executable with the selected CLI and attaches an interactive PTY. For a live provider session, enter your trusted Wisp WebSocket endpoint before boot, then authenticate in the guest terminal. A blank endpoint keeps the guest offline. Model calls use the provider account. Agent approvals and sandbox settings retain their CLI defaults.

**RVF memory** imports a vector store into the guest user's home as `memory.rvf`. **Export guest RVF** reads the guest file back, validates it using RuVector's WASM store reader and downloads the bytes. The file limit is 16 MiB. Guest changes and logins are ephemeral. Export memory before stopping or closing the tab.

## Verify

```sh
npx playwright install chromium
npm test
```

Set `CHROMIUM_PATH` to use an existing compatible Chromium. The test uses the prepared images, a real browser worker, an actual RVF fixture and the packaged Ruflo process. For provider acceptance, launch a client, authenticate and ask it to call Ruflo's agent list tool and write the result into `agents.json`. Inspect the tool call and read the file in the guest shell. This last step requires a reachable provider and an authorized account.
