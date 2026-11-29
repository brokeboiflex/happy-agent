# Mesh delegation persistence

Two tables of the `meshDelegation` module alone, so a build without it opens the same data.

```text
happy_agent_mesh_delegations       tasks this node handed to another
  task_id (key) | node_id | from_agent_id | title | state | agent_id | folder | answer | error
  | detached | delivered | created_at | finished_at

happy_agent_mesh_delegated_tasks   tasks another node handed to this one
  node_id + task_id (key) | from_agent_id | agent_id | folder | state | answer | error
  | reported | created_at | finished_at
```

`detached` means no tool call is waiting for the answer, so it goes to the asking agent's
conversation; `delivered` means the agent has been told. `reported` means the asking node
acknowledged the outcome. The 200 most recently ended and delivered delegations are kept.
