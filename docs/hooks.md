# Hooks

Hooks run the person's own commands when something happens. There are two kinds, and they run in
different places:

- **Agent hooks** run inside Happy Agent's loop, on the computer where that Happy Agent runs. They
  use the configuration shape and the stdin/stdout contract of Claude Code
  ([hooks reference](https://code.claude.com/docs/en/hooks)) and Codex
  ([hooks](https://learn.chatgpt.com/docs/hooks)), so a hook written for either works here: a guard
  that blocks a command, a formatter after an edit, a `Stop` hook that keeps the agent working.
- **App hooks** run in Happy Desktop, on the computer where the app is open, whichever computer the
  agent works on. They fire when the person opens a chat, when an agent starts, asks something, or
  finishes, and when the one attention state a status light should show changes. Use them for
  lights, sounds, and notifications.

To light the person's desk when an agent needs them, use an app hook (see
[Status lights](#status-lights)). An agent hook fires on the agent's computer, which may be in
another room.

## Agent hooks

### Where they live

| File                                        | Scope                                                    |
| ------------------------------------------- | -------------------------------------------------------- |
| `hooks.json` beside the user's `happy.toml` | Every agent of this Happy Agent                          |
| `[hooks]` in the user's `happy.toml`        | The same, written as TOML                                |
| `[hooks]` in a project's root `happy.toml`  | Agents working in that folder, once the person trusts it |

The user's configuration folder is `~/Happy/Config` on macOS, `~/happy/config` on Linux, and
`%USERPROFILE%\happy\config` on Windows; `HAPPY_HOME_DIR` moves it. Every source applies at once.
The same command configured twice for an event runs once. Files are reread when they change, so an
edit applies to the next event without `happy-agent reload`. A file that does not parse is skipped
and reported in the agent log; the other files still apply.

A project's hooks run only when the person's `hooks.json` lists the project, or a folder above it,
under `trustedProjects`. What looks trusted is trusted: a folder counts when it is inside a listed
folder either as the path it was opened at or as the real folder it is. So a listed path written
through a link trusts its project, and a folder opened through a link inside a trusted project is
trusted too; the folder that link points to, opened at its own place, is not. A repository cannot
make this computer run its commands by being opened, and a project file cannot trust itself. `"disableAllHooks": true` turns every agent hook off.

```json
{
    "trustedProjects": ["~/code/my-app"],
    "hooks": {
        "PreToolUse": [
            {
                "matcher": "Bash",
                "hooks": [{ "type": "command", "command": "~/bin/check-command.sh", "timeout": 30 }]
            }
        ],
        "PostToolUse": [
            {
                "matcher": "Edit|Write",
                "hooks": [
                    {
                        "type": "command",
                        "command": "npx prettier --write \"$(jq -r '.tool_input.file_path // empty')\""
                    }
                ]
            }
        ]
    }
}
```

The same in a project's `happy.toml`:

```toml
[[hooks.PreToolUse]]
matcher = "Bash"
[[hooks.PreToolUse.hooks]]
type = "command"
command = "./scripts/check-command.sh"
```

Writing either file is a change outside the workspace or to a protected project file, so an agent's
write is reviewed in Auto and needs Full access otherwise.

### Handlers

Only `"type": "command"` runs. A handler of another type (`http`, `prompt`, `agent`, `mcp_tool`) or
one with Claude Code's `if` filter is skipped with a warning, so the rest of a file copied from
Claude Code or Codex still works.

| Field            | Meaning                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| `command`        | Run through the system shell: `/bin/sh` on macOS and Linux, `cmd.exe` (`%ComSpec%`) on Windows |
| `commandWindows` | Replaces `command` on Windows (Codex)                                                          |
| `args`           | Run `command` directly with these arguments and no shell (Claude Code's exec form)             |
| `timeout`        | Seconds; default 600, 30 for `UserPromptSubmit`, 3 for `SessionEnd` and `Interrupt`            |
| `async`          | Run in the background; the event does not wait and the hook decides nothing                    |
| `statusMessage`  | Accepted for compatibility                                                                     |
| `onFailure`      | `"block"` makes a crash, timeout, or unreadable output block like exit code 2                  |

A matcher that is absent, `""`, or `"*"` matches everything. One made only of letters, digits, `_`,
`-`, spaces, `|`, and `,` is an exact list of names; anything else is an unanchored regular
expression. Tool names are the provider's own: `Bash`, `Edit`, `Write`, `Read` for Claude models;
`exec_command`, `apply_patch` for GPT models; `mcp__<server>__<tool>` for MCP tools. As in Codex,
`exec_command` and `shell` also match `Bash`, `apply_patch` matches `Edit` and `Write`, and
`spawn_agent` matches `Agent`.

Hook input shows GPT models' tools the way Codex does, so a hook written for Codex reads them
unchanged: `exec_command` arrives as `tool_name: "Bash"` with the command line in
`tool_input.command` (beside its own `cmd`) and `happy_tool_name: "exec_command"`, and
`apply_patch` carries the patch text in `tool_input.command` (beside its own `patch`). A
`PreToolUse` rewrite may change either `command` or the native field; whichever changed runs.

Hooks run on Happy Agent's computer with the person's own permissions, outside the agent sandbox,
like Claude Code's and Codex's. The process starts in the agent's folder, or in the home folder
when that folder is on a runner. `HAPPY_PROJECT_DIR` and `CLAUDE_PROJECT_DIR` name the agent's
folder and `HAPPY_HOOK_EVENT` the event. On timeout the whole process tree is killed.

### Events

| Event                       | Fires                                                                               | Matcher                                                                                                             | What it can do                                        |
| --------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `SessionStart`              | A new conversation's first message, before `UserPromptSubmit`; after a compaction   | `startup`, `compact`                                                                                                | Add context                                           |
| `SubagentStart`             | A delegated agent's first run                                                       | `subagent`                                                                                                          | Add context                                           |
| `UserPromptSubmit`          | A message reaches the agent, before the model sees it                               | —                                                                                                                   | Add context; block (stops the run; the message stays) |
| `PreToolUse`                | Before a tool runs                                                                  | Tool name                                                                                                           | Block the call; rewrite its arguments; add context    |
| `PostToolUse`               | After a tool succeeds                                                               | Tool name                                                                                                           | Feedback and context for the model                    |
| `PostToolUseFailure`        | After a tool fails                                                                  | Tool name                                                                                                           | Feedback and context for the model                    |
| `Notification`              | The agent asks the person something, or a harness or MCP server asks for permission | `agent_needs_input`, `permission_prompt`, `elicitation_dialog`                                                      | Observe only                                          |
| `Stop`                      | The agent is about to finish its run                                                | —                                                                                                                   | Block: keep working with the reason as feedback       |
| `SubagentStop`              | A delegated agent is about to finish                                                | `subagent`                                                                                                          | The same                                              |
| `StopFailure`               | A run ended with an error                                                           | The error: `rate_limit`, `authentication_failed`, `server_error`, `unknown`, or a [failure kind](#when-a-run-fails) | Observe only                                          |
| `Interrupt`                 | The person stopped a run                                                            | —                                                                                                                   | Observe only                                          |
| `PreCompact`, `PostCompact` | Around a compaction                                                                 | `auto`                                                                                                              | Observe only                                          |
| `SessionEnd`                | A conversation is archived                                                          | `other`                                                                                                             | Observe only                                          |

Observe-only events run in the background and never hold the agent up. `Notification` fires the
moment the question exists, not after a delay. A call a `PreToolUse` hook refused fires no
`PostToolUse` or `PostToolUseFailure`. `Stop` does not fire for a run the person
interrupted or one that failed; those fire `Interrupt` and `StopFailure`.

### Input

Each command gets one JSON object on stdin. Every event carries `hook_event_name`, `session_id`
(the agent ID), `cwd`, and `transcript_path` (`null`; Happy Agent keeps no transcript file). Events
of an agent's loop also carry `model`, `turn_id` where there is one, `permission_mode` (Claude
Code's nearest name: `bypassPermissions`, `auto`, `default`, or `plan`), and
`happy_permission_mode` (`full_access`, `auto`, `workspace_write`, or `read_only`).

| Event                           | Fields                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `SessionStart`                  | `source`                                                                                              |
| `SubagentStart`, `SubagentStop` | `agent_id`, `agent_type` (`subagent`), `parent_session_id`                                            |
| `UserPromptSubmit`              | `prompt`                                                                                              |
| `PreToolUse`                    | `tool_name`, `tool_input`, `tool_use_id`                                                              |
| `PostToolUse`                   | `tool_name`, `tool_input`, `tool_use_id`, `tool_response`                                             |
| `PostToolUseFailure`            | `tool_name`, `tool_input`, `tool_use_id`, `error`                                                     |
| `Notification`                  | `notification_type`, `message`, `title`                                                               |
| `Stop`, `SubagentStop`          | `stop_hook_active`, `last_assistant_message`                                                          |
| `StopFailure`                   | `error`, `error_details`, `last_assistant_message`, and the [failure's own fields](#when-a-run-fails) |
| `Interrupt`                     | `source` (`user`), `reason` (`stop`)                                                                  |
| `PreCompact`, `PostCompact`     | `trigger`; `PreCompact` also `custom_instructions` (`null`)                                           |
| `SessionEnd`                    | `reason`                                                                                              |

### When a run fails

`StopFailure` gives `error` in Claude Code's words, so a hook written for it matches unchanged.
Claude Code calls both a spent usage limit and a momentary throttle `rate_limit`, so the matcher
also tests Happy Agent's own kind, which tells them apart:

| `happy_failure_kind`                                              | `error`                 | Meaning                                               |
| ----------------------------------------------------------------- | ----------------------- | ----------------------------------------------------- |
| `usage_limit`                                                     | `rate_limit`            | The account is out of quota                           |
| `no_account_available`                                            | `rate_limit`            | A pool has no usable account left                     |
| `rate_limited`                                                    | `rate_limit`            | The provider is throttling; try again soon            |
| `signin_missing`                                                  | `authentication_failed` | The account is not signed in                          |
| `provider_unavailable`                                            | `server_error`          | The provider is overloaded or failing                 |
| `network`, `context_too_long`, `provider_disabled`, or `internal` | `unknown`               | Unreachable, chat too long, turned off, anything else |

`happy_failure_message` is one sentence for the person. `happy_provider_id` and
`happy_provider_name` name the account, or `happy_provider_name` alone the pool.
`happy_resets_at` is when a spent limit resets, in Unix milliseconds, or `null` when the provider
did not say. A pool that moves on to another account does not fail and fires nothing.

To hear about every agent that runs out of quota:

```json
{
    "hooks": {
        "StopFailure": [
            {
                "matcher": "usage_limit|no_account_available",
                "hooks": [{ "type": "command", "command": "~/bin/out-of-quota.sh" }]
            }
        ]
    }
}
```

The matcher passes when either name matches. A pattern that starts by excluding a name, such as
`^(?!usage_limit)`, passes only when neither name is excluded. Write the exclusion at the start: one
placed elsewhere, as in `^((?!usage_limit).)*$`, is tested like any other pattern, so a spent quota
still passes it through its other name, `rate_limit`.

Claude Code and Codex CLI sessions report their own typed errors in the same kinds. ACP agents such
as OpenCode have an error code only for a missing sign-in, so their other failures are recognized
by the wording of the error, and one that is not recognized is `internal`.

### Output

- **Exit 0** with nothing printed does nothing. With one JSON object printed, its fields apply.
  With plain text, the text becomes context on `SessionStart`, `SubagentStart`, and
  `UserPromptSubmit` and is ignored elsewhere.
- **Exit 2** blocks; stderr is the reason. On `PreToolUse` the model is told
  `Tool call blocked by PreToolUse hook: <reason>. Tool: <name>`. On `Stop` the agent keeps working
  with the reason as feedback. On `PostToolUse` the reason is feedback the model reads next.
- **Any other exit**, a timeout, or JSON that does not parse is a failure: it is logged and changes
  nothing, unless the handler sets `"onFailure": "block"`. JSON is read only on exit 0, as in Codex.

| JSON field                                                                  | Effect                                                                                                      |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `decision: "block"`, `reason`                                               | Block, with the reason                                                                                      |
| `hookSpecificOutput.permissionDecision: "deny"`, `permissionDecisionReason` | `PreToolUse`: block the call                                                                                |
| `hookSpecificOutput.updatedInput`                                           | `PreToolUse`: run with these arguments, which permissions then review                                       |
| `hookSpecificOutput.additionalContext`                                      | A system notice the model reads before its next response                                                    |
| `continue: false`, `stopReason`                                             | `UserPromptSubmit`, `PreToolUse`, `PostToolUse`: stop the run, as the stop button does; `Stop`: let it stop |
| `systemMessage`                                                             | Written to the agent log                                                                                    |

Text a hook returns is capped at 10,000 characters. When several hooks of one event answer, any
block wins and every reason and context is kept. A `Stop` hook that keeps blocking ends after eight
continuations in a row without a tool call, as in Claude Code; check `stop_hook_active` to avoid
looping.

### Differences from Claude Code and Codex

- `permissionDecision: "allow"` does not skip Happy Agent's permission mode, and `ask` and `defer`
  change nothing. A hook can only refuse or rewrite a call; the mode and the Auto reviewer still
  decide what runs. A refusal from a hook needs no review.
- A blocked `UserPromptSubmit` does not erase the message. The message is already part of the
  conversation when the hook runs, so a block (or `continue: false`) stops the run the way the stop
  button does: the request to the model is cancelled as it opens, nothing the model would have said
  is recorded, and the run ends as stopped. The reason goes to the agent log, not to the person.
- There are no `PermissionRequest`, `PostToolBatch`, `PreModelRequest`, or other events not listed
  above.
- Hooks run for Happy Agent's own loop on every provider. A conversation running Claude Code or
  Codex CLI as a harness runs those programs' own configured hooks instead; Claude Code reads its
  user, project, and local settings, and Codex its own `hooks.json` and trust.

## App hooks

App hooks live in Happy Desktop's own file, `~/.happy/desktop/hooks.json`, in the same shape. Only
`command` handlers run, with `command`, `commandWindows`, `args`, and `timeout` (default 30
seconds). One with Claude Code's `if` filter is skipped, as for agent hooks. The app rereads the
file when it changes. Problems, such as a matcher that is not a valid pattern, are written to the
app's debug log.
The window cannot write this file and never chooses what runs; it only reports what happened.

They run on the computer where Happy Desktop is open, with the person's login-shell environment, in
the background; nothing ever waits for them. Conversations of a muted or hidden bot, and sessions
in a hidden Projects section, fire no `AgentStarted`, `AgentAsked`, or `AgentFinished` and do not
count toward `AttentionChanged`, as they never mark the Dock or chime. `ChatOpened` fires for any
conversation the person opens.

| Event              | Fires                                                                | Matcher tests                                                                                    |
| ------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `ChatOpened`       | The person opens a conversation                                      | The computer's name                                                                              |
| `AgentStarted`     | A conversation's agent starts working                                | The computer's name                                                                              |
| `AgentAsked`       | An agent asks the person something, or something asks for permission | `question` or `permission`                                                                       |
| `AgentFinished`    | A conversation's agent finishes                                      | `completed`, `failed`, or `stopped`; for a failed run also its [failure kind](#when-a-run-fails) |
| `AttentionChanged` | The state a status light should show changes                         | `asking`, `unread`, `working`, `idle`                                                            |
| `AppClosing`       | The app quits                                                        | `closed`                                                                                         |

`AttentionChanged` is the one to drive a light with. It looks at every conversation on every
connected computer and reports the most urgent state: `asking` when any agent waits for an answer,
otherwise `working` when any agent works, otherwise `unread` when a finished agent's work is still
unseen, otherwise `idle`. Unread lasts until the person opens the conversation, which is why it
ranks below working. The event fires only when that state changes and has held for a moment, so
connecting computers and quick transitions do not flicker, and a newly opened window reports its
current state once. Each state's hooks finish before the next state's start, so the light always
ends on the newest state. That holds for commands that stay in the foreground: one that puts itself
in the background is neither waited for nor ended.

stdin carries `hook_event_name` and, for the conversation events, `computer`, `happy_agent_id`,
`session_id`, `title`, and `cwd`. `AgentAsked` adds `ask`, `asking_agent_id`, `question`, and
`header`; `AgentFinished` adds `outcome` and, for a failure the agent gave a reason for,
the same [failure fields](#when-a-run-fails) `StopFailure` gets, `happy_failure_kind` and the rest;
`AttentionChanged` carries `state` and the counts
`asking`, `unread`, and `working`. `HAPPY_HOOK_EVENT` names the event, and `HAPPY_ATTENTION` the
state on `AttentionChanged` and `AppClosing`, so a one-line command needs no JSON parsing.

### Status lights

[OpenRGB](https://openrgb.org/) drives most PC RGB hardware from one command on Windows, macOS, and
Linux. Without `--device` it sets every device; `--mode static` keeps a running effect from hiding
the color; colors are six hex digits without `#`
([cli.cpp](https://gitlab.com/CalcProgrammer1/OpenRGB/-/raw/master/cli.cpp)). On Windows it
installs as `C:\Program Files\OpenRGB\OpenRGB.exe` and is not on `PATH`; on macOS the program is
`OpenRGB.app/Contents/MacOS/OpenRGB`, shown below for an app kept in `/Applications`. With an OpenRGB server already running, such as the Windows
installer's system service or the app with **Start Server**, each command connects to it instead of
scanning the hardware again. `--profile <name>` loads a profile saved in OpenRGB.

```json
{
    "hooks": {
        "AttentionChanged": [
            {
                "matcher": "asking",
                "hooks": [
                    {
                        "type": "command",
                        "command": "/Applications/OpenRGB.app/Contents/MacOS/OpenRGB --mode static --color FF2000",
                        "commandWindows": "\"C:\\Program Files\\OpenRGB\\OpenRGB.exe\" --mode static --color FF2000"
                    }
                ]
            },
            {
                "matcher": "unread",
                "hooks": [
                    {
                        "type": "command",
                        "command": "/Applications/OpenRGB.app/Contents/MacOS/OpenRGB --mode static --color 00FF40",
                        "commandWindows": "\"C:\\Program Files\\OpenRGB\\OpenRGB.exe\" --mode static --color 00FF40"
                    }
                ]
            },
            {
                "matcher": "working",
                "hooks": [
                    {
                        "type": "command",
                        "command": "/Applications/OpenRGB.app/Contents/MacOS/OpenRGB --mode static --color 0040FF",
                        "commandWindows": "\"C:\\Program Files\\OpenRGB\\OpenRGB.exe\" --mode static --color 0040FF"
                    }
                ]
            },
            {
                "matcher": "idle",
                "hooks": [
                    {
                        "type": "command",
                        "command": "/Applications/OpenRGB.app/Contents/MacOS/OpenRGB --profile Idle",
                        "commandWindows": "\"C:\\Program Files\\OpenRGB\\OpenRGB.exe\" --profile Idle"
                    }
                ]
            }
        ],
        "AppClosing": [
            {
                "hooks": [
                    {
                        "type": "command",
                        "command": "/Applications/OpenRGB.app/Contents/MacOS/OpenRGB --profile Idle",
                        "commandWindows": "\"C:\\Program Files\\OpenRGB\\OpenRGB.exe\" --profile Idle"
                    }
                ]
            }
        ]
    }
}
```

A home light works the same way through any command it accepts, for example a Home Assistant
webhook trigger: `curl -X POST http://<home-assistant-address>/api/webhook/<webhook-id>`
([webhook trigger](https://www.home-assistant.io/triggers/webhook/)).
