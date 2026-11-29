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
