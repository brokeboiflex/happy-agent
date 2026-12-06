# Hooks module learnings

## Hooks follow Claude Code and Codex, not a format of our own

The person asked for "normal agent hooks the way Codex does, and Claude too" beside lifecycle
hooks for things like PC RGB lighting. The module therefore reads the exact configuration shape
both vendors use (`hooks` → event → matcher groups → handlers), sends their stdin fields, and reads
their outputs, so hooks copy over unchanged. Where the two differ, the safer reading wins: JSON is
read only on exit 0 (Codex), `allow` never skips Happy Agent's permission mode, and a project's
hooks need the person's trust in the user's `hooks.json` because a repository must not run code on
this machine by being opened.

## Status lights are app hooks, not agent hooks

"Agent asks a question", "finishes", and "user opens chat" describe where the person sits, which
need not be where the agent runs. Those signals are Happy Desktop's app hooks; this module's
`Notification` and `Stop` serve hooks that belong with the agent.

## A blocked prompt stops the run but stays in the conversation

`UserPromptSubmit` runs from `messageAccepted`, after the message is durable, and a block aborts the
run there. Agent Base checks the abort only when it opens the provider request, so the request is
cancelled at once rather than never made. Refusing the message before admission would need the
send route to consult hooks, which is an API change.

## Codex's shell tool reaches hooks as Bash with `command`

A live run with real Claude and GPT models found that a guard written for Codex, reading
`.tool_input.command`, saw nothing on Happy Agent's `exec_command`, whose argument is `cmd`, so it
would have let every command through. Codex reports its shell tool to hooks as `Bash` with the
command line in `command`, and `apply_patch` with the patch in `command`. Hook input now does the
same beside the native fields (`happy_tool_name` keeps `exec_command`), and a `PreToolUse` rewrite
of `command` goes back into `cmd` or `patch`. The same run showed `SessionStart` reporting no
model, because the first loop starts before its message selects one; it now fires from that first
message. A call a hook refused no longer fires `PostToolUseFailure`, matching Claude Code.
