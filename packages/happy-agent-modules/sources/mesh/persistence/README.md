# Mesh persistence

One table, `happy_agent_mesh_nodes`, with one row per configured peer that has ever been seen:

```text
node_id (key) | record_json | recorded_at | last_online_at
```

`record_json` is the last record the peer announced, read back through the same schema that
checks a record arriving from the session; a stored record this build cannot read becomes `null`
instead of failing the start. `last_online_at` is the last moment this daemon knew the peer to be
online. Link state itself is never stored: every peer is offline when a daemon starts. A peer
removed from the settings loses its row.

A second table, `happy_agent_mesh_pairings`, has one row per peer that was joined through an
invitation:

```text
node_id (key) | role | paired_at
```

`role` is `accept` on the installation that invited and is dialed, and `connect` on the one that
joined and dials. The row holds no secret: the pair token and the address live in the daemon's
own `[peer_messaging]` settings, where the link reads them. The row is written in the same
transaction that admits that settings change, and goes when the peer is removed or is no longer
configured. It is what marks a peer as joined by invitation, and what tells the listener after
a restart that a peer still dials in.

Both tables belong to the `mesh` module alone, so a build without that module ignores its
migrations and opens the same data unchanged.
