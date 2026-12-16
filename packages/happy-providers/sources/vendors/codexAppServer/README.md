# Codex app-server driver

Drives Codex directly through `codex app-server` (JSON-RPC v2 over stdio) as a first-class Happy
provider (`CodexAppServerProvider` / `CodexAppServerSession`), and also retains the legacy
[`protocol/acp`](../../protocol/acp/README.md) adapter (`codexAppServerConnect.ts`) for existing
callers.

- Sessions map 1:1 to Codex threads (`thread/start`, `thread/resume`, `thread/revert`,
  `thread/fork`, `thread/compact/start`, `thread/list`, `thread/turns/list`, `thread/items/list`);
  prompts run via `turn/start` with model, reasoning effort, and sandbox/approval policy.
- Mid-turn steering uses `turn/steer`; warm stops send `turn/interrupt` and keep the app-server
  process warm via `ProcessTreeSupervisor` when zero descendants remain.
- Skills come from `skills/list` and refresh dynamically on `skills/changed`.
- Happy's caller-owned tools are served over `McpToolBridge` as an `mcp_servers` entry in thread
  config; command, file, permission, MCP elicitation, and `item/tool/requestUserInput` prompts
  route to `HarnessCallbacks`.

## Files

- `CodexAppServerProvider.ts` — `BaseProvider` implementation with `ExternalSessionsPort`.
- `CodexAppServerSession.ts` — `BaseSession` implementation with segregated `HarnessSessionPorts`.
- `impl/CodexAppServerClient.ts` — low-level JSON-RPC subprocess client and subagent tracker.
- `impl/codexProtocolSchemas.ts` — TypeBox runtime schemas for Codex app-server v2 messages.
- `impl/CodexResponseEvents.ts` — native notification-to-`SessionEvent` stream assembler.
- `impl/codexTranscript.ts` — prompt serialization and external turn/item transcript conversion.
- `codexAppServerConnect.ts` — legacy ACP connection driver (kept intact for existing callers).
- `impl/codexItemUpdates.ts` — legacy app-server items → ACP tool call updates.
- `resolveCodexExecutable.ts` — which `codex` to start: pinned, on PATH, or through `npx`.
