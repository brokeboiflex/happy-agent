# Mesh transfer tests

```text
wire paths, Windows- and macOS-shaped -> transferPaths -> legal names, collisions, containment
paths under a Mac home and a Windows home -> transferPolicy -> allowed, denied, outside roots
sizes and offsets -> transferWindow -> ranges, order, memory bound, resume offset, permits
two installations over one loopback session -> MeshTransfersModule -> real files in a temp folder
```

The first three files test pure functions and name the platform they speak for, so the Windows
rules run on any machine. `MeshTransfersModule.test.ts` starts the real Peer Messaging, Mesh, and
Mesh Transfers modules of two installations over a loopback WebSocket. Each installation shares
only `<its temp root>/files`, so no test can read or write a real file of the person running it;
the refusals of `~/.ssh` are decided by name and touch nothing. It wraps one installation's
`mesh.request` to cut the session after an exact number of reads, which is how it proves that a
resumed file asks for no range below the bytes it kept.

Two real daemons, the tools, the routes, and the event stream are covered by
`mesh_nodes_transfer_files_and_folders.test.ts` in the gym.
