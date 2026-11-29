# Mesh delegation tools

`meshDelegationTools.ts` defines the four common tools every agent receives while a peer is
configured.

```text
delegate_to_node -> start once per tool call -> wait up to wait_seconds -> answer or "still running"
check_node_task  -> ask the node -> wait -> answer        cancel_node_task -> stop on the node
list_node_agents -> the node's bots and tasks, for send_peer_agent_message
```

- `delegate_to_node` takes `node_id`, `title`, `text`, and optionally `model`, `effort`,
  `provider`, `read_only`, `full_mode`, and `wait_seconds`, mirroring `create_agent`. The task ID
  is minted once in the call's own store. It starts work on another machine, so it requires Auto
  or Full access and is reviewed in Auto. The new agent runs in the calling agent's persistent
  permission mode unless `read_only` hands it less; `full_mode` is refused unless the caller is in
  Full access.
- `check_node_task` and `cancel_node_task` take the `task_id` and accept only tasks the calling
  agent handed over. Cancelling aborts a run on another machine and is reviewed in Auto.
- `list_node_agents` asks the node and changes nothing; it is never reviewed.

A task result is the remote agent's final message under one sentence saying which agent on which
node finished, and its folder there.
