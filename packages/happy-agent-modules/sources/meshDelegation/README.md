# Mesh delegation

`MeshDelegationModule` hands a task from an agent on one node to another node and brings the
answer back. It is `create_agent` across machines: the other node creates a fresh agent for the
work, and its final message returns to the agent that asked. The wire contract is "Delegated
tasks" in [`API_P2P.md`](../../../happy-agent/API_P2P.md).

```text
   asking node                                        node that runs the task
   delegate_to_node --- delegate.start -------------> TasksModule: new task, new agent,
     row: starting -> running                          folder of its own, prompt as first message
     wait up to wait_seconds                           row: running
        |                                                  |  agent settles (first time)
        |                                              row: completed/failed + durable report
     row: completed  <-- delegate.finished ----------- sent until acknowledged, across
        |                 (acknowledged once durable)   closed sessions and restarts
        +-- tool call still waiting -> its result
        +-- nobody waiting -> message in the asking agent's conversation

   delegate.status / delegate.cancel   <- check_node_task, cancel_node_task
   delegate.agents                     <- list_node_agents
```

It takes Config (the default model), Mesh (procedures, node state), Tasks (the visible
conversation), Bots (for listing), Abort (to cancel), Collaboration (the models offered to
delegated work), and Durable Functions (the report).

## On the node that runs the task

`delegate.start` creates a task through `TasksModule`: one new agent in `Tasks/<name>`, listed
with that installation's other tasks, which a person there can open, follow, and steer. The
agent, the prompt as its first message, and the module's row commit in one transaction, keyed by
the asking node and its task ID, so a start asked twice creates one agent. The agent runs on the
model that was asked for when this node offers it to delegated work, otherwise on this node's
default; a model it does not offer is refused with a sentence listing what it does. It runs in
the permission mode the asking agent passed on.

The module keeps the last thing a marked agent's run said, the way Collaboration does for a
collaborator: a tool call forgets it, so only text after the run's last tool call is the answer.
In the transaction that settles the agent it records how the task ended and invokes the durable
report. The report sends `delegate.finished` until the asking node acknowledges it, pausing up to
30 seconds and waking when the registry changes. Only the first settlement ends the task; the
conversation stays and may go on with a person.

## On the asking node

`delegate(ctx, input, commit)` is what the tool calls. Its row says where the task stands, and two
flags say how the asking agent hears the outcome: `detached` once no tool call is waiting, and
`delivered` once it has been told. One transaction decides each time:

- the report arrives while a tool call waits: the row ends, the call is woken, and the call
  records the outcome as its result in the same transaction that sets `delivered`;
- the report arrives after the wait ended: the outcome is steered into the asking agent's
  conversation in the transaction that ends the row, under the task ID as its message ID;
- the tool call was interrupted: it records nothing, and whatever is owed goes to the
  conversation instead.

So the outcome reaches the agent once, as a tool result or as a message, whichever daemon
restarted in between. A start whose answer never arrived leaves the row `starting`;
`check_node_task` asks the node and settles it either way.

## From another module

```ts
const outcome = await delegation.delegate(ctx, {
    taskId: createId(), // names the task for good; the same ID never starts a second one
    fromAgentId, // the agent that hears the answer
    request: { nodeId: "pc", title: "Render the frames", prompt },
    permissionMode: "auto",
    waitMs: 600000,
});
if (outcome.delivery === "answered") use(outcome.delegation.answer, outcome.delegation.folder);
```

`check`, `cancel`, `get`, and `listAgents(ctx, nodeId)` are the rest.

## Failures an agent can read

Every failure is the task ending `failed` or `cancelled` with one sentence: the node is not
configured, is offline and can or cannot be woken (from `MeshModule.describeFailure`), runs a
daemon without the mesh or without this feature, does not offer the model, the remote run failed
with its own error text, it was stopped by hand on that node, or it was cancelled.

## Files

- `MeshDelegationModule.ts` — both sides: the asking node's rows and delivery, the running
  node's handlers, settlement, and report.
- `MeshDelegation.ts` — the schemas and procedure definitions.
- `persistence/` — the two tables.
- `tools/` — the four agent tools.
