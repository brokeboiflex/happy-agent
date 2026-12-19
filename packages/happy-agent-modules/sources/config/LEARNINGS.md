# Config module learnings

## An account's own sign-in is runtime configuration

Provider sign-in points one Codex, Claude, or Grok account at a folder the daemon owns. The config
module owns those folders (`provider-accounts/<account>/<attempt>` under the agent home, the
account's ID hashed when it is not a safe folder name) and the switch: it rewrites the account's
runtime table, removing runtime keys and tokens that would outrank the sign-in and setting
`credential_isolation`, and recomputes only that account's credential fields from the machine file
and the new runtime layer, so a key the person wrote in `happy.toml` still wins. Where the
credential comes from (`internal`, `system`, or `configured`) is derived from those same fields
and their provenance: a token is `internal` only when runtime.toml supplies it, and a file or
folder only when it lies inside the account's own folder.

## Pasted Claude tokens are live runtime credentials

Onboarding offered a setup token but the daemon had no way to save it. The shared
`saveProviderSetupToken` method, which saves for any Claude account (`saveClaudeSetupToken` is the
`claude` account), removes all whitespace, including Unicode NEL and BOM, validates the token, and
atomically merges it into `runtime.toml`. It replaces the frozen configuration
snapshot only after the write succeeds. Existing provider registry factories read that snapshot
when opening a new provider, so saving takes effect without a restart or replacing cancellation
boundaries. Provider enablement overrides and unrelated runtime settings remain unchanged.

## Public endpoint selection is daemon configuration

Public reachability was initially put under mobile connector settings. The endpoint belongs to the
whole daemon, so machine `[api]` now owns its origin and loopback port; repository configuration
cannot select either. Runtime changes persist under `[api]`; the API notifies the daemon's transport
lifetime after any answer sent through the changing transport can flush. The published
`mobileConnector.publicUrl` field remains a projection of this same value,
not a second setting. Conflicting canonical and compatibility patches are rejected before mutation.

## Terra uses its published Codex subscription profile

GPT-6.1 Terra initially copied historical Terra limits without published evidence. OpenAI's Codex
catalog now supplies its actual subscription profile: a 500k default window, low default effort,
and priority Fast at 1.5x speed. The native catalog and CLI fallback use those values; the normal
90% Codex compaction threshold is 450k. Codex's optional 872k maximum and the OpenAI API's larger
window do not replace the subscription default. Keep provenance beside curated model data and
check the upstream entry before adding or changing a model rather than inferring from its name.

## GPT-6.2 follows Codex's published picks

GPT-6.2 Astra and Sol arrived before Codex's `models.json` listed them, so their profile comes
from OpenAI's Codex models page: 272k default windows for Astra and 500k for Sol in Codex, compacting
at 244.8k and 450k. The 1M maximum is opt-in there too. Codex starts new chats on GPT-6.2 Sol, so it
is the default. Codex still lists GPT-6.1 Sol and GPT-6 Astra, so neither becomes opt-in. Default
efforts follow the GPT-6.1 Sol and GPT-6 Astra rows until Codex publishes a 6.2 entry. The voice
default stays GPT-6.1 Sol because API.md names it. An unpinned default has no provider, so with
Bedrock and Codex both enabled it takes the first provider serving the model, which is Bedrock.

## Selectable catalogs follow generations

Model size used to outrank generation in Claude's catalog, and GPT-5.6 remained selectable after
GPT-6 and GPT-6.1 arrived. Curated catalogs now put each vendor's newer generations first and
exclude GPT-5.6. Reported Codex CLI models follow the same rule before a person's explicit
`include_models` order is applied. Provider support and context metadata for historical GPT-5.6
conversations remain available; retirement changes current choices and defaults.

## Superseded models are opt-in, not removed

The user asked to drop GPT-6 Sol from the models Happy offers once GPT-6.1 Sol replaced it, unless
a person overrides that in their settings. Deleting the catalog row, as GPT-5.6 was retired, or
excluding it would disable the route, and conversations already on it would stop working. The
Codex row is now opt-in: it stays enabled and routable but is `hidden`, like a hidden provider, so
pickers, the default stand-in, and new-subagent choices skip it. Naming it in the account's
`include_models` offers it again; an explicit `[defaults]` model or `include_subagent_models` entry
is honored as the person's own choice. Bedrock keeps offering GPT-6 Sol because it does not serve
GPT-6.1 Sol, so opt-in applies only where the successor exists.

## Credential selectors must leave provider diagnostics before shared consumers see them

Credential-source paths, configuration keys, environment variable names, and host labels used to
survive in provider error prose even when structured diagnostics were withheld. Configuration now
captures the exact inputs consulted during concrete credential construction and protects every
production session, including smart-route candidates, naming, and other background inference.
Discovery, session construction, run, and compaction failures use that snapshot; they never infer
sources from prose or look up current configuration after a failure. This happens before history,
settlement, collaboration reports, workflow errors, or exported-bot durable reply work copies the
text, so outbound consumers do not need parallel sanitizers.

Only diagnostic text is changed. Longest-first exact matches require identifier boundaries;
ordinary assistant text, tool arguments, results, machine classifications, and retry semantics
remain untouched. Unrelated exceptions retain their identity. Changed exceptions preserve their
prototype, classification fields, own properties, and bounded causes without mutating the original.
The concrete provider also retains its identity for native account, quota, and live checks.

The snapshot also includes exact configured credential values and the default native login
directory derived from the selected home. Removing only configuration keys or a full auth-file
path left echoed values and directory-only errors exposed. These values remain private sanitizer
inputs, never structured source descriptors.

Native providers currently construct fresh sessions. A caching adapter must still be safe:
equal string sets and source descriptors preserve one decoration and its attribution; differing
snapshots combine sanitization and permanently invalidate that shared session's attribution.
The bounded union never drops old strings: overflow replaces the entire diagnostic with safe
generic text. Per-session state is weakly held and contains no provider or execution context.

## A missing or rejected sign-in is a typed failure with one short sentence

A provider with no credential used to throw `Claude authentication is unavailable for provider
"claude".`; the owner was told to retry and then ask "the person who manages this installation",
retrying always failed, and parent agents saw only that first sentence. Construction now throws
`ProviderCredentialsUnavailableError`, whose text is the one line every reader gets: "Claude Code
isn't signed in. Run claude auth login, then retry." for the vendor's own default login (likewise
`codex login`, `grok login`), and "{label} has no credentials. Check its settings, then retry." for
a configured, isolated, custom-directory, or Bedrock source. API.md allows naming the vendor's own
sign-in command in shared text; credential paths, keys, variables and hosts stay out.

History turns it into the typed `signin_missing` failure (`provider`, `product`, `command`). A 401
after a loaded token takes the same path: the observed attempt carries the selection-time
`signIn`, so the failure names the command only for a default native login. Agent Base reports an
opening failure only as text, so Configuration remembers the exact text it raised per provider —
cleared on the next successful construction, forgotten after fifteen minutes, matched only for the
selected provider or the accounts its smart alias routes to, because two default logins of one
vendor raise the same sentence. Scans and smart routing recognize the error by type.

The legacy owner-only `error.recovery` stays for older clients, reduced to one step. A default
native login says to sign in first rather than "retry first", as API.md now requires. Not signed
in and an unreadable macOS keychain still look identical here, because Claude Code's loader returns
nothing for both.

## Execution provenance belongs to one actual operation

A provider session can outlive many runs, so a session-level last-account value is not evidence
about the current failure. Config observes concrete native and scripted session entry points in
place, capturing an operation handle before inference or compaction begins. Late events use only
that handle. Naming, verification, and permission-review sessions cannot claim a foreground
operation, and compaction has a separate claim kind. Settlement, abort, overlap, expiry and bounds
invalidate the whole observation rather than retaining an earlier source as if it were terminal.

Observations retain at most 512 operations for fifteen minutes from begin, with at most 64 actual
attempts each. Snapshots are copied, bounded and frozen; no credential, provider, session, or
context enters the store. Source descriptors come from successful credential selection, not error
prose or a later configuration read. Default native Claude alone receives the copyable login
command; default native Codex and Grok name `codex login` and `grok login` in their steps only.
Configured tokens, environment overrides and custom directories get their own guidance.
Unknown native account identity stays null, and scripted providers do not manufacture native
family or account provenance.

The current attempt is captured at native `run` entry, separately from finalized observations.
This lets streaming consumers attribute the first block before completion without changing
`read()`'s terminal-only contract. A concrete terminal is finalized before a router can start its
next account. Provider-owned transport retries remain inside the same native call and observation;
their internal HTTP requests do not invent additional source snapshots.

Observation decorates a provider instance once per process. Reusing an injected provider across
runtimes leaves it bound to the first observation store; the new runtime reads its own store and
fails closed to unknown provenance. Native factories create fresh providers. Gym restarts must do
the same while preserving script progress, rather than carrying decorated provider instances into
another runtime or rebinding production observation state.

## Gateway setups are read where the native CLI keeps them

People who reach Claude or OpenAI through a gateway or proxy configure the CLI and never sign in.
Rig ignored those setups. Claude's exported `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` were
never read, because the loaders were called without an environment. `~/.claude/settings.json` was
never read either, since Claude Code runs with no setting sources. Codex ignored `config.toml` and
`OPENAI_BASE_URL`. So onboarding reported no credentials, or verified against the vendor's own
endpoint.

For an ambient Claude provider (no `credential_isolation`), Rig now applies the `env` block of
`settings.json` in the selected Claude config directory over the inherited environment. This is
the same order Claude Code uses (`Object.assign(process.env, settings.env)`). That environment
selects the credential and is handed to Claude Code, so `ANTHROPIC_BASE_URL` and headers reach
the gateway. A key or token from Claude Code's settings outranks the sign-in. A key or token
exported in the shell outranks the sign-in only when the environment also names a non-default
`ANTHROPIC_BASE_URL`. Otherwise it is used only when there is no sign-in, because people export
those variables for unrelated tooling and the key bills separately from the subscription.

An ambient Codex provider that names no `api_key`, `auth_file`, or `base_url` reuses the endpoint
Codex is configured for. That is the active profile's or the top-level `model_provider` table
(`base_url`, then `env_key`, `experimental_bearer_token`, or OpenAI auth when
`requires_openai_auth` is set), or the built-in provider's `openai_base_url`, then
`OPENAI_BASE_URL`. Only an API key is sent to such an endpoint. A ChatGPT sign-in keeps its own
backend, and a custom provider without its own key is missing rather than borrowing the sign-in.
Tables Rig cannot speak are ignored: no `base_url`, a `wire_api` other than `responses`, or a
reserved built-in name. A detected endpoint uses SSE unless the provider declares
`supports_websockets`. Codex falls back from WebSocket itself, but a verification probe makes one
attempt.

Model names are unchanged: a custom endpoint is often a pass-through proxy serving the normal
models. Claude Code's `ANTHROPIC_DEFAULT_*_MODEL` overrides only remap the family aliases. Rig
sends full model IDs, so the CLI itself would not remap them either.

The usage poll reads the same settings `env` as inference. It used to look only for a stored login,
so a `config_dir` account whose settings name a gateway reported no usage. It now measures the
gateway's token at that base URL through the inference-header probe, and probes with
`ANTHROPIC_DEFAULT_HAIKU_MODEL` when set, since a gateway that routes by model name cannot route
Anthropic's fixed probe model.

## Native Codex account history uses the execution credential and a private local identity

Native accounts previously always appeared unknown, so signing into another account behind the same
provider profile produced no account-change history. Config now copies the known principal from the
actual `CodexSessionCredential` at operation entry, before awaiting storage. That same credential
supplies Codex's HTTP and WebSocket account header; its recovery refuses a different known account.
The public snapshot contains only a random installation-local ID. A private, transactional table
maps exact Codex principals to those IDs across profiles, agents, token refresh and restarts. It
retains at most 4,096 identities without eviction: existing IDs remain stable when full, and unseen
accounts become unknown. Unknown, invalid, storage-free, API-key and Claude identities remain
unknown; neither aliases nor a later login-file read establish identity.
If local identity storage fails before compaction dispatch, the observer releases that operation's
claim immediately. Direct factory callers have no daemon settlement hook to clear a stale claim.

Native token refresh also replaces the concrete session's credential. Selection-time redaction
alone missed an upstream error echoing that new token. The existing bounded diagnostic sanitizer
now includes the actual session's current principal and access token when projecting diagnostic
errors, retries and exceptions, including compaction. These private inputs never update the frozen
execution account and never filter ordinary model output or tool payloads.

## Claude Code runs in a private empty folder

Claude providers never named a working directory, so Claude Code ran wherever the daemon was
started: `/` for Happy.app launched from Finder. It read across the disk on startup and made
macOS ask whether Happy could access other apps' data, and the model was told it worked in `/`.
Configuration now owns `claudeWorkingDirectory`, `agent/claude-cwd` under the Happy home, and
hands it to every Claude provider. Rig runs every tool itself, so the folder stays empty and is
not a Git repository. The folder is created private when missing; providers are rebuilt for each
session and securing a folder on Windows starts PowerShell, so an existing folder is reused as is.

## Kimi K3 and GLM 5.3 are Bedrock Runtime routes

AWS documents Kimi K3 and GLM 5.3 on the Runtime Chat Completions API. Their curated entries
use the canonical IDs `moonshotai/kimi-k3` and `zai/glm-5.3`; the provider resolves the US or
global inference profile while preserving explicit region and endpoint overrides. A forced
Mantle override hides that route and fails visibly if requested directly. Both offer only
low, high, and max effort. Kimi defaults to its coding harness's high effort; GLM defaults
to the API's max effort. Their 1M windows compact at 850k: Kimi's published strategy triggers
at 85%, and the same threshold leaves GLM room for its documented 128k output and a summary.
They remain absent from native Codex, Claude, and Grok catalogs.

## OpenAI-compatible endpoints are configuration

Every OpenAI-speaking vendor used to need a new provider type. `type = "openai_compatible"` now
covers them with one table: `base_url`, a key through `api_key_env` (or `api_key`), and the exact
`models` list. The model list is never discovered. After startup the daemon reads the vendor's
`/models` in the background, only to fill in each listed model's name, context window, image
input, and efforts. It caches the result under `agent/openai-compatible/<id>/models.json`, and
`model_overrides` wins field by field. Until that answer arrives, the defaults are a 128k window,
text-only input, and no effort sent. `request` passes vendor extras such as OpenRouter's
`reasoning = { enabled = true }` through verbatim. Protocol-owned fields are refused.

A gateway model ID is not a native model: `openai/...` on OpenRouter is not Codex, and Chat
Completions cannot carry Codex's grammar tools. The `openai_compatible` provider kind therefore
outranks the model ID. These models get Claude Code's lean prompt, its function tools with a
text-only reader, and its compaction contract, which is GLM's surface. A model switch on them
always starts a fresh context.

Only chat models belong here. The user ruled out decision models, such as GPT-6 Luna Decisions,
which answer typed questions but cannot hold a conversation. They are not configured and there
is no tool for them. Prices from `/models` are not used either, because API.md keeps run cost
provider-reported and never derived from a local table.

## Inference speed preserves the provider tier

Configuration supplies each account/model's complete ordered speed menu with explicit IDs and
English labels after applying eligibility. Regular carries `null`, Fast carries `priority`, and
Ultrafast carries `ultrafast`; a newly curated tier needs its own configured label. The API forwards
the menu on every provider model reference so shared definitions cannot restore an unavailable
account choice. Clients render and submit the supplied choices unchanged instead of understanding
provider tier names.

Regular, Fast, and Ultrafast are distinct choices: Regular clears the tier, Fast sends
`priority`, and Ultrafast sends `ultrafast`. Configuration accepts the Ultrafast preference;
clients must preserve it rather than converting every non-default tier to Fast. Advertise a
native model's new tier only after the pinned provider release can execute it. Successful
inference alone does not prove Ultrafast. ChatGPT can report the default tier even for
server-routed Fast requests, so report the requested route and backend label separately instead
of treating that label as proof of either Ultrafast execution or fallback.

Ultrafast is an authenticated account/model capability, not a static property of every Codex
model. Configuration keeps the model list curated and asks the native provider only for tier
metadata for those known IDs. Each concrete account has a five-minute eligibility cache, refreshed
off the inference path and invalidated by credential-file changes, account changes, failures,
disablement, or shutdown. Unknown accounts do not advertise Ultrafast. Regular and Fast keep their
existing behavior. Connected clients receive the existing configuration-change event when
eligibility changes; unchanged proactive refreshes do not reset their selection.
Every Ultrafast inference rechecks the local account identity, including restored saved choices,
and rejects unsupported choices visibly rather than silently executing a differently priced tier.

The remote catalog alone left GPT-6.2 Sol at Regular and Fast on $200 Pro accounts after OpenAI
began offering Ultrafast there, and an expired stored login made the catalog answer nothing at
all. The user ruled that this plan is known product policy, not something to wait for the catalog
to confirm. A static plan table in the tier cache now grants Ultrafast for GPT-6.2 Sol when the
stored login's ID token names `chatgpt_plan_type = "pro"`, merged with whatever the catalog lists.
Other models and lower plans, including `prolite`, still depend on the catalog. A login whose plan
cannot be read gets no static grant: unknown eligibility stays unavailable, as before. The plan is
re-read with each refresh, and a rewritten login invalidates the cache like any other change.

A smart alias offers Ultrafast for a model only when every enabled account it may route that model
to is eligible, and validation rechecks each of those accounts' identities. The router chooses the
account after validation, so requiring all of them keeps a pool from sending Ultrafast to an
account that cannot use it. Disabled members are ignored; a pool with none enabled offers nothing.

## Idle credential maintenance excludes Claude

Refreshing only when inference needs a credential leaves idle Codex and Grok accounts unattended.
Configuration now renews enabled session logins after startup and every three hours, including
hidden accounts, without starting inference. Claude is deliberately excluded: its SDK retains
ownership of refresh. Static API keys, disabled accounts, and smart aliases are also skipped.
Refresh failures are advisory and never change account enablement; the shared provider library
owns rotation coordination and network bounds so background work cannot spend the same refresh
token concurrently with another session in this process.

The pass used to rotate every Codex login on each daemon start and every three hours. ChatGPT
refresh tokens are single-use, so that invalidated every other holder of the file, and three
production logins lost on one day were then retried every three hours for weeks behind a warning
that named no reason. The provider library now renews a Codex login only when it is due, keeps
the HTTP status and a vetted OAuth error code on a refused refresh, and stops spending a rejected
refresh token until the auth file changes. The pass logs only that status and code, plus a
sign-in hint for a permanent rejection; vendor free text and credential contents stay out.

"Due" was still too early for a sign-in the daemon shares. The owner's `~/.codex/auth.json` was last
written by the daemon on 2026-11-20, and its refresh token was then spent by an exchange whose
answer never reached the file: from 2026-11-30 the daemon, and on 2026-12-01 the Codex app, were
refused with `refresh_token_reused`. Any exchange can be lost, so the daemon must make as few as
possible on a login others hold. A Codex sign-in the account does not own (`system` or `configured`)
is now renewed in the background only once its access token is within Codex's own five-minute window
or has lapsed, the rule the Codex CLI and app follow themselves. While the app or CLI is in use they
renew it and the daemon reads what they wrote; the daemon steps in only for a login nobody renewed,
and inference still renews on demand after a 401 by rereading first. A pass that leaves such a login
alone reports nothing, so an earlier failure streak stands until the login is actually renewed.
Sign-ins the account owns (`internal`) keep the provider library's earlier renewal, since only this
installation and the programs it starts use them.

## Git authentication belongs to Git

Configuration no longer discovers GitHub CLI logins or interprets GitHub token environment
variables. Clones and foreground Git use the authentication configured on the machine running
Git. Generic user-managed secrets remain available through explicit command selection.

## Node display identity is not P2P identity

Reusing `p2p.name` for the daemon's display name conflates separate identities. The Happy Agent
installation's name and avatar belong to `config.node`, independently of P2P configuration,
connection-roster labels, conversation agents, and the human profile. Bootstrap already includes
config, so a separate node snapshot, version, and event are unnecessary. Use `PATCH /v0/config`
for the name and `config.updated` for name or avatar changes; keep only image bytes on a separate
endpoint. Avatar presence is represented only by `avatar: { thumbhash } | null`; a separate boolean
duplicates that fact and permits contradictory states. This is unrelated to online/away availability.

## Configuration paths follow the platform's casing

The runtime rewrite hardcoded `Happy/Config` everywhere, silently ignoring the documented
`happy/config` directory on case-sensitive Linux filesystems. Configuration now uses `Happy/Config`
on macOS and `happy/config` elsewhere, beside the private `.happy` root. Loading and startup file
creation share these paths for settings, MCP, global instructions, and security. Tests must seed
the target platform's directory; private `.happy/agent` state remains unchanged. Existing uppercase
Linux configuration is not automatically moved or used as a fallback.

The daemon derives its public folder beside `HAPPY_HOME_DIR`; no environment variable overrides
the configuration directory. Deployment recipes and daemon tests must write the actual derived
config path.

## Standalone profile bootstrap is machine configuration

Remote onboarding should reuse the local person's name and email through `[profile]` records in
global `happy.toml`, not an HTTP profile mutation or a skip-onboarding flag. Both fields must be
valid when configured. Project configuration cannot choose an installation's identity, and team
mode rejects a shared standalone profile. The profile module consumes these records on startup
to fill missing fields without overwriting later edits.

## Claude 1M models compact at 400k, not at Claude Code's default

Claude Code's own default compacts at the model window minus a 20k response reservation and a 13k
summary buffer, so 967k on a 1M model. Matching that was considered and rejected: the Claude Code
team recommends 400k as the compromise between task depth and context pollution, replayed sessions
show 300k to 400k halving re-read tokens at the same wall-clock time, and Opus measurably degrades
on task-related context beyond that range. Going much lower is also wrong, because each compaction
loses roughly half of the user's stated constraints. The 1M Claude entries therefore compact at
400k. Rig measures context the way Claude Code does (input plus cache read plus cache write, plus
the response), so the numbers are comparable.

The threshold was never the source of user confusion. The terminal reported context remaining
against the full window, while Claude Code counts down to the compaction trigger, so any threshold
below the window made the display and the compaction disagree. The catalog therefore publishes
`autoCompactWindow` beside `contextWindow` on every route, including scripted ones, and the API
model definition carries it so clients count down to the point where compaction actually fires.

## Always-on thinking models do not offer the off effort

The Claude provider turns effort `off` into a disabled-thinking request. Fable 5.2, Opus 5.5, and
Sonnet 5.5 reject that with a 400, so their catalog entries use the ladder without `off`; offering
it would turn a picker choice into a failed turn. The person asked for Fable 5.2 at the top of the
Claude picker, above Opus 5.5, which also makes it the Claude fallback when nothing names a model.
Fable 5.2 first shipped Claude-only because Anthropic's docs list no Bedrock ID, but AWS's own
model card had launched it the same day; the Bedrock picker missed it until a follow-up release.
Check AWS's model card, not only Anthropic's docs. Bedrock serves Fable 5.2 on Runtime only and,
like Fable 5.1, only to accounts that opted in to `aws_review` data retention. It leads the Claude
rows on Bedrock but is not the Bedrock fallback, which is a GPT-6 row. Its Bedrock mapping shipped without a live Bedrock request. Their Claude Code
SDK wire IDs carry the `[1m]` suffix
for the same reason Fable 5.1 does: an SDK that accepts a model without knowing its window lets
its continuation guard assume 200k. Bedrock serves Opus 5.5 on both endpoints through the same
us, eu, jp, au, and global profiles as Opus 5.

## Reseller catalogs are explicit subsets

Adding a model to its native provider must not automatically advertise it through a reseller.
Keep the Bedrock catalog limited to models AWS currently documents, and add a reseller route only
after its model ID and wire behavior are known. A native Codex model can otherwise appear usable
through Bedrock even though AWS does not serve it. The Bedrock catalog used to copy every non-Grok
native entry, so the rule held only by convention; it is now an explicit list of resold model IDs.
GPT-6.1 Sol showed why: Codex lists it, but AWS documents no GPT-6.1 model and Codex's own Bedrock
catalog omits it, so it stays off Bedrock until AWS documents its Bedrock model ID. Bedrock
still serves GPT through GPT-6 Astra, Sol, and Luna, the GPT-5.6 family, and GPT-5.4.

GPT-6.2 Astra and Sol are the deliberate exception. The user ruled that OpenAI releases its models on
Bedrock, so both ship there at launch, before AWS documents them. Their IDs follow GPT-6's
pattern: `openai.gpt-6.2-astra` and `openai.gpt-6.2-sol` on Mantle, and `global.` profiles on
Runtime, which is their default route like GPT-6's. Check them against AWS's model cards once
published.

Sonnet 5 uses `anthropic.claude-sonnet-5` on Mantle, but AWS documents in-region
availability only in N. Virginia, GovCloud West, Stockholm, Ireland, and Melbourne.
Oregon returned model-not-found despite having the correct ID. Both ordinary and smart-route
catalogs now respect the selected transport and per-model region override; the private reviewer
catalog must not re-add a Bedrock Sonnet route configuration omitted. Runtime overrides retain
their existing inference-profile routing; catalog filtering never silently changes regions.

Sonnet 5.5 launched with Mantle only in GovCloud West and Runtime only through the global
profile, so, like Fable 5.1, it defaults to Runtime rather than to a Mantle route that would hide
it in every commercial region. The same documented-region table limits a forced Mantle route.

## Tailcat exposure is an explicit machine setting

`[feature.tailcat] enabled = true` asks the Tailcat module to expose whichever API transport the
daemon attaches. A repository cannot turn it on. Configuration owns the private Tailcat home,
fixed-region identity key, live address, and live port paths under the agent home; the key survives
restarts while the address and port files exist only while the tunnel is open. Admin-bot live
mutations persist the same setting in generated `runtime.toml`, which outranks the global default.
Tailcat is a dedicated account-free transport, not a Tailscale access path. It does not remove
Happy API authentication.

The advertised port is deterministic configuration, defaulting to the IANA-unassigned `24779`.
Only the global or generated runtime layer may override it, and zero is invalid: the module must
never change the endpoint another node has stored. It binds no local port for it, so a collision
with another program cannot happen.

## Claude Code's entrypoint label is an experimental machine setting

Anthropic's five-hour subscription meter charges requests whose Claude Code entrypoint is
`sdk-ts` or `sdk-cli` roughly twice as much as the same tokens under any other label, and the
Agent SDK fills in `sdk-ts` whenever `CLAUDE_CODE_ENTRYPOINT` is unset.
`[feature.claude_entrypoint_label] enabled = true` makes every Claude Code child configuration
builds — Happy's own Claude loop, including probes and text generation through it, and the Claude
Code harness — start with `CLAUDE_CODE_ENTRYPOINT=happy-agent`. It replaces an inherited value unconditionally, because a
daemon started inside the SDK or another Claude session inherits `sdk-ts` or `claude-desktop`.
The label never starts with `sdk-` and is never `cli`, which Claude Code rewrites to `sdk-cli`
when headless. It is off by default, leaves the environment untouched when off, never reaches
terminals the person opens, and a repository cannot turn it on.

## Team mode is machine-scoped and owns a separate network identity boundary

`[feature.team] enabled = true` is a global or runtime deployment choice, never a project choice.
The default remains standalone mode. A team deployment does not create or retain the private local
API bearer token. It listens on its configured TCP `host` and `port` and authenticates WorkOS
access tokens against one required WorkOS organization rather than inheriting the single-user local
credential. The WorkOS client ID is also machine-scoped: it defaults to production Happy Cloud but
remains configurable for staging and other deployments, with issuer and JWKS locations derived
from it. Team mode also requires the WorkOS owner user ID; owner status is derived from that value
when profile onboarding creates the local user.

## Managed remote connections are machine settings

The main daemon's remote roster comes from machine `[connections.<id>]` entries and active admin
bot tools. Project configuration cannot grant a remote API authority or set `[api] token`. Each
runtime connection replaces its whole global entry, so switching authentication cannot accidentally
retain an old token. A disabled runtime entry suppresses its global entry without changing remote
data. Standalone deployments may pin their socket bearer token; team deployments continue to use
WorkOS and reject a standalone token setting.

Launcher readiness requests must use the configured standalone token immediately. Creating a
random token first and rereading the file only after readiness deadlocked startup: the daemon
installed the fixed token, rejected the launcher's health requests, and was killed as unready.

## Cross-workspace work is available by default

Fresh installations enable `features.cross_workspace` by default so root agents can discover the
project catalog and message another existing agent when its unguessable Agent ID is shared. A user
who wants the narrower boundary can explicitly set `cross_workspace = false`; generated starter
configuration shows the default as `true`.

## Generated runtime configuration owns runtime state

Treating `runtime.toml` as user-authored and placing daemon mutations in a sidecar state file was
wrong. The daemon always generates `runtime.toml`, rewrites known values canonically, and persists
runtime settings there atomically. Comments and unknown fields do not need preservation.

Provider runtime state uses `auto_enable` for automatic scan enablement and `enabled` for an
explicit override. Provider tables merge field-by-field across configuration layers so writing
those runtime fields cannot erase credentials, endpoints, or model filters configured globally.

## A configuration file is named, never quoted, and never waited on

A syntax mistake in `happy.toml`, a project's `happy.toml`, or `runtime.toml` stopped the daemon
with `Could not read Happy Agent configuration '<path>'.` followed by the TOML parser's message,
which quotes the lines around the mistake, such as a provider's `api_key`, into the start error, the
CLI's output, the log, and, through the network policy every restricted command rereads, an agent's
tool result. Every read of these files now throws `ConfigurationFileError`, which keeps that first
sentence and adds only the system error's code, `It is not a regular file.`, the size bound, the
line and column of a syntax mistake, or this module's own sentence about the setting at fault,
which names the setting; it keeps no cause. An `mcp.toml` read the same way still becomes a
`McpConfigurationFileError`, which takes those facts from it.

The reader opened files in blocking mode and allocated more than a megabyte for each, so a FIFO at
a folder's `mcp.toml` held MCP's reload lock, and every reload, folder activation, and
configuration call behind it, forever. Every other reader of a file a person edits did the same:
the global instructions and security documents, which also allocated their whole bound on every
turn and review; Claude Code's `settings.json`, Codex's `config.toml`, and the AWS credentials
files, read while building or probing a provider; the hooks module's files; and a project's
`happy.toml` as the workspaces and skills modules read it. All of them now read through
`utils/readRegularFile`, which opens without blocking, refuses anything but a regular file on the
opened file, and sizes its buffer by the file within the bound. An instructions or security
document, or another tool's file, that is not a regular file is absent, as a folder there already
was.

The stored logins were missed at first. The Ultrafast tier cache read Codex's `auth.json` for the
ChatGPT plan whole, and only then compared its length in characters with a byte bound; the reader
behind `providerLogin` and the background renewal check of a shared Codex login opened Codex's and
Grok's `auth.json` and Claude's `.credentials.json` in blocking mode. A FIFO at any of them waited
forever. Both read through `readRegularFile` now and decode strictly; such a file names no plan
and has no login, as a missing or unreadable one already did. `readRegularFile` reports the opened
file's modification time, which stands in for Grok's and Claude's renewal time.

A runner's files, and a project's files that the workspaces and skills modules read through the
host compute, go through `@slopus/happy-agent-compute`, which opens files in blocking mode and is
consumed from its published version, so this fork cannot fix it there. `utils/readComputeRegularFile`
asks the machine about the path first and refuses anything but a regular file, or one over the
bound, before opening it. A FIFO swapped in between the two calls can still hold the read; closing
that window needs the compute package to open without blocking, which is the owner's call to make
by moving it to the workspace.

Decoding was lossy, so a byte that is not UTF-8 became a three-byte replacement character: a value
silently held something the file does not say, and a file within the 1 MB bound was reported as
over it. Configuration files are now decoded strictly, on this machine and on a runner, and such a
file fails with `It is not valid UTF-8 text.`; the workspaces and skills modules treat it as the
invalid file it is and use their defaults.

## The `mcp.toml` the daemon starts with is one MCP can load

Loading at start took only `mcp_servers` from the user's `mcp.toml`, while every later read refuses
a file with anything else, such as `[settings]`. The daemon therefore started, and MCP's first load,
and every reload or configuration call after it, failed on every start. The load now makes the same
check and refuses to start with that `McpConfigurationFileError`, as it does for a syntax mistake in
the file: settings belong in `happy.toml`, and the documentation says the file holds only
`[mcp_servers]` tables.

## Scripted providers own their complete catalog

A test-supplied inference override replaces both accounts and their model catalogs. Runtime state
may persist a scripted provider's compatibility protocol (for example, `gym` as `codex`), but that
must not add the protocol's curated production models to the scripted provider after a restart.
For every provider ID represented by scripted models, expose exactly those scripted routes. A
test fixture that disables providers globally must explicitly enable every scripted provider it
needs. Test infrastructure must not change the production meaning of the global provider default.

## Gemini has a config key without a provider entry

Requiring `GEMINI_API_KEY` in the daemon environment was the only way to enable the Gemini media
and search tools, which made the key awkward to keep with the rest of the machine's settings. The
user `happy.toml` now accepts `[gemini] api_key`, and `ConfigModule.geminiApiKey` prefers that
configured value over the environment variable. Gemini stays out of `[providers.*]` because it
powers tools rather than chat models, and the section is a machine setting: a project `happy.toml`
cannot set it, since a repository must not choose which account this installation bills against.

## MCP has dedicated global and workspace sources

Combining MCP records into `happy.toml` made MCP look configured while provider and runtime wiring
could disagree about discovery. MCP now comes from dedicated files: user-wide `mcp.toml` in
`~/Happy/Config` on macOS or `~/happy/config` on Linux and Windows, and root `mcp.toml` for a
workspace catalog. Runtime and provider-account MCP settings do not enter the Happy MCP catalog;
the only outside servers are the ones imported from Claude Code and Codex, below. The config
module owns parsing, bounded validation, the global path, and atomic global one-server updates,
while the MCP module owns live clients, workspace demand, sharing, and reconciliation.

## Claude Code and Codex configuration is imported, never copied

People who had set up other supported coding agents had to configure MCP servers, global
instructions, and skills a second time for Happy's own agents. Protocol 39 started with Claude Code
and Codex, and protocol 40 generalized the importer to all five supported agents in precedence
order (`claude_code`, `codex`, `antigravity`, `opencode`, `grok`), adding per-source enablement
toggles and an explicit `instructionsSource` selector (`"auto"`, `"none"`, or a source ID) persisted
under `[imports]` in `runtime.toml` (dropped from project `happy.toml`). Antigravity initializes
`~/.gemini/config/mcp_config.json` as an empty 0-byte file on first run (including `agy models`
probes), so blank files are treated as absent rather than invalid JSON and fall through to
`~/.gemini/settings.json`. OpenCode's `opencode.jsonc` / `opencode.json` supports both direct
`mcp.<name>` entries and nested `mcp.servers.<name>` maps with comments and trailing commas
stripped via a string-aware scanner, and rejects `{env:...}` / `{file:...}` interpolations as
unsupported; Grok CLI's `~/.grok/config.toml` rejects `${...}` and `{{...}}` templates as
unsupported. Disabled sources still probe file existence and `instructionsFile` basename without
importing servers, instructions, or skills, so Settings can display and re-enable them.

Original protocol 39 details retained below:
People who had set up Claude Code or Codex had to configure MCP servers, global instructions, and
skills a second time for Happy's own agents. The owner approved protocol 39: the daemon reads
`~/.claude.json` `mcpServers`, `~/.claude/CLAUDE.md`, `~/.claude/skills`, `~/.codex/config.toml`
`[mcp_servers.*]`, `~/.codex/AGENTS.md`, and `~/.codex/skills` under its own `HOME` when it starts
and on `POST /v0/config/imports/sync`, and keeps the result in memory only. Nothing is written to
Happy's files: `updateMcpServer` rewrites `mcp.toml` from that file alone, so an imported server
never lands there. `CODEX_HOME` and `CLAUDE_CONFIG_DIR` are not consulted, because the specification
names the files under `~`. A test process that names no `HOME` reads nothing, like the CLI probe.

Happy's own configuration wins, then Claude Code, then Codex. MCP precedence is applied whenever the
own catalog is read, and a sync reads `mcp.toml` again before it compares anything: comparing
against the catalog as last read reported a server imported that `mcp.toml` now outranked, and kept
one outranked after it was removed there. Skill-name clashes are decided from the folders as the
sync read them, but a global skill the person disabled, or one that is broken, is passed by wherever
agents find it, and the global skills module says which those are, through the API (see the API
module's learnings). The status first applied that only to Happy's own folders, so a Claude Code
skill that was a link to a disabled `~/.agents/skills` skill was counted imported, and outranked
Codex's skill of the name that agents actually got. The scan now keeps each skill's canonical
`SKILL.md`, and every source's offered names leave such skills out; a name whose only skills are
disabled global ones is reported skipped because of Happy, whose setting decides it. One
instructions file is imported: Claude Code's when it exists and is not empty, even when it is too
large to import, otherwise Codex's. Skill names in the status are folder names, because frontmatter
parsing belongs to the skills module. `skillsImported`, the owner's addition to protocol 39, counts
the names agents are offered from the same scan and precedence that produce `skipped`, disabled
global skills included, so it never depends on the 200-entry cap of that list. Parser messages quote
the file, which can hold tokens, so errors name the file and not the parser's reason.

A server is never imported while leaving out something that changes how it runs or signs in. The
first version read Codex tables with `mcp.toml`'s reader and silently dropped keys it did not know,
so a server whose headers came from `env_http_headers` was reported imported and connected without
its credentials; it also refused `transport = "stdio"`, a key Codex ignores. Codex tables are now
translated key by key from Codex's own `RawMcpServerConfig` (`codex-rs/config/src/ mcp_types.rs`):
keys Codex ignores are ignored, keys about Codex's own approval or presentation are left out because
Happy reviews every MCP call itself, and a headers helper, `auth` other than `oauth`, a
pre-registered `oauth` client, `oauth_resource`, or a remote environment makes the server
`unsupported`. Claude Code entries are held to the same rule: `headersHelper`, `oauth` settings
other than scopes and the callback port, and `${VAR}` references, which Claude Code fills in
(leaving some credential variables out of remote servers) and Happy would send as written, make them
unsupported, and its `streamable-http` alias is accepted. An HTTP address must parse as an http or
https URL, or the server would be imported only to fail at every connection.

What Codex reads from its environment is read where Codex would read it, never at the sync. The sync
used to resolve `env_vars` and `env_http_headers` from the daemon's environment into literal values.
That shipped the daemon's values to runners with the user-wide catalog, kept credentials in memory
as configuration, and, because `process.env` answers inherited object properties, made
`env_http_headers = { X = "toString" }` throw and fail the whole sync, at start and on every
request. Imported servers now carry a typed `imported` marker, `{ source: "claude_code" }` or `{
source: "codex", envVars, envHttpHeaders }` with variable names only, which the MCP module starts
them by (see its learnings). Every lookup of a variable checks it is an own string property, an
entry that fails to translate is `unsupported` rather than failing its file, and Codex's own
credential variables (`NON_INHERITABLE_ENV_VARS`) are dropped from `env` and `env_vars`, as Codex
drops them. An imported server is never written to `mcp.toml`: `updateMcpServer` and
`updateWorkspaceMcpServer` refuse one that carries the marker.

`config.updated` and the MCP reload follow only a change in what agents receive. Comparing each
source's raw servers made editing an outranked server, or reordering a file, reload MCP; servers are
now compared after precedence, with keys sorted. A sync awaits its listeners before it answers and
before the next sync starts: MCP puts its new catalog in place, so a turn started after the sync
never sees a removed server.

The servers in use and what a sync read are kept apart. `GET /v0/config` showed the catalog as read,
so when MCP could not reload (its own `mcp.toml` mid-edit) it listed servers agents did not have,
against the specification's "agents keep the configuration they had"; and a sync compared only the
imported servers, so an edit of `mcp.toml` alone, which the sync rereads, showed up there while MCP
never reloaded it. MCP now reloads its user-wide catalog, by every route (a sync, a reload or
configuration tool, a runner's return), through `applyMcpServers`, which marks what it loaded as in
use only once it is in place. `mcpServers` and the top-level servers of `GET /v0/config` are the
servers in use; the `imports` status is what the last sync read, counted against the own servers in
use. A sync tells the MCP listeners whenever what it read, own servers included, differs from what
is in use, so a listener that failed is told again at every later sync, even of unchanged files,
until MCP has it; the skill listeners keep a mark of what they still owe.

The sync still answers `200` when a listener fails, since the files were read, so the owner extended
protocol 39 with `imports.applyError`: a sentence the configuration module writes itself, because a
listener's message can quote a file, a header, or a token. Happy's own `mcp.toml` is the one cause
it names, and it knows that from a typed error, not from the message: `readMcpServers()` throws
`McpConfigurationFileError`, which MCP's reload passes through. The field is `null` again once MCP
has what the last sync read, whether a later sync or another reload put it there; it stayed stuck
until the next sync when only the sync could clear it. Every change of what `GET /v0/config` shows
announces `config.updated`: a sync's through its `changed` answer, a reload's outside a sync through
`onMcpConfigurationStatusChanged`, which the API turns into the event. The sentence is kept as a
typed cause and written for its reader: the owner is told where `mcp.toml` is, which is an absolute
host path when the configuration home is outside `HOME`, and another team member only that the
owner has to fix Happy's MCP settings.

Nothing a sync does is seen half done. It published its reread of `mcp.toml` before reading the
imports, and its imports before their `applyError`, so `GET /v0/config` paired new own servers with
old imports, or a new `syncedAt` with the previous `applyError`, which a client keyed on `syncedAt`
took for the final answer. A sync now stages what it read, which agents and its listeners already
get through `readMcpServers()`, collects what MCP puts in place meanwhile, and publishes the servers
in use, the imports, and their `applyError` in one step when its listeners are done.

`mcp.toml` can hold a token beside a typo, and the TOML parser's message quotes the lines around its
mistake, so the daemon logged them whenever a sync or MCP could not read the file.
`McpConfigurationFileError` now holds only the path, whether the file could be read, the system
error's code, and the line and column of a syntax mistake, and keeps no cause; a failed reread logs
that error, and a failed listener only its kind, name, code, and that error's sentence. Fixing only
those two routes left the others quoting the file: a folder's `mcp.toml` in the MCP module's log
and in what `reload_mcp_servers` and `configure_mcp_server` told the agent, the user's file in
`configure_mcp_server` and in the error that stopped the daemon from starting. Every read of an
`mcp.toml`, the user's or a folder's, on this machine or a runner, now throws that error itself,
with its `scope` saying which file; only the user's file is ever named as the cause of
`applyError`.

The startup sync has no listeners, because it runs before modules exist, and an unreadable own
`mcp.toml` already stops the daemon from loading its configuration; a module reads the imports
itself when it starts. The file can still break between that load and MCP's own first load. The
startup sync counted what it read as in use, so `GET /v0/config` listed servers no agent had,
`applyError` stayed `null`, and a later sync of unchanged files found nothing owed, so MCP never
loaded them until someone reloaded it. `applyMcpServers` now records a failure too: MCP keeps what
it had, which before its first success is nothing, so the servers in use are none, a later sync is
owed MCP's servers because what it reads differs, and while imported servers the last sync read are
not in use, `applyError` gives the failure as its cause. A failure during a sync is recorded when
the sync publishes. The runner skill mirror hears every sync that
imports a skill folder, not only one that changes the folder list, because a skill added inside a
folder changes no folder and runners would otherwise wait for the five-minute recheck.

`applyError` ended with "It will try again at the next sync." once MCP also retried a user-wide
catalog whose first load failed when an agent next takes a turn. Saying it always retries by itself
would be wrong too: once MCP has servers it keeps them when a load fails and waits for a sync, and
the skills are only ever retried by a sync. The sentence now names the next turn only while MCP has
no user-wide servers because its first load failed.

These files belong to another tool, so reading them must never cost Happy more than the file. The
first version decoded with Buffer's lossy UTF-8, where each invalid byte becomes a three-byte
replacement character: a `CLAUDE.md` within the 256 KB bound became instructions past it, and the
system prompt then threw on every agent's turn. Files are now decoded strictly, invalid text is the
source's error, and the system prompt leaves out a document that does not fit instead of throwing.
It also allocated each file's whole bound, about 20 MB a sync, and opened paths in blocking mode, so
a FIFO would have held the imports lock, and daemon startup, forever; buffers now follow the file's
size and anything but a regular file is refused at a non-blocking open. A skill folder that cannot
be read is reported but not handed out, since agents could find nothing in it; one too large to
count completely is handed out, because discovery and the runner mirror walk it under their own
bounds, and the mirror keeps an imported folder's failure from stopping Happy's own skills. The
skill count tracks every walked folder by its canonical path, as discovery does, so a link to a
sibling folder is one skill.

## Smart routing is a virtual provider with concrete accounting

A smart provider keeps the agent's configured provider identity stable while delegating each
exact-model session to one compatible concrete account. The random starting choice and failed
accounts are held per agent; authentication and account-token exhaustion advance the route, while
other failures remain terminal. Candidate validation is deliberately silent, Bedrock routing fails
closed across unknown or different regions, and usage remains attributed to concrete providers.

Failed accounts used to remain excluded for the agent's entire lifetime, so even a new human
submission after credential recovery returned the cached failure without inference. A committed
message with explicit human provenance now clears that turn's exclusions and terminal failure,
while retaining the most recently selected account rather than choosing randomly again. After
exhaustion, that is the last account attempted. Session recreation, automatic continuation, unmarked
user-role messages, and duplicate delivery of the same accepted message do not reset failures.
Candidate attempts remain bounded, and routing still cannot replay after visible output.

An exhausted pool used to report whichever account it tried last. With one account signed out and
the other spent, the same chat said "no account, resets in 5 days" on one turn and "isn't signed
in" on the next, depending only on rotation order, and the first hid the fix that works now. When
every account has failed and any of them rejected its sign-in, the route now reports that sign-in
failure and names its account (`failedAccount`), so History describes that account's attempt. A
pool ending on a sign-in is not spent; only an all-spent pool waits for a reset.

A client could not tell which account of a pool was broken: `GET /v0/config` gave a smart
provider only its members' type. Kirill approved three additive API fields. `smartProviderPool`
gives each smart entry its `pool`, with the strategy and the routable members in configured order,
hidden and disabled ones included. The router keeps each set-aside account's failure, so
`routeFailedAccounts` lists them in configured order for a spent pool's `members`, leaving out
accounts turned off since. Every concrete account's sign-in evidence also reaches
`onProviderSignIn`: a missing credential at construction, a typed authentication failure, or a
completed or usage-spent response. ProviderUsage turns that into the account's `signIn`.

## Subagent filters do not change ordinary availability

Provider-level `include_subagent_models` and `exclude_subagent_models` use exact model IDs and the
same exclusion precedence as the ordinary model filters, but they are a separate delegation policy.
They must leave the model catalog and picker unchanged. Collaboration asks configuration about each
provider/model route when describing and validating new subagents, including workflow-created ones.

## Provider hiding is display-only

Hiding once also closed direct selection: the catalog folded `hidden` into `enabled`, and new turns
were refused. When a user hid their Codex accounts behind a pool, every session already on those
accounts stopped working. `hidden` is now display-only. `enabled` means only that the account is on
and routable; `GET /v0/config` reports `hidden` as its own field, so clients filter pickers on it.
Messages, turns, and compaction on a hidden provider are accepted, the daemon still keeps hidden
providers out of model guidance and new-subagent choices, and an unpinned default never falls back
to a hidden route. Removing an account means deleting it from the configuration; disabling it stops
routed inference too. Hiding stays file-only, with no mutation. Quota readings remain
account-specific; duplicate consumed-token attribution under both smart and concrete providers is
not implemented.

Scripted inference must replace concrete accounts, not smart routing itself. Factories receive
enabled hidden accounts as well as their visible smart routes; configuration rebuilds the real
router over the substituted concrete registry so gym tests exercise selection and cancellation.

## Voice freezes its configured controller onto one account

Voice previously rejected smart default providers, so enabling a pool could make an otherwise
configured installation unable to start voice. Configuration now asks the router to choose one
enabled compatible account at call startup and resolves it through the regular provider registry.
The model comes from the `[voice]` settings, defaulting to GPT-6.1 Sol at low effort (or the
model's default when it lacks low) on the configured default account or pool. An incompatible or
disabled default stays selected and fails with a setup explanation; voice never searches for another
account offering its model. Runtime voice changes are validated against the machine file plus the
proposed runtime values, excluding removed overrides, before they are written to
generated `runtime.toml`, which overrides the machine file; projects never set voice. The provider
must offer the model and effort; an unusable selection gives a readable setup explanation, also
reported as `effectiveController.notice`, instead of changing accounts or substituting another
model. Fast mode becomes the priority tier only when that model's route offers it. Live holds that concrete route and its pool/account
lifetimes, so pool or account disablement and daemon shutdown still cancel it while credential
failures never trigger account failover.
A random choice once froze a call onto a pool member whose sign-in could no longer be renewed.
Because that call can never fail over, the choice now takes the voice credential's account when the
pool includes it, and otherwise skips accounts that recently failed: configuration observes every
concrete provider run and remembers, per account for fifteen minutes, a terminal typed
`authentication` or `out_of_tokens` failure, cleared by the next completed response, beside the
existing missing-credential memory. Failed accounts are chosen only when every enabled account has
failed. Ordinary smart routing does not consult this memory; it fails over within the turn.
The voice transport's explicit credential selection remains independent of the text controller.
Selecting a pool as that credential is invalid, even when it has Codex compatibility. Configuration
throws a dedicated fixed-message error for that proven selection, allowing Live to explain it
without forwarding arbitrary credential-loading diagnostics or trying a different account.
Every controller field accepts a null reset through the public patch, including fast mode. Resetting
a field reveals its machine-file value or default and validates that resulting selection, so a
model change can remove an incompatible runtime effort without resurrecting it during validation.

## Extra skill folders are a plain list in `[skills]`

The user asked for extra skill folders and found nothing: discovery hardcoded `~/.agents/skills`
and each project's `.agents/skills`. `[skills] directories` now lists more folders in the user
`happy.toml` (resolved against home) and in a project root `happy.toml` (resolved against that
project). The two lists add together instead of the project one replacing the machine one, so the
project entry is dropped from the merged machine values and parsed separately for the skills
module. Machine folders are scanned only on the daemon's native filesystem, since they name paths
on this machine; project folders are read through the agent's compute. Configured folders rank
below the standard roots for a same-named skill.

## Smart runtime overrides preserve account routes on restart

The daemon persists smart provider enablement as a partial runtime table containing its type
and automatic enablement. Normalization previously emitted an undefined `providers` property
for that table, overwriting the valid global account list and preventing configuration loading
on the next restart or update. Omitted route fields must stay omitted so layer merging retains
lower-priority accounts. Test the actual runtime writer followed by repeated configuration loads;
valid existing runtime files must load without a migration or user configuration rewrite.

## The Telegram Bot API server is a machine setting

Telegram exports started as `[channels.telegram.<bot>]` tables holding the token and allowlist.
People wanted the Chief of Staff to create and change them on the fly instead, so they moved to
the exported bots module's database table and need no reload. Only `[telegram] api_url` remains in
configuration, for a self-hosted Bot API server. It is dropped from the project layer and is not
something a tool can set, because whichever server it names receives every bot token.

## Workload users are machine settings validated strictly

`[execution]` names the Linux users agent work runs as, and each name ends up in a sudo command
line that a sudoers rule allows. It is read only from machine `happy.toml` and dropped from the
project layer, because a repository must never choose the account its own code runs as. Names
must match `^[a-z_][a-z0-9_-]{0,31}$` and must not be `root`; the executable must be an absolute
path; per-bot keys must be bot IDs. The table is refused beside `[runners]`, where nothing runs on
this machine to separate, and on Windows, which has no sudo. Changing it takes a restart.

## Friendly account names do not change identity

Every provider accepts optional `name`. Built-in Claude, Codex, and Grok slots default to Current
CLI; custom accounts without a name use a readable ID. Names are trimmed and validated, then
displayed verbatim. Configuration owns the defaults. Names never change credentials, provider
types, enabled or hidden flags, pool membership, defaults, or routing. Email shortening belongs
only to recipe guidance when choosing a name, never to a runtime formatter.

## A harness account is measured by the work its agent does

An account used only through the `claude_code` or `codex_cli` harness showed no usage, because the
periodic poll cannot read every account, such as a Codex API key behind a gateway that sends
`x-codex-*` headers. Claude Code and Codex report the account's limits while they work. A foreign
agent provider now passes those readings to the same account-usage listeners as native providers,
renamed for the account the agent ran on.

## The default model tells its listeners when it changes

A chat UI action sets the default model through `setDefaultModel`, not through the API's route, so
nothing told clients it changed. Config now calls `onDefaultModelChanged` listeners after the
write, and the API announces `config.updated` from there for every caller.

## A harness's permission ask reaches the reviewer, then the person

Foreign-agent providers are built in config, but reviewing belongs to permissions and asking the
person to user input, neither of which config can depend on. Config therefore exposes
`onHarnessPermissionReview`, which permissions registers, and `onHarnessPermission`, which user
input registers. Every foreign provider's turn environment hands its ask, with the agent from the
context and the harness's display name, to the reviewer first: in Auto it allows or refuses, with
the refusal's reason passed on to the agent. Whatever it leaves undecided, including a reviewer
that throws, goes to the person. With no agent in the context or no asker registered, an
undecided ask is denied rather than allowed, because nobody could have approved it.

## Unknown harness settings are reported, not fatal

Removing `subagent_harnesses` would have made every configuration that still named it fail to
load, because `[harnesses]` refused any setting it did not know. Harness tables now report an
unknown setting through `unknownSettings` and leave it out, like the other tables.

## Config reports what happens to each account's login, and how to read it

Settings show when an account was last used and how its login stands, but Config owns the
credentials. It now reports three things and keeps nothing:

- `onProviderAccountServed` fires on every complete response.
- `onProviderLoginChanged` fires on each background renewal outcome. Failures carry only the
  status, vetted OAuth code, and permanence of #175's refresh error, checked by shape. A
  credential that cannot even be loaded reports nothing, since that is a missing sign-in, not a
  failed renewal. It also fires `signed_in` whenever a new credential is written to runtime.toml.
- `providerLogin` reads renewal and expiry from the credential the account actually uses, with the
  same precedence as its provider: Codex `last_refresh` and the access token's `exp`, Grok's
  `expires_at`, and Claude's `expiresAt` from the macOS keychain or `.credentials.json`. Grok and
  Claude record no renewal time, so their file's modification time stands in. An API key or a
  missing credential has no login. A setup token has one whose times are unknown.

## What a paired node may reach is a machine setting, and the inbox is a product path

File transfers between a person's own machines needed two things from this module. The folders a
paired node may read from and write into are `[mesh] transfer_roots`: each absolute, `~`, or
beginning with `~/`, and the home directory alone when the setting is absent. Like every setting
that decides what this machine exposes, a checked-in project `happy.toml` cannot set it. Where
received files arrive when nobody names a destination is `Inbox` in the public folder, beside
`Generated`, with one folder per sending node; `meshInboxHome` and `meshInboxPath` own that path
so the transfer module asks for it instead of joining it.

## Built-in foreign harnesses are on by default when available

Only `[harnesses.happy]` used to exist by default, so a person who already had `agy`, `opencode`,
or `codex` installed saw no harness account or models until they edited `happy.toml`. `ConfigModule.load`
now checks each unconfigured built-in foreign harness (`claude_code`, `codex_cli`, `antigravity`,
`opencode`) through the shared CLI locator and sign-in checks in `@slopus/happy-providers` — the
same candidate, `PATHEXT`, `AGY_BIN`, and sign-in logic used by `providerClis` and foreign-agent
launches — and enables only the ones ready here (`codex_cli` requires a real Codex binary, never
`npx` alone; `antigravity` requires `agy` >= 1.5.15 and signed in, version-cached by path and mtime
with a 3s closed-stdin probe; `opencode` requires installed and signed in). Unavailable or
uninstalled harnesses are omitted completely, pruning stale `runtime.toml` toggles so no zombie
account returns; an explicit `[harnesses.<id>]` table wins, while an explicit
`[providers] default_enable = false` keeps default-on own-login accounts off. Launcher reads
(`ensureAgentDaemon`) skip harness probing, and post-ready model discovery runs sequentially without
delaying startup or the first request while `AgentSystemLocal.models` reads live offered models.
