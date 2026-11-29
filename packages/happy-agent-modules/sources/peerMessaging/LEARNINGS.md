# Peer messaging learnings

## The connection selects the receiving node

The initial message body repeated a destination node ID even though its network
connection already selected the receiving installation. The peer API now carries
only message identity, source Agent ID, recipient Agent ID, and text. The sending
tool selects a configured peer connection; authenticated health checks verify its
expected node identity. This keeps node routing out of the agent message body.

## One outbound session carries both directions

Requiring reciprocal HTTP reachability made desktops difficult to connect. One
node now opens an authenticated WebSocket to an explicitly enabled listener;
both nodes send over that same session. The connector binds no peer port and the
accepting peer has no reverse URL. Connectivity reconnects independently through
Durable Functions while message requests are never automatically replayed.

## Administration tools declare their discovery metadata

Peer administration tools were deferred without capabilities or search keywords. Each definition
now owns both, so connection setup, removal, health checks, and local diagnostics remain
discoverable through the ordinary tool search alongside message sending.

## Extensions are advertised while upgrading

The mesh needed frames a version 1 peer does not know, and version 1 closes a session on any
frame it does not recognize. Both installations now advertise `X-Happy-Peer-Features` in the
WebSocket upgrade, the listener in its `101` answer, and mesh frames are written only on a
session where both named `mesh`. This module advertises it only while a consumer of mesh frames
is attached, so an installation without the Mesh module speaks plain version 1. Peer Messaging
owns the frames, their size limit, and the session; the Mesh module owns what they mean, and
reaches them through `links`, `onLinksChanged`, `onMeshFrame`, and `sendMeshFrame`.

## The daemon's own peers are a layer, not a copy

Changing a peer used to write the whole effective settings into `runtime.toml`, including
whatever the person had in `happy.toml`. From then on their file no longer decided those values,
and nothing could tell a hand-written peer from one the daemon had added. Pairing needs both:
a paired device must be removable while a hand-written one is not the daemon's to delete, and a
`host` the person sets later must still restrict the listener. A link change therefore rewrites
only the daemon's own layer, and the settings in effect are the person's file with that layer
over it, exactly as a restart reads them. The older administration tools still write the merged
settings; they were left as they were.

## The listener's reach is asked for, never stored

Two machines can only pair when the inviter's listener is reachable from the other, and the
default is loopback. Writing `host = "0.0.0.0"` into `runtime.toml` would have outranked a
`host` the person adds to `happy.toml` afterwards, and a new setting would have been refused as
unknown by an upstream daemon reading the same file. The reach is instead a value another module
sets and sets again on every start: loopback, or every IPv4 interface while a device has a
reason to dial in. It replaces only the default; a configured `host` always decides, and an
accepting peer that was written by hand never widens it.
