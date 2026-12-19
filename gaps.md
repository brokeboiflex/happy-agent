# Enterprise lockdown: known gaps

Status as of 2026-12-20. Covers the `[settings] enterprise_lockdown` work in
`packages/happy-agent-modules` (uncommitted). Each entry says whether it was verified, and how.

## Done (for reference)

| Change                                                                                               | Where                                                             | Verified                                                                      |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `enterprise_lockdown` flag, global `happy.toml` only; repo and `runtime.toml` cannot lift it         | `config/ConfigModule.ts`                                          | `tests/config/enterpriseLockdown.test.ts`                                     |
| Foreign harnesses removed; Tailcat and ComfyUI forced off; turning Tailcat on refused                | `config/ConfigModule.ts`                                          | same test                                                                     |
| Agent shells get an allowlisted environment (no daemon keys)                                         | `compute/ComputeModule.ts`, `compute/impl/lockdownEnvironment.ts` | `tests/compute/enterpriseLockdownEnvironment.test.ts`                         |
| Full access runs no tools; Auto elevation refused before review                                      | `permissions/PermissionsModule.ts`                                | `tests/permissions/enterpriseLockdown.test.ts`                                |
| Config folder and `~/Happy/AGENTS_SECURITY.md` private (no read, no write)                           | `compute/ComputeModule.ts` `hostPolicy`                           | `tests/compute/enterpriseLockdownConfigFolder.test.ts`; fails without the fix |
| MCP stdio servers with `env` no longer inherit the daemon environment (upstream `mcp/impl/mcpServerEnvironment.ts`; servers imported from Claude Code still get the full environment by design) | `mcp/McpClientConnection.ts` | `tests/mcp/McpModule.test.ts` |

## Open gaps

### 1. Agent tools that ignore lockdown (medium)

Reported by a Sonnet audit; **not yet verified**.

- `add_skill_folder` / `remove_skill_folder` (admin bot): reviewed in Auto, no elevation, so not
  refused. Can register any existing folder as a skill source for every agent. Prompt-injection
  persistence, not code execution. `SkillFoldersModule.ts:58-69`.
- `update_bot_settings` (admin bot): reviewed only when it widens (Docker → host compute,
  `crossWorkspace`, secrets). No lockdown refusal.
- `fetch_from_node` / `send_to_node` (mesh): reviewed, not elevated. Writes under `~` except a
  denied list that excludes `.zshrc` and `Library/LaunchAgents` (`transferPolicy.ts:36-86`).
  Needs a paired node.

### 2. Linux: private config folder may not be write-protected if missing

**Unverified.** On Linux, denied write paths are filtered by `existsSync`
(`happy-agent-compute/sources/host/createHostShell.ts:205`), so a config folder that does not exist
yet gets no write denial and an agent could create it. Startup's `ensureUserConfigurationFiles`
should create it, but that was not confirmed. All lockdown shell tests ran on macOS only.

### 3. Symlinked config folder breaks every sandboxed command

**Reported, not reproduced.** If `~/Happy/Config` is a symlink (e.g. dotfile-managed),
`rejectSymlinkedPaths` (`createHostShell.ts:755`) makes every restricted shell command fail under
lockdown. Needs a clear error message or a canonical-path fix.

### 4. Agent cannot edit the person's global `AGENTS.md` under lockdown

Deliberate trade-off of making the config folder private. Document for users, or allow writes to that
one file if needed.

### 5. Bridges stay on under lockdown

Turning them off needs a new unavailability reason code; `packages/happy-agent/API.md` says port
bridges are unavailable only with `container_compute`. API changes need explicit owner approval.
Bridges are opened by the person's own client, not by the agent.

### 6. Workspace `mcp.toml` starts servers without a trust gate

**Verified, decided: no gate for now** (owner decision 2026-12-20). A cloned repo's `mcp.toml`
starts its command when a session opens, before any review, even in Read only
(`mcp/LEARNINGS.md:26` documents it as intentional). Since the MCP `env` fix, such a server no
longer receives daemon keys, but it still runs arbitrary code as the daemon user.
`mcp/createProjectMcpSecurityNotice.ts` describes a one-time trust gate that was never wired.

### 7. Hooks receive the full daemon environment

**Verified, decided: skip.** Hooks come only from the person's `hooks.json`, global `happy.toml`,
or a project they trusted, and run outside the sandbox by design. An allowlist would silently break
proxy/CA/token hooks. If wanted: an opt-in `pass_environment` list under lockdown.

### 8. Embedder-supplied compute is not scrubbed

`ComputeModule.withProvider` (used when `startHappyAgentRuntime` gets `options.compute`) builds its
own environment; `HostComputeConfig` has no `environment` field. Only an embedder concern.

### 9. Servers imported from Claude Code get the full daemon environment

Upstream `mcp/impl/mcpServerEnvironment.ts` gives a server imported from Claude Code the daemon's
whole environment (matching Claude Code). Under lockdown that passes provider keys to it.

### 10. Not checked at all

- Native supervisor enforcement on Linux (seccomp/bind mounts) for the new private paths.
- Runner and workload-user computes: `privateDirectories` is not sent to runners
  (`runnerProtocol.ts:173-178`); assumed safe because they have their own home with no daemon
  config. OS permissions not verified.
- Vendor tool sets `grok`, `kimi`, `glm`, `antigravity` for unelevated outside-workspace writes.
- Other triggers of `McpModule.reload`.
- Full test suite (`pnpm test`) and gym tests have not been run; only the related suites.

## Remaining Track 1 work

2. `DirectAnthropicProvider` (+ Gemini API-key route).
3. MCP proxy from tandem `mcp.ts` / `failures.ts`.
4. `ApprovalGateModule` on `UserInputModule`.
