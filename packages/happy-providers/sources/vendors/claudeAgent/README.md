# Claude Agent driver

Drives unmodified Claude Code in process through `@anthropic-ai/claude-agent-sdk`.

## First-class adapter (`ClaudeAgentProvider` / `ClaudeAgentSession`)

`ClaudeAgentProvider` extends `BaseProvider` (`name = "claude-code"`) and creates
`ClaudeAgentSession` instances directly on `BaseSession` without an ACP translation layer.

- Exposes segregated native ports on `session.ports`:
    - `steering` — injects mid-turn `SDKUserMessage` prompts with `priority: "next"`.
    - `rewind` — native tracked-file checkpoints (`enableFileCheckpointing: true`,
      `query.rewindFiles(userMessageId, { dryRun })`, `fileCoverage: "harness_tracked_tools"`) and
      non-destructive conversation rewind (`resume` + `resumeSessionAt` + `resumeDropsTurn` with
      deterministic refusal recovery).
    - `fork` — native `forkSession(sessionId, { upToMessageId, dir, title })` returning
      `inheritsFileHistory: false`.
    - `compaction` — summary handoff compaction (`mode: "handoff"`) that resets the Claude Code
      session onto the compacted context.
    - `commands` — live slash command catalog from `supportedCommands()` and `commands_changed`
      pushes, with `refresh()`, `subscribe()`, and `invoke()`.
    - `checkpoints` — persistent per-turn `ForeignSessionLedger` recording `nativeUserMessageId` and
      `nativeTurnEndId`, plus `bindExternalSession()`.
- Exposes `provider.externalSessions` (`listSessions`, `getSessionInfo`, `getSessionMessages`)
  converting Claude transcripts into canonical Happy `SessionMessage[]`.
- Reuses shared harness infrastructure: `McpToolBridge` for Happy tools, `ProcessTreeSupervisor`
  for warm stop (keeping an idle Claude Code process alive when zero descendants remain, failing
  closed otherwise), and `RateLimitRetryPolicy` for transient 429 retries before output.
- Routes `canUseTool` → `callbacks.requestPermission`, `onElicitation` →
  `callbacks.requestUserInput`, `TodoWrite`/`TaskCreate`/`TaskUpdate` → `callbacks.reportPlan`,
  and `rate_limit_event` → `onAccountUsage`.

## Legacy ACP bridge (`claudeAgentConnect.ts`)

`claudeAgentConnect.ts` remains intact for callers still going through `AcpProvider` /
`AcpAgentConnection`.

## Files

- `ClaudeAgentProvider.ts` — first-class provider and `ExternalSessionsPort`.
- `ClaudeAgentSession.ts` — first-class stateful session and native capability ports.
- `impl/claudeAgentHelpers.ts` — prompt builders, event streaming, TypeBox schemas, elicitation,
  plan, and external transcript converters.
- `impl/AsyncInputQueue.ts` — streaming `SDKUserMessage` queue fed to `query()`.
- `claudeAgentConnect.ts` — legacy ACP connection bridge (kept intact).
- `impl/claudeAgentUpdates.ts` — legacy SDK messages → ACP `session/update` translator.
