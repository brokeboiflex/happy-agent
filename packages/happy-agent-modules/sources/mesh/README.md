# Mesh

`MeshModule` makes a person's installations aware of one another. Each node describes itself,
every node keeps the last description of each peer, any module can call a procedure on another
node, and a sleeping node can be woken over the local network. It rides the sessions Peer
Messaging already holds and opens no listener of its own. The wire contract is the "Mesh
extension" of [`API_P2P.md`](../../../happy-agent/API_P2P.md); the client contract is "Mesh" in
[`API.md`](../../../happy-agent/API.md).

```text
        this node                                   a peer node
   +----------------+   node / request / response  +----------------+
   |   MeshModule   | <--------------------------> |   MeshModule   |
   +----------------+     one peer session         +----------------+
     |      |     |
     |      |     +-- registry rows (SQLite): last record, last seen online
     |      +-------- MeshRpc: handlers by method name, pending requests by ID
     +--------------- wake: magic packets from local interfaces, wake.send to peers

   GET /v0/mesh/nodes, POST .../wake, mesh.updated  <- ApiModule
   list_nodes, wake_node                            <- agents
   /v0/mesh/pairing/..., DELETE /v0/mesh/nodes/:id  <- ApiModule
   create_node_invitation, accept_node_invitation,
   remove_node                                      <- admin bots
```

It takes Config (the daemon version), Node (the display name), Peer Messaging (the sessions and
the node ID), Surfaces (the System Monitor's GPU probe), and Durable Functions (the refresh
worker). There are no mesh settings: the peers are the enabled entries of `[peer_messaging]`.

## Records and the registry

`nodes(ctx)` returns this node first and then every configured peer, each with whether its
session is ready, since when, and the last record it announced. A record holds the display name,
platform, architecture, hostname, daemon version, processor, memory, GPUs, an extensible
`services` object, the interfaces a magic packet can be aimed at, and any Tailscale addresses.
When a session becomes ready each side sends its record, and sends it again whenever it changes.
Records are stored per peer, so a peer that is asleep, and a daemon that restarted, still know
them. A feature that offers a service adds one optional property to `meshNodeServicesSchema` and
calls `setService` with its own key; until a property exists there is no key to set. `onUpdated` publishes the complete registry under a new version after every visible change;
the API forwards that as `mesh.updated`.

Nothing about this machine is probed until the mesh is used: a peer is configured, or a client
or tool reads the registry. From then on a durable worker compares the record with what the
operating system reports every 30 seconds. GPUs come from the System Monitor's own probes through
`SurfacesModule.hostGpus`. On Windows the interface list is intersected with
`Get-NetAdapter -Physical`, read through `hiddenChildProcess.ts`; when that read fails the
unfiltered list is used rather than none.

## Procedures between nodes

A method is defined once and shared by both ends:

```ts
export const renderMethod = defineMeshRpcMethod({
    name: "render.start",
    params: Type.Object({ prompt: Type.String() }),
    result: Type.Object({ jobId: Type.String() }),
});

// On the node that answers, from the owning module's constructor:
mesh.registerRpcHandler(renderMethod, async (ctx, params, caller) => {
    return { jobId: await start(ctx, params.prompt, caller.nodeId) };
});

// On the node that asks:
const answer = await mesh.request(ctx, "pc", renderMethod, { prompt }, { timeoutMs: 30000 });
if (answer.ok) use(answer.result.jobId);
else report(answer.error.code, answer.error.message);
```

`request` never throws and never retries. Its error codes are `peer_offline`, `unsupported`,
`unknown_method`, `invalid_params`, `handler_error`, `invalid_result`, `timeout`, `cancelled`,
`frame_too_large`, `busy`, and `forbidden`. Every procedure declares `access: "link" | "control"`;
an undeclared procedure defaults to `"control"` (fail closed). `MeshRpc` refuses a `control`
procedure from a session-proven caller whose `peerControlsThis` is `false` with `forbidden`, and
`MeshModule` registers the same guard with `PeerMessagingModule` for incoming version 1 `message`
frames. Both ends drop the properties their own definition does not name before checking, so a
method can gain optional parameters and results. A handler's context aborts at the caller's
deadline and when the session closes. A handler that throws reaches the caller as `handler_error`
without its message; a failure the caller should understand belongs in the result schema. A
handler is told the calling node ID and decides what that node may ask: the session proves which
installation is calling, nothing more.

A frame carries at most 128 KiB, so one request moves a bounded amount of data. Anything larger
is a sequence of requests designed by the feature that needs it, as Mesh Transfers does for files.

Two features are built on these procedures: [Mesh Delegation](../meshDelegation/README.md) hands
tasks to agents on other nodes, and [Mesh Transfers](../meshTransfers/README.md) moves files and
folders. For them and for later ones, `active` says whether there is a mesh to use at all,
`nodeId` is this installation's own node ID, and `describeFailure(ctx, nodeId, error)` turns a
failed request into one sentence for an agent: the node is not configured, is offline and can or
cannot be woken, or runs a daemon without the mesh or without the procedure.

[ComfyUI](../comfyui/README.md) is built on them too: a node announces its ComfyUI with
`setService("comfyui", ...)` in its record, and the agents of every node run workflows on it.

## Waking a node

`wake(ctx, nodeId)` aims at the interfaces in the peer's last record. This node sends from each
of its own interfaces on the peer's subnet, and asks every online mesh peer to do the same
through `wake.send`, so a node on another network segment wakes the target through one that
shares its segment. The packet is six `0xFF` bytes and the MAC address sixteen times, sent over
UDP port 9 from a socket bound to the sending interface's address, to the subnet broadcast
address and to `255.255.255.255`; broadcasting is enabled only after the bind. The result lists
each node's attempt, or says why nothing was sent: no record yet, no usable interface in it, or
no awake node on its subnet.

## Pairing

`MeshPairing` joins two installations with one code, so nobody writes peers into a file. The
wire contract is "Pairing" in [`API_P2P.md`](../../../happy-agent/API_P2P.md) and the client
contract "Mesh pairing" in [`API.md`](../../../happy-agent/API.md).

```text
 inviter                                             joiner
 createInvitation -> code  ......person carries it......>  acceptInvitation(code)
 peer listener: POST /p2p/v1/pairing/start   <----------   commitment, node ID
                POST /p2p/v1/pairing/finish  <----------   key, nonce, MAC("joiner")
                MAC("inviter")               ---------->   check, then save and connect
 save peer (accept, token)                                 save peer (connect, url, token)
```

`createInvitation` makes the installation dialable, then keeps a 32-byte secret in memory for
ten minutes and returns it inside the code with the node ID, display name, port, and the
addresses to try. `acceptInvitation` dials those addresses in turn and runs the other half of
the key agreement: X25519, a transcript hash that includes the secret and both node IDs,
HKDF-SHA256, and an HMAC from each side. The secret and the pair token never cross the wire.
Both sides then hold the same token in the daemon's own `[peer_messaging]` settings, through
`PeerMessagingModule.link`, which starts only that peer's session and leaves every other link
up. A row in `happy_agent_mesh_pairings` records that the peer was joined by invitation, in the
same transaction that admits the settings change.

That row is why `nodes(ctx)` can say where a peer comes from: `source` is `config` for one in
the person's `happy.toml`, `pairing` for one with a row, and `runtime` for one an
administration tool added; `removable` is false only for `config`. `removeNode` asks the peer
to forget this node with the `pairing.forget` procedure, then deletes it here whatever the
answer, and reports whether the other side forgot.

The row also decides how far the peer listener reaches. While an invitation is open, or a peer
joined by invitation dials in, the mesh asks Peer Messaging for a listener on every IPv4
interface; otherwise for loopback. It asks again from `beforeStart` on every start, before the
listener first binds. A `host` the person set always wins over either.

The pairing routes exist only while an invitation is open. Refused requests are bounded across
all invitations, and each invitation accepts a fixed number of handshakes.

## Tools and instructions

While peer messaging is enabled and names at least one peer, every agent is offered `list_nodes`
and `wake_node`, and one static paragraph of instructions. Live node state is deliberately kept
out of the prompt, where it would invalidate the prompt cache on every link change. An active
admin bot is also offered `create_node_invitation`, `accept_node_invitation`, and `remove_node`,
whether or not a peer exists yet: they are how the first one is added.

## Files

- `MeshModule.ts` — the module: registry, announcements, wake, and the public operations.
- `MeshNode.ts` — the schemas of records (including `links`), nodes, the registry, and wake results.
- `MeshRpc.ts` — method definitions (`access: "link" | "control"`), typed results, correlation, and bounds.
- `MeshLinks.ts` — `links.apply`, `PUT /v0/mesh/links`, reach enforcement, and pending pair retries.
- `MeshPairing.ts` — invitations, both halves of the handshake, removal, and the listener's
  reach.
- `MeshPairingProtocol.ts` — the schemas of the pairing routes and results, and
  `MeshPairingError`.
- `impl/` — interface filtering and subnet arithmetic, the magic packet, the Windows adapter
  probe, the record builder, and the pieces of pairing: the code, the key agreement, the
  addresses, the attempt bound, the default node ID, and the HTTP request.
- `persistence/` — the registry table (`peer_controls_this`), pairings table, and pending links table.
- `tools/` — the agent tools (`list_nodes` includes both control directions).
