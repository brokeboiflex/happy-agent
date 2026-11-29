# Mesh transfer persistence

Two tables of the `meshTransfers` module alone, so a build without it opens the same data.

```text
happy_agent_mesh_transfers        one row per transfer this node knows
  id (key) | direction | node_id | source | requested_destination | destination | kind
  | if_exists | state | error | files_* | bytes_* | created_at | updated_at | finished_at

happy_agent_mesh_transfer_files   one row per finished file
  transfer_id + path (key) | destination | size | sha256 | status | error
```

The transfer row is written when the record is published: on every change of state and at most
once a second for progress. `destination` is stored as soon as it is settled, before anything is
written under it, so a resumed transfer with `rename` keeps the name it chose. File rows are
what a resumed run reads to know which files are done, and what the API and the tools page
through. The 100 most recently ended transfers are kept; older ones go with their file rows.
