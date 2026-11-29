# Mesh transfer tools

`meshTransferTools.ts` defines the four common tools every agent receives while a peer is
configured.

```text
send_to_node / fetch_from_node -> start once per tool call -> wait up to wait_seconds -> report
check_transfer -> wait up to wait_seconds -> report        cancel_transfer -> stop -> report
```

- `send_to_node` and `fetch_from_node` take `node_id`, `path`, and optionally `destination`,
  `if_exists`, and `wait_seconds`. The transfer ID is minted once in the call's own store, so a
  call that runs again after a restart waits for the same transfer. They read or write outside
  the workspace on two machines, so they require Auto or Full access and are reviewed in Auto
  with the exact paths disclosed.
- `check_transfer` reads local state and may wait; `cancel_transfer` stops a transfer. Neither
  is reviewed.

Every result is the transfer's record, the first 50 files with destination, size, and SHA-256,
and one sentence saying where things stand. A transfer that outlives `wait_seconds` is returned
as still running with its ID.
