# Enrolled RVM service mesh

A workbench can consume a signed catalog. A participating Node host can also announce services or answer a release status query. The operator enrolls each peer by its Ed25519 public key, service name, protocol and exact endpoint. WireGuard enrollment also pins a separate tunnel public key. Signed announcements expire within 300 seconds. Discovering a peer grants no tool, publishing or ledger authority.

| Surface | How peers meet or exchange data | Evidence |
| --- | --- | --- |
| LAN | On an operator-selected private interface a host can send one signed UDP announcement or listen for a bounded window. Multicast TTL is one hop. | Two OS processes exchanged signed announcements over real loopback multicast with TTL zero. The listener accepted one valid packet and rejected four invalid packets. See [LAN discovery](LAN.md) for the physical interface requirements. |
| WAN | A host pulls signed service records from an operator-configured HTTPS catalog. The seed cannot add a new trusted endpoint. | A loopback HTTPS test verified certificate trust and redirect refusal. A separate-network route still needs a two-site test. |
| HTTP API and MCP | HTTP serves signed records at `GET /v1/services`. MCP provides the same document at `rvm://mesh/services` over stdio. | Two registries and a separate MCP SDK client process exercised import, lookup and local revocation. |
| Status relay | An enrolled reader can request public release status through one fixed upstream peer. Each hop authenticates both the query and reply. | Three enrolled peers on one machine exchanged a status read. See [relay verification](RELAY.md). |
| Wisp and WireGuard | The existing guest can open an operator-configured Wisp WebSocket or use configured WireGuard peer links. | One Wisp TCP stream, a denied destination, bidirectional WireGuard traffic and a three-guest swarm ran on one host. See [guest transport results](TRANSPORTS.md). |

## Run the checks

Use Node 24 or later and OpenSSL. From the release operator directory run:

```sh
npm ci --prefix mesh --ignore-scripts --no-audit --no-fund
node --test mesh/*.test.mjs
```

## Run a catalog on a host

The steward supplies a local enrollment JSON file and a signed service announcement. The examples below use one persistent SQLite database per host. The import command validates the descriptor against enrollment before it writes to that database.

```sh
node mesh/discovery.mjs import enrollment.json mesh.sqlite announcement.json
node mesh/discovery.mjs api enrollment.json mesh.sqlite 4080
```

The HTTP command listens on loopback. For MCP, configure the agent's stdio server command as `node` with the absolute paths to `mesh/discovery.mjs`, the enrollment and the database in the order shown below. A client can call `resources/list` and then `resources/read` for `rvm://mesh/services`.

```sh
node mesh/discovery.mjs mcp enrollment.json mesh.sqlite
```

An operator can point another host at an explicitly configured HTTPS seed with `node mesh/discovery.mjs pull enrollment.json mesh.sqlite SEED_URL`. The URL must end at the exact path `/v1/services`. Catalogs have a 256 KiB limit. Both interfaces serve the same signed envelopes. Each recipient rechecks enrollment, signature, sequence and freshness. The seed supplies data only. It cannot prescribe another seed. An operator exposing an HTTPS catalog must control access to its endpoints and peer metadata.

Revocation is local to an enforcing registry. `ServiceRegistry.revoke(peer, service)` persists across restart when supplied a database file. A disconnected registry can continue accepting a still-enrolled signer's fresh advertisements. Coordinate removal from every steward's enrollment when revoking a peer across sites. The status relay signs advisory release data only. It has no checkpoint writer.

A normal browser tab can participate over an outbound connection to a configured gateway. Host LAN multicast, accepting inbound WAN traffic and providing a reachable WireGuard endpoint each require host capabilities and network policy. Publishing a descriptor alone establishes none of these paths.
