# Mesh tools

`meshPairingTools.ts` defines the three tools an active admin bot receives, with or without a
peer: `create_node_invitation`, `accept_node_invitation`, and `remove_node`. Each checks the
bot's authority again when it runs, requires Auto or Full access, is reviewed in Auto with its
boundary disclosed, and runs in Full access once approved, because it changes private machine
settings and contacts another machine. None is transactional: each waits for settings that are
applied only after its own writes have committed.

`meshTools.ts` defines the two common tools every agent receives while a peer is configured.

- `list_nodes` reads the registry and reduces each node to what a model needs to choose one:
  name, platform, processor, memory, GPUs, services, whether it is online, and whether it can be
  woken. Addresses and MAC addresses stay out. It contacts no node and is never reviewed.
- `wake_node` calls `MeshModule.wake`. It broadcasts on the local network and asks peers to do
  the same, so it requires Auto or Full access and is reviewed in Auto with that boundary
  disclosed. Its result is an error to the model when nothing was sent.
