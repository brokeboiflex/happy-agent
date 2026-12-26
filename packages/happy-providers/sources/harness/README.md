# Shared Foreign-Harness Infrastructure (`sources/harness/`)

Shared, transport-neutral building blocks used by first-party foreign harness adapters (Claude Code,
Codex App Server, and ACP adapters such as OpenCode and Antigravity).

Instead of routing first-party harnesses through a synthetic ACP layer, each harness implements
`BaseProvider` / `BaseSession` directly, exposes its real capabilities through the segregated ports
in [`sources/core/HarnessPorts.ts`](../core/HarnessPorts.ts), and composes the infrastructure here:

## Components

- **`ForeignSessionLedger.ts`** — Per-turn checkpoint ledger persisted atomically in format v2 under
  `<stateDirectory>/sessions/<encodeURIComponent(id)>.json`. Upgrades legacy v1
  (`acpSessionStore`) single-record files in memory on read, supports index-based rewind, bounded
  checkpoint retention (`MAX_LEDGER_CHECKPOINTS = 200`), tombstone-safe clearing, and byte-identical
  transcript prefix fingerprinting (`transcriptFingerprint`).
- **`ProcessTreeSupervisor.ts`** — Real process-tree inspection (`inspectProcessTree`) and
  warm-stop supervision (`stopTurnGracefully`) that sends native cancellation first, verifies
  finite grace settlement, live root process, zero descendant PIDs (including same-PGID children),
  and zero surviving non-root/orphaned process groups before keeping the process warm, failing
  closed on Windows or uninspectable process tables and hard-terminating every captured group.
- **`McpToolBridge.ts`** — Clean harness-level facade over Happy's authenticated per-session
  loopback HTTP MCP server (`AcpToolBridgeServer`) and `<happy-tools>` system-prompt guide
  (`acpToolGuide`).
- **`RateLimitRetryPolicy.ts`** — Bounded pre-output retry schedule (`RATE_LIMIT_RETRY_MS`),
  the one reading of a harness's words about limits (`harnessLimitOf`: spent or throttled, which
  every error translator below uses; a code only one vendor has is passed in
  by that vendor's translator), diagnostic error
  extraction (`extractHarnessErrorText`), and leak-free signal-aware backoff waits
  (`waitForRetryOrSignal`).
- **`harnessProviderError.ts`** — Builds the shared `SessionProviderError` a harness reports. Each
  harness translates its own errors in one function under its `errors/` directory
  (`claudeAgentProviderError`, `codexAppServerProviderError`, `acpProviderError`); that one result
  decides both whether the session retries and what the `done` event says.
