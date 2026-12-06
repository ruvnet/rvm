# Opt-in LAN discovery

The service registry accepts signed announcements only for exact peer, service, protocol and endpoint tuples already enrolled by the owner. Discovery does not enroll devices, establish WireGuard tunnels, deploy code, fetch an endpoint or grant execution authority.

Use an explicit private IPv4 address assigned to the intended interface. For an existing enrollment file and an already signed short-lived announcement:

```sh
export RVM_MESH_REGISTRY_DB="$PWD/steward-registry.sqlite"
node lan.mjs listen 192.168.1.12 enrollment.json 10
node lan.mjs announce 192.168.1.13 enrollment.json announcement.json
```

Run the listener and sender on their respective participating machines during the same window. One announce invocation sends one UDP datagram to administratively scoped 239.255.77.86 port 44771 with multicast TTL 1. The listener joins that group on the selected interface and exits after at most 30 seconds or 256 packets. It accepts datagrams of at most 4096 bytes and returns active verified descriptors and rejection counts. An expired record disappears from results. Set RVM_MESH_REGISTRY_DB to a steward-owned SQLite file to preserve sequence high-water marks and revocations across subscriptions. Both LAN commands require an explicit persistent database path before opening a socket. Only loopback testing may omit the path and use a transient registry. Enrollment policy and short expiry apply on every invocation.

Treat the signed endpoint and peer identity as visible to anyone on the selected LAN. Signatures authenticate records but do not encrypt advertisements. A LAN may disable multicast, so an empty listen window does not establish that a peer is absent. There is no rebroadcast or reply packet. Node 24/Linux is the reference environment. Two-process tests exercise both unicast and real multicast delivery on loopback. For the multicast drill, both processes explicitly select 127.0.0.1, the sender sets multicast TTL 0, and the receiver joins 239.255.77.86 only on loopback using a test-selected UDP port. One signed announcement passes and four invalid frames are rejected in each transport. This verifies the local kernel multicast path; physical LAN delivery still needs a separate two-machine drill. The command-line modes are unchanged.

```sh
node --test lan.test.mjs
```
