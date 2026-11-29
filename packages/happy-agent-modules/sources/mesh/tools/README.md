# Mesh tools

`meshTools.ts` defines the two common tools every agent receives while a peer is configured.

- `list_nodes` reads the registry and reduces each node to what a model needs to choose one:
  name, platform, processor, memory, GPUs, services, whether it is online, and whether it can be
  woken. Addresses and MAC addresses stay out. It contacts no node and is never reviewed.
- `wake_node` calls `MeshModule.wake`. It broadcasts on the local network and asks peers to do
  the same, so it requires Auto or Full access and is reviewed in Auto with that boundary
  disclosed. Its result is an error to the model when nothing was sent.
