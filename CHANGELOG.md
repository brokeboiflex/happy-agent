# Changelog

## Unreleased

- Fixed Stop leaving the messages a person queued behind a turn waiting until their next send.
  From protocol 38 a person's stop ends the run as stopped and the next run takes up the queue at
  once; other stops (archive, another agent, hooks) still leave it waiting, and the agent's new
  `queueHeld` says so. Added `POST /v0/agents/:agentId/messages/:messageId/steer` and the client's
  `steerQueuedMessage()` to move a queued message to steering or take up a held queue.
- Added protocol 39 configuration imported from Claude Code and Codex: the daemon reads their MCP
  servers, global instructions, and skill folders on its machine at start and on
  `POST /v0/config/imports/sync` (the client's `syncConfigImports()`), reports what it read in
  `GET /v0/config` `imports`, including how many of each source's skills agents are offered
  (`skillsImported`) and why a change could not be put into use (`applyError`), and marks each MCP
  server's `origin`. Nothing is copied, and Happy Agent's own configuration wins a name clash.
  An imported server starts with the environment its own tool gives it.
- Changed: an `mcp.toml` stdio server that sets `env` now starts with only the small default
  environment plus its `env`, as one without `env` already did, instead of every variable of the
  daemon's environment. A server that relied on another variable needs it listed in `env`.
- Changed: an error about an `mcp.toml` that cannot be read or is invalid, Happy Agent's own or a
  folder's, names the file and the line and column of a syntax mistake instead of quoting the lines
  around it, which could hold a token, in the log, in what agents are told, and when the daemon
  cannot start.
- Added protocol 37 `PATCH /v0/agents/:agentId` and the client's `renameAgent()`, so a person can
  rename a session. A chosen title is final: automatic naming never writes over it.
- Fixed: an error about a `happy.toml`, a project's `happy.toml`, or `runtime.toml` that cannot be
  read or is invalid names the file and the line and column of a syntax mistake instead of quoting
  the lines around it, which could hold a provider key, when the daemon cannot start, in the CLI's
  output, in the log, in the hooks' report, and in what a restricted command tells an agent.
- Fixed: a FIFO or other special file at a configuration path, such as a folder's `mcp.toml`, is
  refused at once instead of stalling every MCP reload, folder activation, and configuration call,
  and configuration reads allocate for the file's size instead of more than a megabyte each.
- Fixed: the daemon refuses to start with a user-wide `mcp.toml` that holds tables besides
  `[mcp_servers]`, as every later read already did, instead of starting with no user-wide MCP
  servers that no reload could load.
- Fixed: when the user-wide MCP servers could not be loaded at start, they are loaded again the next
  time an agent works, instead of only after a sync, a reload, or a restart, and
  `imports.applyError` says so while they are not loaded.
- Fixed: a FIFO or other special file is refused at once, instead of stalling whatever reads it, at
  the global instructions and security documents, Claude Code's `settings.json`, Codex's
  `config.toml`, the AWS credentials files, `hooks.json` and the `happy.toml` files hooks read, a
  project's `happy.toml` as workspaces and skills read it, and a runner folder's `mcp.toml`. These
  reads allocate for the file's size, a project's `happy.toml` over 1 MB is no longer read whole,
  and a hook file over 1 MB is skipped.
- Fixed: a configuration file holding bytes that are not UTF-8 is refused as not valid UTF-8 text
  instead of being read with replacement characters, which also reported some files under the 1 MB
  limit as over it.
- Fixed: a FIFO or other special file is refused at once, instead of stalling whatever reads it, at
  Happy CLI's `access.key` and `settings.json` (which could keep the daemon from finishing start),
  Codex's and Grok's `auth.json` and Claude Code's `.credentials.json` when a sign-in, plan, or
  login expiry is read, the files provider route detection reads (Claude Code Router's
  `config.json`, the AWS config, and other Claude and Codex account folders), a Bible clone's
  `.git/info/exclude`, and a `.gitignore` or any other entry a content search walks past. Codex's
  `auth.json` over 256 KB is no longer read whole to find the ChatGPT plan, and a Git snapshot keeps
  a binary file's bytes in a buffer the size of the file instead of 1 MB each.
- Added protocol 34 owner-only HTTP routes to add and remove standalone server connections by
  URL, so desktop can connect to a cloud team without asking an admin bot.
- Added required local-plugin author/category metadata and an authenticated, generation-bound PNG
  icon capability for local and remote `rig-connect` catalog clients. This is a hard protocol 5
  cut: older Happy clients are incompatible, legacy manifests without `author`, `category`, or a
  valid bounded square PNG no longer load, and Happy must bump `@slopus/rig-connect` in lockstep
  before consuming the new catalog contract.
- Added protocol version 6 installation discovery for Happy onboarding, including stable Happy Agent data
  epochs, offline CLI inspection, explicit schema compatibility, and bounded browser-safe
  rig-connect discovery.
- Added strict local Happy Cloud enrollment records, independent default-denied capability consent,
  bounded opaque encrypted-payload storage, and live rig-connect reconciliation.
- Added parsed OSC 8 hyperlink metadata to Ghostty snapshot cells and preserved it through remote
  semantic-grid keyframes, patches, reconnect recovery, resize snapshots, and scrollback.

## 0.0.57 — 2026-07-25

- Added durable, first-class session archiving to the daemon, including archive and unarchive
  routes, filtered listings, restart persistence, user-message auto-unarchive, and global
  reconciliation events.
