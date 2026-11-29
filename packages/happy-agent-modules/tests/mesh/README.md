# Mesh tests

```text
interface fixtures -> meshInterfaces -> which interfaces a magic packet can reach
packet bytes, plans -> meshMagicPacket -> a real datagram to a loopback listener
two installations over one loopback session -> MeshModule -> records, procedures, wake
```

`meshInterfaces.test.ts` filters a Windows-shaped interface list with Hyper-V, WSL, and VPN
adapters, a macOS-shaped one with zero-MAC tunnels and a Tailscale address, and the interfaces
of the machine running the test. `meshMagicPacket.test.ts` checks the 102 bytes, the plan of who
sends from where, and delivery to a UDP listener on `127.0.0.1` through the sender's own
destination argument.

`MeshModule.test.ts` starts the real Peer Messaging and Mesh modules of two installations over a
loopback WebSocket and adds hand-written peers where the exact frames matter. It replaces
`os.networkInterfaces` for the whole file, so no test can aim a packet at a real network: the
interfaces are either tunnels only or an address in a documentation range that cannot be bound.

Two real daemons, the HTTP routes, the event stream, the tools, restart persistence, and a
relayed wake are covered by `mesh_nodes_exchange_records_and_relay_wake.test.ts` in the gym.
