# Offline RVM recovery kit

This snapshot boots the pinned Debian ARM64 guest in a local Chromium browser and verifies the local MCPFS stdio fixture. It needs no Cloudflare, GitHub or ChatGPT connection once the materials and compatible host software are present. The service binds to loopback, serves a fixed list of files with byte ranges, and has no upstream or publication endpoint.

## Restore and run

Extract the recovery archive into an empty directory with `tar --zstd -xf RVMBlackoutKit.tar.zst`. Keep the extracted directory private and read only during use. Required host software is Python 3.11+, Node 24+, and a local Chromium with WebAssembly JSPI and its operating system libraries. Set `CHROMIUM_PATH` to its executable. The generated kit includes the Playwright Core 1.65.1 driver. Run from the extracted directory:

```sh
node drill.mjs ./public .
```

The drill verifies every staged file before serving it, creates a fresh browser context, disables service workers and QUIC, sends nonlocal browser traffic to a rejecting loopback proxy, and confirms the real Cloudflare preview is blocked. The workbench uses same-origin data connections. Acceptance requires the release package digest, a fresh terminal challenge and Debian version, a resource and skill read, 100 tool responses, the scope denial, clean unmount and guest stop. The JSON result is local evidence. The host operating system itself remains online if configured that way.

For an interactive session, run `python3 blackout.py serve ./public --port 4173`, then open `http://127.0.0.1:4173/?mcpfs=fixture#terminal`. Stopping the process ends the server. File changes during a session are unsupported. Reverify on every start.

## Prepare from independently retained release files

Check out ruvnet/rvm guest revision `c135fb2019c4051ffb3e07921d2e514eb5675fd1`. Install the workbench's locked npm dependencies and place the two released EROFS disks in its `.cache/images/` and the released fixture archive and manifest under `public/mcpfs/`. The local operator does not download missing files. A fresh tools disk build can differ byte for byte. Use the pinned published disks or a previously verified copy. Before a provider outage, the two disk objects can be retrieved at the preview paths `/images/<digest>/debian.erofs` and `/images/<digest>/tools.erofs`, and the fixture files under `/mcpfs/`. All sizes and expected SHA256 hashes are in assets.tsv.

Run `python3 blackout.py prepare PATH_TO_WORKBENCH NEW_DIRECTORY`. Preparation copies the files and verifies them before making the directory available. The prepared tree can be transferred on private media. The benchmark does not depend on the location it was prepared on. To test an independently staged copy in the development checkout, pass the prepared directory and the workbench containing Playwright Core to `node drill.mjs`.
