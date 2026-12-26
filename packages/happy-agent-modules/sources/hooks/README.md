# Hooks

`HooksModule` runs the person's hook commands at points of the agent loop, in the configuration
shape and stdin/stdout contract Claude Code and Codex share. The user-facing reference, including
Happy Desktop's app hooks, is [`docs/hooks.md`](../../../../docs/hooks.md).

```ts
const hooks = new HooksModule(config, compute, userInput, abort, history);
```

It takes the config module for the user's `hooks.json` and `happy.toml` paths, the compute module
for the folder an agent works in, the user-input module to hear about questions as they are asked,
the abort module to stop a run the way the stop button does, and the history module for why a run
failed. It must come after history, whose settling hook records that reason first, and before the
permissions module, so permissions review a call after a hook rewrote it and never review one a
hook already refused.

## How it is put together

`HooksModule` turns Agent Base's hooks into events and applies the answers. `impl/HookDispatcher`
decides which hooks an event runs and what their answers add up to, and reaches the outside only
through the two ports in `impl/hookPorts.ts`:

| Port         | Asks                              | Adapter                                                 |
| ------------ | --------------------------------- | ------------------------------------------------------- |
| `HookSource` | Which hooks does this event have? | `impl/HookFiles`: `hooks.json` and `happy.toml`         |
| `HookRunner` | What does this hook answer?       | `impl/HookCommands`: a process, its stdin and exit code |

What a hook is lives in `@slopus/happy-agent-hooks`, which Happy Desktop's app hooks use too: the
file format, the matcher, which hooks an event selects, reading a hook file, running a command, and
the fields that say why a run failed. This module adds what is the agent's own: its events and time
limits (`HookConfiguration.ts`), its three places for hooks (`HookFiles`), and what an exit code
(`interpretHookRun`) and a JSON answer (`hookAnswer`) mean to a run.

The module builds both adapters itself, so its constructor still takes only modules. Another way to
write or run hooks is another adapter; the dispatcher does not change.

## Sources

The user's `hooks.json`, `[hooks]` in the user's `happy.toml`, and `[hooks]` in a project's root
`happy.toml` when the user's `hooks.json` lists that folder or one above it under
`trustedProjects`, matched by the path the folder was opened at or its real path
(`impl/isTrustedProject.ts`). Each file is parsed again only when its size or modification time changes; a
broken file is reported once per version and contributes nothing. So is anything but a regular
file, such as a FIFO, which is never waited on, a file over 1 MB, and one that is not UTF-8 text.
The report gives the line and column of a TOML mistake, never the parser's message, which quotes
the lines around it, and those can hold a provider key. Parsing is lenient per handler: a hook type other than `command`, or
Claude's `if` filter, skips that handler with a warning.

## Events and the hooks they ride on

| Event                                     | Agent Base hook                                                                        |
| ----------------------------------------- | -------------------------------------------------------------------------------------- |
| `SessionStart` / `SubagentStart`          | `messageAccepted` of the first message of an agent `agentCreatedTransact` marked fresh |
| `SessionStart` (`compact`), `PostCompact` | `afterCompaction` with a completed result                                              |
| `PreCompact`                              | `beforeCompaction`                                                                     |
| `UserPromptSubmit`                        | `messageAccepted`, for user and agent messages                                         |
| `PreToolUse`                              | `beforeToolCall`                                                                       |
| `PostToolUse` / `PostToolUseFailure`      | `afterToolCall`, except for a call a `PreToolUse` hook refused                         |
| `Interrupt`                               | `afterTurn` of an aborted turn a hook did not stop                                     |
| `Stop` / `SubagentStop`                   | `afterAgentLoop`, unless the run was interrupted or its last inference failed          |
| `StopFailure`                             | `afterAgentSettled` with an error                                                      |
| `SessionEnd`                              | `agentArchived`                                                                        |
| `Notification`                            | `UserInputModule.onEvent` for `user_input_requested`                                   |

Context a hook returns waits in the run's KV and reaches the model as system notices from
`systemNotificationsTransact` at the next inference boundary. A `Stop` block returns an `inject`
action, which makes Agent Base run another turn; the run KV counts continuations so the eighth in
a row without a tool call ends the run. Observe-only events run in the background.

Commands run on this machine through the shared `HookProcesses` with the shell (`/bin/sh`, or
`%ComSpec%` on Windows), each leading its own process group on macOS and Linux so a timeout kills
its whole tree; `close()` kills whatever still runs at shutdown.
