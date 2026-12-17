# Harnesses Module

`HarnessesModule` owns per-turn harness checkpoints, native-first workspace file and conversation
rewind, 1-step redo, conversation forking, external harness session discovery/import, closed
capability reporting, and native harness slash commands.

## Architecture

`HarnessesModule` depends exclusively on peer modules (`ConfigModule`, `EventsModule`,
`HistoryModule`, `WorkspacesModule`, `CompactionsModule`, `SkillsModule`) — no `*Host` interfaces
and no vendor/harness name branching.

- **`WorkspaceCheckpointStore`** (`impl/WorkspaceCheckpointStore.ts`) maintains an isolated bare Git
  repository per workspace under `<agentHome>/snapshots/<workspaceId>-<digest>.git` using per-call
  temporary `GIT_INDEX_FILE` indexes and `spawnHidden`. It never touches the project's own `.git/`
  directory, index, `HEAD`, or reflog, and selectively restores only changed paths so untouched
  file mtimes stay intact.
- **`TurnCheckpointDatabase`** (`persistence/TurnCheckpointDatabase.ts`) stores per-turn
  checkpoints (including contiguous `HistoryRecord.position` intervals), branch/redo head pointers,
  and durable `initialContext` seed transcripts for forked/imported agents in SQLite
  (`happy_agent_harness_turn_checkpoints`, `happy_agent_harness_branch_state`, and migration
  `002-harness-initial-context`'s `happy_agent_harness_initial_context`), composable with any caller
  transaction via `ctx.inTx`.

## Turn Lifecycle

- **`beforeTurn`**: Captures a pre-turn workspace snapshot when the agent has a configured local
  `compute.cwd`. Snapshot capture errors are logged and never fail or block the turn.
- **`afterTurnTransact`**: Commits a durable `HarnessTurnCheckpointRecord` linking the pre-turn
  workspace snapshot SHA, latest durable history message IDs, and active native harness checkpoint
  coordinates (`nativeSessionId`, `nativeUserMessageId`, `nativeTurnEndId`, `forkedFromSessionId`).
  When a new turn diverges after a soft rewind, unreachable soft-rewound checkpoints and redo state
  are discarded atomically.
- **`agentErasedTransact` / `agentArchived` / `close()`**: Erases durable rows on agent deletion
  and clears bounded per-agent in-memory caches (`latestPlan`, `latestDiff`, `latestCommands`,
  pending turn snapshots) and subscriptions cleanly.

## Atomic In-Place Rewind & Redo

Targeting checkpoint `k` (`-1 <= k < tip`) keeps turns `0..k` (state after turn `k`) and reverts
turns `k+1..tip`. File rewind and dry-run file previews are anchored on `firstDropped =
activeCheckpoints[k + 1]` (whose pre-turn snapshot and native user-message checkpoint represent the
state right after turn `k`). Targeting the active tip drops nothing and returns a clean no-op
(`canRewind: false`).

`rewind(ctx, agentId, request)` combines native-first workspace/harness rewind with atomic in-place
conversation replacement via `Agent.replaceContext()` so conversation rewind and `/redo` work
universally across every harness without vendor branching:

1. **Native file rewind (`harness_tracked_tools`)** is used when the live session advertises
   `ports.rewind.supports.files === true`, `firstDropped` has non-forked native coordinates, and
   every active checkpoint from `firstDropped` through the current tip ran continuously on that
   same non-forked harness session. A pre-rewind workspace snapshot is captured first (best effort)
   so `/redo` still restores files afterward.
2. **Workspace snapshot fallback (`workspace_snapshot`)** automatically runs whenever native file
   rewind is ineligible (harness lacks file rewind, cross-harness turn occurred, post-fork lineage)
   or when native file rewind returns `canRewind: false`.
3. **Atomic in-place conversation rewind (`Agent.replaceContext()`)** reconstructs and sanitizes
   the active lineage's `SessionMessage[]` by prepending any durable `initialContext` seed
   (preserved for forked/imported agents, including at `targetTurnIndex: -1`) to contiguous
   `HistoryRecord.position` intervals from non-destructive `HistoryModule` (preserving multi-run
   steered turns while excluding abandoned diverged turns), attempts native conversation rewind on
   `ports.rewind` when eligible (re-checking busy immediately before mutating native state), and
   commits `TurnCheckpointDatabase` (`setRewoundRange` + scope-paired 1-step `upsertBranchState`)
   and `agents.replaceContext(txCtx, agentId, rewoundMessages, { resetSession })` inside a single
   SQLite transaction:
    - When a foreign harness natively rewound in place (`nativeConversationRewound === true`),
      `resetSession: false` preserves the warm rewound provider session (`requiresReplay: false`).
    - Otherwise (Happy harness, ACP/OpenCode/Antigravity, cold-restarted foreign sessions,
      cross-harness turns, or pre-turn-0 `-1` rewinds declined natively), `resetSession: true`
      destroys any stale provider session and clears all on-disk `ForeignSessionLedger` files for
      the agent after commit so the next turn starts cleanly from the replaced context
      (`requiresReplay: true` whenever a live or cold foreign harness requires replay, `false` on
      Happy's own harness).
    - If `replaceContext()` fails (for example `AgentBusyError` from a racing turn), the entire
      SQLite transaction rolls back atomically so checkpoints and `AgentBase` never drift, a
      best-effort compensating native rewind runs if native state changed, and when files were
      already rewound in `scope: "both"`, `preRewindSnapshotTreeSha` is persisted in a recovery
      write so `/redo` can still restore the workspace files.
4. **`dryRun: true`** previews file diffs and `requiresReplay` (accounting for both live and
   cold-restarted foreign checkpoints) with zero filesystem or database mutations.
5. **Busy agents** (with an active run in `EventsModule` or busy state in `AgentBase`) are refused
   cleanly without corrupting checkpoint lineage.
6. **`redo(ctx, agentId)`** restores the pre-rewind workspace snapshot (strictly paired with the
   latest rewind's scope), reconstructs and sanitizes the full lineage (including `initialContext`
   seed) up to `redoTarget` from non-destructive `HistoryModule`, attempts native conversation
   restore when eligible, and atomically calls
   `agents.replaceContext(txCtx, agentId, restoredMessages, { resetSession: !nativeConversationRestored })`
   inside the same transaction that un-marks rewound checkpoints and clears redo pointers — restoring
   both files and conversation across every harness (keeping warm native sessions on non-destructive
   harnesses with `resetSession: false`, and resetting + clearing stale foreign ledgers on
   destructive, cold, or stateless harnesses with `resetSession: true`). If `replaceContext()` fails
   after restoring files, `#redoLocked` rolls disk back to its pre-redo snapshot (and attempts
   compensating native rewind if needed) so `/redo` remains cleanly retryable.

## Fork & External Sessions

- **`fork(ctx, agentId, request?)`** snapshots canonical `HistoryModule` messages up to the
  optional cutoff checkpoint, attempts native `ForkPort.fork()` when available (falling back to
  replay-only fork if native fork rejects the cutoff), creates the child agent with
  `initialContext`, and primes its `ForeignSessionLedger` with `forkedFromSessionId`.
- **`listExternalSessions` / `importExternalSession`** resolve a diagnostic-sanitized foreign
  provider via `ConfigModule.createForeignProviderForRoute`, enforce canonical `realpath` `cwd`
  containment against optional `allowedRoots`, hydrate the new agent's `initialContext`, and prime
  its `ForeignSessionLedger` for native resume on the next turn.

## Slash Commands

`HarnessesModule` implements `SlashCommandContributor`, normalizing harness-advertised commands
into `kind: "harness"` definitions while filtering out invalid descriptors and names already owned
by `CompactionsModule` (`compact`) or `SkillsModule`. Commands always queue `/name [args]` through
`agents.send`, preserving the requested mode, permission mode, streaming output, checkpoints, and
`202 Accepted` async semantics across every harness.
