# Workbench transport evidence

The browser Workbench has three distinct networking paths. All three were exercised on the same Linux host, using prepared workbench revision `c135fb2019c4051ffb3e07921d2e514eb5675fd1`, the pinned Debian ARM64 images and Chromium with Wasm JSPI. The first two paths carry ordinary HTTP application data inside a real WireGuard tunnel. The Wisp acceptance exercises one guest TCP stream.

| Path | Actual topology | Observed result |
| --- | --- | --- |
| Terminal peers | Two Linux network namespaces in one Debian guest. The terminal UI provisions ephemeral keys and addresses `10.77.0.1` and `10.77.0.2`. | Both directions completed HTTP over WireGuard. Increasing receive counters, distinct public keys, cleanup and fresh keys on recreation all passed in the existing browser test (12.2 seconds). |
| Swarm fixture | Three separately booted Debian kernels in browser workers on one host. The leader connects two private WireGuard links to workers. Browser code transfers framed ciphertext between guest processes. | Both workers verified a mounted episode. The test observed three distinct boot IDs, three MetaHarness receipts, a scoped denial, unmount and stop. The episode took 3.334 seconds. |
| Guest Wisp | Booting with an explicit secure WebSocket URL selects Unkernel's Wisp guest network backend. A loopback TLS fixture handles a single reserved test address, port and HTTP route entirely in memory. | The guest received a fresh nonce from `192.0.2.101:8080/proof`; the fixture rejected the second test address. The counters recorded one allowed connect, one denied connect and one successful HTTP response. Guest stop passed. |

Wisp is a WebSocket transport to an explicitly configured service. The browser performs the TLS handshake. Any onward routing or destination restrictions are properties of that service. The acceptance fixture does not resolve names, dial destinations or forward bytes to another host. The fixture pins its one ephemeral certificate and removes it at exit. UDP via Wisp, guest UDP multicast, separate physical hosts, WAN reachability and combined Wisp plus WireGuard tunneling have no acceptance result from these tests.

The host mesh's enrolled service records supply a different layer: identity, capability description and freshness. A WireGuard handshake proves possession of a transport key. It does not enroll an identity in a service registry or grant authority to run a tool. A browser guest does not join the host LAN discovery group merely by entering a Wisp URL. Cross-host discovery needs an explicitly enrolled host participant on the approved network, and a separate authorization check before any invocation. No public relay, LAN announcements, mesh enrollment or hosting changes are performed by these drills.

## Reproduce

Use Node 24, OpenSSL, the existing checked Workbench dependencies (including Playwright Core 1.65.1), Chromium and both pinned guest EROFS images. Populate the verified local guest package cache before running the WireGuard tests. Use a prepared copy of the referenced Workbench revision with its browser fixture package. The Wisp script starts a temporary local Workbench at `127.0.0.1:4188`, uses an ephemeral loopback WSS endpoint and shuts both down. It reads Playwright's WebSocket helper from its version-pinned local installation.

```sh
export CHROMIUM_PATH=/path/to/chromium
node examples/release-operator/mesh/wisp-fixture.mjs /path/to/prepared/examples/agent-workbench
cd /path/to/prepared/examples/agent-workbench
MCPFS_E2E=1 ./node_modules/.bin/playwright test tests/wireguard.spec.js tests/swarm-mcpfs.spec.js
```

Relevant Workbench sources are `public/app.js`, `public/network-page.js`, `public/wireguard.js`, `public/wg-peer.sh`, `public/swarm-runtime.js`, `public/swarm-transport.js` and `public/swarm-transport.sh`. The test verifies the workbench configuration and data path on this revision; other deployments and arbitrary external Wisp services are outside the evidence.
