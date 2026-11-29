# Peer messaging

`PeerMessagingModule` owns a separate authenticated WebSocket listener, agent inbox
delivery, common management/send tools, and bounded credential-free diagnostics.
It depends only on Config, Bots, and Durable Functions. Configuration owns the
machine settings and atomic runtime writer; Bots supplies administration
authority; Durable Functions applies transactional settings intents and owns
long-lived reconnect workers. `PeerSession` owns one full-duplex handshake,
message/ack/ping exchange, bounds, cancellation, and socket cleanup.

```text
desktop connector ---- one outbound WebSocket ---- server accept listener
agent inbox       <--------- messages -----------> agent inbox
```

The listener implements only the contract in
[`API_P2P.md`](../../../happy-agent/API_P2P.md). System Tailscale may supply private
connectivity; no embedded carrier or main daemon API is exposed. Upgrade requests
authenticate a configured node before session allocation. The desktop never
binds a peer port, and accept records require no reverse URL. Agent-role messages use
separate peer provenance, never local sender or user authorization metadata.
Stable, source-scoped inbox IDs provide durable repeated-delivery protection.
Reconnection retains no pending message payloads and never replays sends.

The session also carries the mesh extension of the same contract when both installations
advertise it while upgrading: node records and request/response frames. This module validates
and bounds those frames and hands them to the Mesh module, which is their only consumer;
`links()` and `onLinksChanged` tell it which peers are configured and which sessions are ready.
A mesh frame that cannot be written is refused to its sender and never closes the session.

Pairing reaches this module through four more operations, and owns none of its state. `link`
admits one change to the daemon's own layer of the settings: turn peer messaging on, add or
replace one peer, or delete one. It is applied by a durable function after the caller's
transaction commits, restarts only the named peer's session and connector, and says when it is
in effect. It refuses a peer the person wrote in `happy.toml`, and never copies anything from
that file into `runtime.toml`. `peerSource` says which of the two a peer comes from.
`onPairingRequest` lets the Mesh module answer `POST /p2p/v1/pairing/start` and `.../finish`;
without a handler those paths are the same `404` as every other request. `setListenerReach`
chooses the bind address while the person has set no `host`: loopback, or every IPv4 interface
when another machine has a reason to dial in. A configured `host` always decides.
