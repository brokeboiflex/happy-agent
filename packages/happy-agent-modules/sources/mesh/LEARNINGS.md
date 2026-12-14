# Mesh learnings

## The mesh is negotiated while upgrading, never assumed

The brief for the mesh expected a peer that does not know a new frame type to ignore it. Version
1 sessions do the opposite: an unknown frame closes the session, and a connector then reconnects
forever. Both installations therefore advertise `X-Happy-Peer-Features: mesh` in the WebSocket
upgrade, and mesh frames flow only where both did. A daemon without the mesh keeps plain
messaging with a daemon that has it, and receives nothing new. A later extension that needs new
frame types adds its own token to the same header instead of sending frames and hoping.

## Records and procedures tolerate a newer peer

Later work will add services such as ComfyUI to the record, and parameters and results to
procedures, while older daemons are still running on other machines. A strict schema would turn
every such addition into a rejected record or a failed request. Mesh frames ignore unknown
fields, and both ends drop the properties their own schema does not name before checking. An
unreadable record is ignored and the last known one stays; it never closes the session.

## The registry lives in its own module's table

The owner runs this fork beside upstream daemons on the same data. Agent Base refuses a store
when a module it knows has migrations it does not know, but ignores the migrations of a module it
does not have. The registry is therefore a table of the `mesh` module alone, not a migration
added to Peer Messaging or Node, so an upstream build still opens the same home. The shared
`AgentKV` reaches a module only through agent lifecycle hooks, and the registry describes
installations, not agents, so it uses a module table as Connections and Node do.

## A sleeping peer is only wakeable through its last record

Wake-on-LAN needs the target's MAC address and subnet at a time when the target cannot be asked.
The last record of every peer is stored when it arrives and kept while the peer is offline and
across restarts of this daemon. Link state is not stored: it begins as offline on every start.
The MAC address in a record is what the operating system reported, which on Wi-Fi can be a
private one that rotates, so a node rereads its interfaces every 30 seconds and announces a
changed record rather than treating the first one as final.

## Windows cannot tell virtual adapters apart by their MAC address

On macOS every tunnel reports an all-zero MAC address and falls out of the list by that alone.
On Windows, Hyper-V, WSL, VPN, and Docker adapters report real-looking ones. The list is
intersected with the adapters Windows itself calls physical, by MAC address rather than by name,
because a Hyper-V external switch carries the LAN address under the physical adapter's MAC
address and a different name. When PowerShell fails the unfiltered list is used; a record with
extra interfaces can still wake the machine, and an empty one never could.

## Tests never aim a packet at a real network

The owner's machine has its firewall on and nobody present to answer a dialog, and a wake test
must not broadcast on a real LAN. The sender takes its destinations as an argument, so its test
delivers to a listener on `127.0.0.1`. Module tests replace `os.networkInterfaces` for the whole
file with tunnels only or an address in a documentation range that cannot be bound. Gym scenarios
give the sleeping node an address in `203.0.113.0/24`, which no daemon has an interface on, and
let a scripted peer play the relay that shares its subnet. A test that calls `wake` for a peer
whose record came from a real daemon on the test machine would broadcast for real.

## Nothing is probed until the mesh is used

Most installations have no peers. Describing the machine starts `nvidia-smi`, `ioreg`, or
PowerShell, which a daemon that never uses the mesh has no reason to do on every start. The
record is built and the refresh worker started only once a peer is configured or a client or
tool reads the registry. The first answer can therefore lack GPUs for a moment; the completed
record follows as an update.

## A code joins two machines; nobody compares emoji

The owner wanted adding a device to be one action on each machine: get a code here, paste it
there. Master plan 15 describes an invitation whose token is checked by two people comparing
emoji. Pairing keeps the invitation, its short life, its single use, and its memory-only secret,
and drops the comparison: the code carries a 256-bit secret out of band, both daemons prove
they hold it inside the key agreement, and neither the secret nor the pair token is sent. The
handshake still commits to the joiner's key before the inviter reveals its own, so a comparison
can be added later without changing the routes. Until then the code is the credential for its
ten minutes, and whoever holds it can join.

## Text from the other end is never repeated

A joiner dials addresses out of a code, and something other than the inviter may answer there.
Passing the answer's error text on would put a stranger's words in front of the person, and into
a tool result an admin bot reads. The joiner maps the refusal's stable code to a sentence of its
own and drops the text.

## The answer leaves before the session it travels on closes

Asking a peer to forget this node closes the session the answer comes back on. Deleting the
entry inside the handler raced the answer, and the asking side then reported a peer that had
forgotten as one that could not be told. The handler now answers first and starts the deletion
on the next turn of the event loop, on the module's own context.

## Pairing tests bind loopback only, by the daemon's real setting

The owner's machine has its firewall on, and a listener on another interface raises a dialog
nobody is there to answer. Every installation in a pairing test sets `host = "127.0.0.1"` in its
own `happy.toml`, which is how a person restricts the listener too. What the mesh asked for is
read from the reach it requested, and the address a listener would bind is read from an
installation that never listens. Which addresses an invitation offers on a real network is
tested as a function over fixture records of a Windows machine and a Mac with Tailscale.

## The mesh says why a node did not answer

An agent that hands work or files to a node has to be told why that failed in words it can act
on: the node is not configured, is offline and can be woken, is offline and cannot, is connected
without the mesh, or lacks the procedure. Which of these holds depends on the registry, which
this module owns. `describeFailure` therefore turns a failed request into that one sentence, and
the features built on the mesh ask for it instead of each reading error codes and wake records
their own way. `active` and `nodeId` are public for the same reason: those features offer their
tools only while there is a mesh, and name this node in what they tell a peer.

## Access control is enforced on the callee, fail closed, and flushed ahead of RPC answers

A peer session authenticates which installation is calling, not whether that peer may control this
one. Every procedure declares `access: "link" | "control"`, defaulting to `"control"` when omitted.
`MeshRpc` checks `peerControlsThis` against the session-proven caller node ID before validating
parameters or invoking any handler, refusing with `forbidden`; `PeerMessagingModule` checks the
same guard on incoming version 1 `message` frames. `delegate.finished` is classified `link` because
it only delivers the outcome of a task the callee itself previously delegated to the caller, so
one-way `A -> B` delegation still receives its completion. Likewise, `transfer.manifest`,
`transfer.read`, and `transfer.hash` admit a transfer-scoped exception when the callee itself
offered that live outgoing transfer to that exact session-proven caller via `transfer.offer` and
for that transfer's own source path, so one-way `A -> B` file pushes (`send_to_node` and ComfyUI
`input_files`) complete without granting general read access or reusing finished transfer IDs.
When `links.apply` updates `peerControlsThis`, the callee flushes its updated `node` record onto
the WebSocket before writing the RPC response so the caller receives the updated `record.links` in
FIFO order ahead of the reply.

## `peerControlsThis` has one writer, survives disable/re-enable, and is atomic on pair

`#sync` previously snapshotted `peerControlsThis` before awaiting SQLite, overwrote
`peer_controls_this` on `ON CONFLICT`, and replaced `#states` from the snapshot — so a concurrent
`setPeerControl` could be silently reverted to `true`. `saveMeshNode` now updates only record and
online timestamps (`saveMeshNodeControl` is the sole writer of `peer_controls_this`), and `#sync`
merges the live `peerControlsThis` from `#states` after awaiting its save.

Disabling a peer (`enabled = false`) hides it from `links()`, which previously caused `#sync` to
delete its row and reset `peerControlsThis` to `true` when re-enabled. `#sync` now deletes a row
only when `peerSource(nodeId)` is `undefined` (unlinked or removed from config), clearing the
disabled peer's cached `record`/`recordedAt` (and rejecting `wake()`) while keeping
`peer_controls_this` intact.

Reach checks in `MeshLinks` require `thisControlsPeer(nodeId) === true` (unknown `null` is out of
reach), and `links.apply` `createInvitation`/`acceptInvitation` carry optional initial
`peerControlsThis` persisted in the same transaction that admits the peer so new one-way links
never briefly grant both-way control. Remote direction flips always enable the new direction before
disabling the old one (leaving both unchanged on `outOfReach`/failure and disabling nothing while
`pending`), `#pairRemote` returns `outOfReach` for both ends on `forbidden`, the idempotency cache
stores only outcomes where both ends are `done`, pending rows are capped at `MAX_MESH_PENDING_LINKS`
(200) by dropping the oldest, and online pending entries retry on bounded backoff (5s, 30s, 2m) and
clear automatically once incoming records satisfy their `want`.
