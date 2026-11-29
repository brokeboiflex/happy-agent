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

The table belongs to the `mesh` module alone, so a build without that module ignores its
migrations and opens the same data unchanged.
