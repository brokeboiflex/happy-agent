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

## Project trust: what looks trusted is trusted

Trust compared the listed path with the agent's folder as written only. Projects are registered by
their real path, so a `trustedProjects` entry written through a link (`/tmp` on macOS is one) never
matched and the project's hooks silently did not run. A folder now counts as trusted when it is
inside a listed folder either as the path it was opened at or as the real folder it is. The owner
chose this (2026-12-19) over real-folders-only, which had also stopped trusting a folder opened
through a link inside a trusted project: predictable and permissive beats strict here, since trust
only decides whether a project's own `[hooks]` run, not what agents may do. The folder a link points
to is still not trusted when opened at its own place, and a path that does not exist trusts
nothing.

## A broken hook file is named, not quoted

A syntax mistake in a `happy.toml` was logged as `Hooks in <path> were skipped:` followed by the
TOML parser's message, which quotes the lines around the mistake, such as a provider's `api_key` in
the same file. The report now gives the line and column of a TOML mistake, and says only that
`hooks.json` is not valid JSON, since a JSON parser may quote the text too.

## A hook file is read only when it is a regular file within the bound

The module stat'ed each file for its cache stamp, which a FIFO passes, then read it whole and in
blocking mode, so a FIFO at `hooks.json` or a trusted project's `happy.toml` held every hook
dispatch that read it forever, and a file of any size was read into memory. Hook files are now read
through `utils/readRegularFile`: anything but a regular file is never waited on, a file over 1 MB,
the bound of every configuration file, is not read, and a file that is not UTF-8 text is not
decoded with replacement characters. Each is reported once per version and contributes nothing,
like a broken file.

## StopFailure says why, in Claude Code's words and ours

The person asked for hooks on agents running out of quota. `StopFailure` fired, but always as
`unknown`, so a hook had to parse the error text. It now reports the typed failure History recorded
for the run. Claude Code has one name, `rate_limit`, for a spent limit and a throttle, so `error`
keeps that name for hooks copied from it, and the matcher also accepts our kind (`usage_limit`,
`no_account_available`). The failure is read inside the settling transaction, which names the exact
run; after it commits, a queued message may already have started the next one.

The `happy_*` fields come from `hookFailureFields` in `@slopus/happy-agent-hooks`, which Happy
Desktop's `AgentFinished` uses too: the two once had a copy each, under different names.

## Ports inside the module, never handed to it

The person asked for real ports and adapters here (2026-12-24). The repository bans a host object
that does a module's outside work for it, so the ports are internal: the module owns the
dispatcher and both adapters and joins them, and still reaches files and processes itself.

## One hook engine for the agent and the desktop

Happy Desktop had its own parser, matcher, file reader and command runner for app hooks, and they had
drifted: a broken matcher was reported here and silently ignored there, and a FIFO at its
`hooks.json` stopped every app hook. The engine is now one package without dependencies,
`@slopus/happy-agent-hooks`. It is not part of the API client, because the desktop's main process
runs an older published client than its window, and hooks are not part of the API.
