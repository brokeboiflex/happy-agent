import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { withAgentContext } from "@slopus/happy-agent-base";
import {
    AcpProvider,
    BaseProvider,
    BaseSession,
    ClaudeAgentProvider,
    CodexAppServerProvider,
    type ExternalSessionsPort,
    type HarnessPlanUpdate,
    type HarnessSlashCommand,
    type HarnessTurnDiffUpdate,
    type SessionCompaction,
    type SessionStream,
} from "@slopus/happy-providers";
import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    createForeignAgentProvider,
    createProtectedForeignAgentProvider,
    foreignAgentDirectory,
    foreignAgentRoutes,
    foreignAgentStart,
} from "../../sources/config/impl/createForeignAgentProvider.js";
import type { ForeignSessionChangeEvent } from "../../sources/config/index.js";
import { ConfigModule, parseHappyAgentConfigToml } from "../../sources/config/ConfigModule.js";
import { parseAntigravityUsage } from "../../sources/config/impl/harnessUsage.js";
import { discoverProviderCli } from "../../sources/providerClis/impl/discoverProviderCli.js";
import { PROVIDER_CLI_DEFINITIONS } from "../../sources/providerClis/impl/providerCliCatalog.js";
import { testConfigRootedAt } from "../support/configModule.js";

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function root(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "harnesses-"));
    roots.push(directory);
    return directory;
}

async function report(directory: string, models: readonly object[]) {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "models.json"), JSON.stringify(models));
}

function reported(id: string, name: string) {
    return {
        id,
        name,
        effortLevels: ["low", "high"],
        defaultEffort: "high",
        contextWindow: 400_000,
    };
}

const ACCOUNTS = [
    "[providers.claude]",
    "enabled = true",
    "[providers.claude_alex_acme]",
    'type = "claude"',
    'name = "alex acme"',
    'oauth_token = "token-for-test"',
    "enabled = true",
    "[providers.codex]",
    "enabled = true",
    "[providers.codex_alex_personal]",
    'type = "codex"',
    'auth_file = "/Users/alex/.codex-personal/auth.json"',
    "enabled = true",
];

describe("harnesses", () => {
    it("offers current Codex CLI generations first while honoring an explicit include order", async () => {
        for (const include of [undefined, ["codex-cli/gpt-6-sol", "codex-cli/gpt-6.1-terra"]]) {
            const config = await testConfigRootedAt(
                await root(),
                [
                    ...ACCOUNTS,
                    "[harnesses.codex_cli]",
                    ...(include === undefined
                        ? []
                        : [`include_models = ${JSON.stringify(include)}`]),
                ].join("\n"),
            );
            await report(
                join(config.configuration.paths.agentHome, "foreign-agents", "codex_cli", "codex"),
                [
                    reported("codex-cli/gpt-6-sol", "GPT-6 Sol"),
                    reported("codex-cli/future-model", "Future model"),
                    reported("codex-cli/gpt-5.6-sol", "GPT-5.6 Sol"),
                    reported("codex-cli/gpt-6.1-terra", "GPT-6.1 Terra"),
                    reported("codex-cli/gpt-5.6-terra", "GPT-5.6 Terra"),
                    reported("codex-cli/gpt-6.1-sol", "GPT-6.1 Sol"),
                    reported("codex-cli/gpt-7-luna", "GPT-7 Luna"),
                ],
            );
            expect(
                config.offeredModels
                    .filter(
                        (model) =>
                            model.providerId === "codex" && model.id.startsWith("codex-cli/"),
                    )
                    .map((model) => model.id),
            ).toEqual(
                include ?? [
                    "codex-cli/gpt-7-luna",
                    "codex-cli/gpt-6.1-terra",
                    "codex-cli/gpt-6.1-sol",
                    "codex-cli/gpt-6-sol",
                    "codex-cli/future-model",
                ],
            );
        }
    });

    it("runs Claude Code and Codex CLI on the accounts they accept, beside Happy's own models", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                ...ACCOUNTS,
                "[harnesses.claude_code]",
                'providers = ["claude_alex_acme"]',
                "[harnesses.codex_cli]",
            ].join("\n"),
        );
        const routes = config.offeredModels.map((model) => `${model.providerId}:${model.id}`);
        // Happy's loop still runs on every provider.
        expect(routes).toContain("claude:anthropic/opus-5-5");
        expect(routes).toContain("claude_alex_acme:anthropic/opus-5-5");
        // Claude Code runs only on the account it lists; Codex CLI on every codex account.
        expect(routes).toContain("claude_alex_acme:claude-code/opus");
        expect(routes).not.toContain("claude:claude-code/opus");
        expect(routes).toContain("codex:codex-cli/gpt-6.1-sol");
        expect(routes).toContain("codex_alex_personal:codex-cli/gpt-6.1-sol");

        const claude = await config.resolveProviderUnchecked(
            "claude_alex_acme",
            "claude-code/opus",
        );
        expect(claude).toBeInstanceOf(ClaudeAgentProvider);
        expect(claude?.externalSessions).toBeDefined();

        const codex = await config.resolveProviderUnchecked("codex", "codex-cli/gpt-6.1-sol");
        expect(codex).toBeInstanceOf(CodexAppServerProvider);
        expect((codex as CodexAppServerProvider).options.stateDirectory).toContain(
            join("foreign-agents", "codex_cli", "codex"),
        );
        expect(codex?.externalSessions).toBeDefined();

        const native = await config.resolveProviderUnchecked(
            "claude_alex_acme",
            "anthropic/opus-5-5",
        );
        expect(native).not.toBeInstanceOf(ClaudeAgentProvider);
        expect(native).not.toBeInstanceOf(AcpProvider);

        const all = foreignAgentRoutes(config.configuration);
        const route = (harness: string, provider: string) =>
            all.find((r) => r.harnessId === harness && r.providerId === provider)!;
        expect(
            foreignAgentDirectory(
                config.configuration.paths.agentHome,
                route("claude_code", "claude_alex_acme"),
            ),
        ).toContain(join("foreign-agents", "claude_code", "claude_alex_acme"));
        expect(foreignAgentStart(route("claude_code", "claude_alex_acme")).env).toMatchObject({
            CLAUDE_CODE_OAUTH_TOKEN: "token-for-test",
        });
        expect(foreignAgentStart(route("codex_cli", "codex_alex_personal")).env).toMatchObject({
            CODEX_HOME: "/Users/alex/.codex-personal",
        });
        expect(foreignAgentStart(route("codex_cli", "codex")).env).toEqual({});
    });

    it("offers agents with their own login as accounts named after their harness", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                "[harnesses.antigravity]",
                "[harnesses.opencode]",
                "[harnesses.goose]",
                'type = "acp"',
                'name = "Goose"',
                'command = "goose"',
                'args = ["acp"]',
                'env = { GOOSE_PROVIDER = "openai" }',
            ].join("\n"),
        );
        expect(config.providerType("antigravity")).toBe("antigravity");
        expect(config.providerName("antigravity")).toBe("Antigravity");
        expect(config.providerName("opencode")).toBe("OpenCode");
        expect(config.providerName("goose")).toBe("Goose");
        const routes = config.offeredModels.map((model) => `${model.providerId}:${model.id}`);
        expect(routes).toContain("antigravity:antigravity/gemini-3.8-flash");
        // Agents without a built-in list offer nothing until they have reported their models.
        expect(routes.some((route) => route.startsWith("opencode:"))).toBe(false);
        expect(routes.some((route) => route.startsWith("goose:"))).toBe(false);
        const goose = foreignAgentRoutes(config.configuration).find(
            (r) => r.harnessId === "goose",
        )!;
        expect(foreignAgentStart(goose)).toEqual({
            command: "goose",
            args: ["acp"],
            env: { GOOSE_PROVIDER: "openai" },
        });
    });

    it("offers the models an agent reports, picked and ordered by its harness", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                "[harnesses.goose]",
                'type = "acp"',
                'command = "goose"',
                'include_models = ["acp/goose/c", "acp/goose/a", "acp/goose/not-served"]',
                'exclude_models = ["acp/goose/a"]',
                ...ACCOUNTS,
                "[harnesses.claude_code]",
                'include_models = ["claude-code/sonnet"]',
            ].join("\n"),
        );
        const home = config.configuration.paths.agentHome;
        await report(join(home, "foreign-agents", "goose"), [
            reported("acp/goose/a", "A"),
            reported("acp/goose/b", "B"),
            reported("acp/goose/c", "C"),
        ]);
        await report(join(home, "foreign-agents", "claude_code", "claude"), [
            reported("claude-code/opus", "Opus"),
            reported("claude-code/sonnet", "Sonnet"),
        ]);
        const offered = (provider: string) =>
            config.offeredModels
                .filter((model) => model.providerId === provider)
                .map((model) => model.id);
        expect(offered("goose")).toEqual(["acp/goose/c"]);
        expect(offered("claude").filter((id) => id.startsWith("claude-code/"))).toEqual([
            "claude-code/sonnet",
        ]);
        expect(config.isProviderEnabled("goose")).toBe(true);
        expect(config.modelContext("goose", "acp/goose/c")).toEqual({
            contextWindow: 400_000,
            autoCompactWindow: 400_000,
        });
    });

    it("lets Happy's own loop run only on the providers it lists", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                ...ACCOUNTS,
                "[harnesses.happy]",
                'providers = ["claude"]',
                "[harnesses.claude_code]",
            ].join("\n"),
        );
        const routes = config.offeredModels.map((model) => `${model.providerId}:${model.id}`);
        expect(routes).toContain("claude:anthropic/opus-5-5");
        expect(routes).not.toContain("claude_alex_acme:anthropic/opus-5-5");
        expect(routes).toContain("claude_alex_acme:claude-code/opus");
    });

    it.each([
        [["[harnesses.goose]", 'type = "acp"'], "must set command"],
        [["[harnesses.mystery]"], "must set type"],
        [["[harnesses.cc]", 'type = "claude-code"'], "[harnesses.claude_code]"],
        [["[harnesses.claude_code]", 'providers = ["codex"]', "[providers.codex]"], "runs on"],
        [["[harnesses.claude_code]", 'providers = ["nobody"]'], "unknown provider"],
        [
            ["[harnesses.claude_code]", 'providers = "claude"'],
            "harnesses.claude_code has an invalid",
        ],
        [["[providers.goose]", 'type = "acp"', 'command = "goose"'], "[harnesses.goose]"],
        [
            [
                "[providers.antigravity]",
                'type = "smart"',
                'providers = ["claude"]',
                "[harnesses.antigravity]",
            ],
            "same ID",
        ],
    ])("refuses %j", async (lines, message) => {
        await expect(testConfigRootedAt(await root(), lines.join("\n"))).rejects.toThrow(message);
    });

    it("reports a harness setting it does not know instead of refusing the file", () => {
        const parsed = parseHappyAgentConfigToml(
            [
                "[harnesses.happy]",
                'subagent_harnesses = ["antigravity"]',
                "[harnesses.antigravity]",
                "enabled = true",
            ].join("\n"),
        );
        expect(parsed.unknownSettings).toEqual(["harnesses.happy.subagent_harnesses"]);
        expect(parsed.values.harnesses).toEqual({ happy: {}, antigravity: { enabled: true } });
    });

    it("names each model's harness", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [...ACCOUNTS, "[harnesses.claude_code]", "[harnesses.codex_cli]"].join("\n"),
        );
        expect(config.harnessOf("claude", "claude-code/opus")).toBe("claude_code");
        expect(config.harnessOf("claude", "anthropic/opus-5-5")).toBe("happy");
        expect(config.harnessName("codex_cli")).toBe("Codex CLI");
    });

    it("reads Antigravity's quota windows from its usage report", () => {
        expect(
            parseAntigravityUsage(
                [
                    "Model Family\tWindow\tRemaining\tResets",
                    "Gemini Models\tWeekly Limit Remaining\t95%\t2026-10-27T00:00:00Z",
                    "Argon\tWeekly Limit Remaining\t0\tsoon",
                    "noise without tabs",
                ].join("\n"),
            ),
        ).toEqual([
            {
                scope: "Gemini Models",
                window: "Weekly Limit Remaining",
                remainingPercent: 95,
                resetsAt: "2026-10-27T00:00:00Z",
            },
            {
                scope: "Argon",
                window: "Weekly Limit Remaining",
                remainingPercent: 0,
                resetsAt: null,
            },
        ]);
    });

    it("enables available signed-in built-in harnesses by default and omits unavailable, signed-out, or disabled ones", async () => {
        const dir = await root();
        const home = join(dir, "home");
        const bin = join(dir, "bin");
        const marker = join(dir, "agy-ran.log");
        await mkdir(bin, { recursive: true });
        await mkdir(home, { recursive: true });

        const isolated = (
            pathValue: string,
            extra: Readonly<NodeJS.ProcessEnv> = {},
        ): Readonly<NodeJS.ProcessEnv> => ({
            HAPPY_AGENT_APPLICATIONS_DIRECTORY: "",
            HAPPY_AGENT_PROGRAM_DIRECTORIES: "",
            HOME: home,
            PATH: pathValue,
            ...extra,
        });

        // 1. Neither agy nor opencode installed: neither account appears, while bundled claude_code
        //    and codex_cli are enabled by default on their accounts.
        const withoutOwnLogin = await testConfigRootedAt(await root(), ACCOUNTS.join("\n"), {
            environment: isolated("/usr/bin:/bin"),
        });
        expect(withoutOwnLogin.configuration.values.providers).not.toHaveProperty("antigravity");
        expect(withoutOwnLogin.configuration.values.providers).not.toHaveProperty("opencode");
        expect(
            withoutOwnLogin.offeredModels.some(
                (model) => model.providerId === "claude" && model.id.startsWith("claude-code/"),
            ),
        ).toBe(true);
        expect(
            withoutOwnLogin.offeredModels.some(
                (model) => model.providerId === "codex" && model.id.startsWith("codex-cli/"),
            ),
        ).toBe(true);

        // 2. Installed but signed-out agy (>= 1.5.15) and opencode are NOT offered by default.
        const agyPath = join(bin, "agy");
        await writeFile(
            agyPath,
            `#!/bin/sh
echo "$@" >> "${marker}"
if [ "$1" = "--version" ]; then echo "1.5.30"; exit 0; fi
if [ "$1" = "models" ]; then echo "Please sign in first." >&2; exit 1; fi
exit 1
`,
        );
        await chmod(agyPath, 0o755);
        const opencodePath = join(bin, "opencode");
        await writeFile(opencodePath, "#!/bin/sh\necho 1.0.0\n");
        await chmod(opencodePath, 0o755);

        const signedOut = await testConfigRootedAt(await root(), "", {
            environment: isolated(`${bin}:/usr/bin:/bin`),
        });
        expect(signedOut.configuration.values.providers).not.toHaveProperty("antigravity");
        expect(signedOut.configuration.values.providers).not.toHaveProperty("opencode");

        // 3. Old agy (< 1.5.15) is not offered even when signed in.
        await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
        await writeFile(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "tok");
        await writeFile(agyPath, '#!/bin/sh\necho "1.5.14"\n');
        await chmod(agyPath, 0o755);
        const oldAgy = await testConfigRootedAt(await root(), "", {
            environment: isolated(`${bin}:/usr/bin:/bin`),
        });
        expect(oldAgy.configuration.values.providers).not.toHaveProperty("antigravity");

        // 4. Supported signed-in agy (>= 1.5.15) and signed-in opencode appear automatically.
        await writeFile(agyPath, `#!/bin/sh\necho "$@" >> "${marker}"\necho "1.5.30"\n`);
        await chmod(agyPath, 0o755);
        await mkdir(join(home, ".local", "share", "opencode"), { recursive: true });
        await writeFile(
            join(home, ".local", "share", "opencode", "auth.json"),
            JSON.stringify({ openai: { type: "api", key: "k" } }),
        );

        const detected = await testConfigRootedAt(await root(), "", {
            environment: isolated(`${bin}:/usr/bin:/bin`),
        });
        expect(detected.configuration.values.providers["antigravity"]).toMatchObject({
            enabled: true,
            name: "Antigravity",
            type: "antigravity",
        });
        expect(detected.configuration.values.providers["opencode"]).toMatchObject({
            enabled: true,
            name: "OpenCode",
            type: "opencode",
        });
        expect(
            detected.offeredModels.some(
                (model) =>
                    model.providerId === "antigravity" &&
                    model.id === "antigravity/gemini-3.8-flash",
            ),
        ).toBe(true);

        // 5. Explicit `[providers] default_enable = false` keeps default-on own-login accounts off,
        //    while an explicit `[harnesses.antigravity]` table overrides it.
        const defaultOff = await testConfigRootedAt(
            await root(),
            "[providers]\ndefault_enable = false\n",
            { environment: isolated(`${bin}:/usr/bin:/bin`) },
        );
        expect(defaultOff.configuration.values.providers["antigravity"]?.enabled).toBe(false);
        expect(defaultOff.configuration.values.providers["opencode"]?.enabled).toBe(false);
        expect(defaultOff.isProviderEnabled("antigravity")).toBe(false);
        expect(defaultOff.isProviderEnabled("opencode")).toBe(false);

        const explicitWins = await testConfigRootedAt(
            await root(),
            "[providers]\ndefault_enable = false\n[harnesses.antigravity]\n",
            { environment: isolated(`${bin}:/usr/bin:/bin`) },
        );
        expect(explicitWins.isProviderEnabled("antigravity")).toBe(true);
        expect(explicitWins.isProviderEnabled("opencode")).toBe(false);

        // 6. Explicit `[harnesses.antigravity] enabled = false` omits it completely and never
        //    runs `agy --version`.
        const beforeCount = (await readFile(marker, "utf8")).trim().split("\n").length;
        const disabled = await testConfigRootedAt(
            await root(),
            "[harnesses.antigravity]\nenabled = false\n[harnesses.opencode]\nenabled = false\n",
            { environment: isolated(`${bin}:/usr/bin:/bin`) },
        );
        expect(disabled.configuration.values.providers).not.toHaveProperty("antigravity");
        expect(disabled.configuration.values.providers).not.toHaveProperty("opencode");
        const afterCount = (await readFile(marker, "utf8")).trim().split("\n").length;
        expect(afterCount).toBe(beforeCount);

        // 7. Stale own-login providers in runtime.toml do not resurrect zombie accounts once the
        //    CLI is removed.
        const zombieRoot = await root();
        const seeded = await testConfigRootedAt(zombieRoot, "", {
            environment: isolated(`${bin}:/usr/bin:/bin`),
        });
        await mkdir(dirname(seeded.configuration.paths.runtimeConfigPath), { recursive: true });
        await writeFile(
            seeded.configuration.paths.runtimeConfigPath,
            '[providers.antigravity]\ntype = "antigravity"\nenabled = true\n[providers.opencode]\ntype = "opencode"\nenabled = true\n',
        );
        const reloaded = await ConfigModule.load(seeded.configuration.paths.happyHome, {
            environment: isolated("/usr/bin:/bin"),
        });
        expect(reloaded.configuration.values.providers).not.toHaveProperty("antigravity");
        expect(reloaded.configuration.values.providers).not.toHaveProperty("opencode");

        // 8. discoverProviderCli honors AGY_BIN (bare name on PATH and fail-closed on bad path).
        const agyDef = PROVIDER_CLI_DEFINITIONS.find((d) => d.id === "antigravity")!;
        const bareFound = await discoverProviderCli(agyDef, {
            platform: process.platform,
            env: isolated(`${bin}:/usr/bin:/bin`, { AGY_BIN: "agy" }),
            applications: [],
            programDirectories: [],
        });
        expect(bareFound).toMatchObject({ status: "installed", path: agyPath, version: "1.5.30" });
        const badOverride = await discoverProviderCli(agyDef, {
            platform: process.platform,
            env: isolated(`${bin}:/usr/bin:/bin`, { AGY_BIN: "/nonexistent/agy" }),
            applications: [],
            programDirectories: [],
        });
        expect(badOverride.status).toBe("missing");
    });

    it("constructs first-class providers for each foreign harness type", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                ...ACCOUNTS,
                "[harnesses.claude_code]",
                "[harnesses.codex_cli]",
                "[harnesses.opencode]",
                "[harnesses.antigravity]",
                "[harnesses.goose]",
                'type = "acp"',
                'name = "Goose"',
                'command = "goose"',
                'args = ["acp"]',
            ].join("\n"),
        );

        const routes = foreignAgentRoutes(config.configuration);
        const home = config.configuration.paths.agentHome;
        const routeFor = (harnessId: string) => routes.find((r) => r.harnessId === harnessId)!;

        const claude = createForeignAgentProvider(routeFor("claude_code"), home);
        expect(claude).toBeInstanceOf(ClaudeAgentProvider);
        expect(claude.externalSessions).toBeDefined();

        const codex = createForeignAgentProvider(routeFor("codex_cli"), home);
        expect(codex).toBeInstanceOf(CodexAppServerProvider);
        expect(codex.externalSessions).toBeDefined();

        const opencode = createForeignAgentProvider(routeFor("opencode"), home);
        expect(opencode).toBeInstanceOf(AcpProvider);
        expect(opencode.externalSessions).toBeDefined();

        const antigravity = createForeignAgentProvider(routeFor("antigravity"), home);
        expect(antigravity).toBeInstanceOf(AcpProvider);
        expect(antigravity.externalSessions).toBeDefined();

        const goose = createForeignAgentProvider(routeFor("goose"), home);
        expect(goose).toBeInstanceOf(AcpProvider);
        expect(goose.externalSessions).toBeDefined();
    });

    it("tracks live foreign sessions across open, destroy, and replacement without late eviction", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                ...ACCOUNTS,
                "[harnesses.claude_code]",
                "[harnesses.codex_cli]",
                "[harnesses.goose]",
                'type = "acp"',
                'name = "Goose"',
                'command = "goose"',
                'args = ["acp"]',
            ].join("\n"),
        );

        const events: ForeignSessionChangeEvent[] = [];
        const throwingUnsub = config.onForeignSessionChanged(() => {
            throw new Error("listener exploded");
        });
        const unsub = config.onForeignSessionChanged((event) => {
            events.push(event);
        });

        try {
            expect(config.liveForeignSession("agent-1")).toBeUndefined();

            const claudeProvider = await config.resolveProviderUnchecked(
                "claude_alex_acme",
                "claude-code/opus",
            );
            expect(claudeProvider).toBeInstanceOf(ClaudeAgentProvider);
            const session1 = await claudeProvider!.session("agent-1", { instructions: "Help." });

            const live1 = config.liveForeignSession("agent-1");
            expect(live1).toBeDefined();
            expect(live1).toMatchObject({
                agentId: "agent-1",
                harnessId: "claude_code",
                harnessType: "claude-code",
                harnessName: "Claude Code",
                providerId: "claude_alex_acme",
            });
            expect(live1!.provider).toBe(claudeProvider);
            expect(live1!.provider).toBeInstanceOf(ClaudeAgentProvider);
            expect(live1!.provider.externalSessions).toBeDefined();
            expect(live1!.session).toBe(session1);
            expect(live1!.session.ports).toBeDefined();
            expect(events).toHaveLength(1);
            expect(events[0]).toEqual({ type: "opened", live: live1 });

            // Open a replacement session for the same agent before destroying the older one.
            const codexProvider = await config.resolveProviderUnchecked(
                "codex",
                "codex-cli/gpt-6.1-sol",
            );
            expect(codexProvider).toBeInstanceOf(CodexAppServerProvider);
            const session2 = await codexProvider!.session("agent-1", { instructions: "Help." });

            const live2 = config.liveForeignSession("agent-1");
            expect(live2).toMatchObject({
                agentId: "agent-1",
                harnessId: "codex_cli",
                harnessType: "codex-cli",
                harnessName: "Codex CLI",
                providerId: "codex",
            });
            expect(live2!.session).toBe(session2);
            expect(events).toHaveLength(2);
            expect(events[1]).toEqual({ type: "opened", live: live2 });

            // Late destroy() of the superseded session must NOT evict the replacement or emit closed.
            await session1.destroy();
            expect(config.liveForeignSession("agent-1")).toBe(live2);
            expect(events).toHaveLength(2);

            // Destroying the active replacement session clears tracking and emits closed exactly once.
            await session2.destroy();
            expect(config.liveForeignSession("agent-1")).toBeUndefined();
            expect(events).toHaveLength(3);
            expect(events[2]).toEqual({
                type: "closed",
                agentId: "agent-1",
                harnessId: "codex_cli",
            });

            // A duplicate destroy() call is idempotent and does not emit another closed event.
            await session2.destroy();
            expect(events).toHaveLength(3);

            // Custom-named ACP harness preserves its configured display name.
            const gooseProvider = await config.resolveProviderUnchecked("goose", "acp/goose/a");
            expect(gooseProvider).toBeInstanceOf(AcpProvider);
            const session3 = await gooseProvider!.session("agent-2", { instructions: "Help." });
            expect(config.liveForeignSession("agent-2")).toMatchObject({
                agentId: "agent-2",
                harnessId: "goose",
                harnessType: "acp",
                harnessName: "Goose",
                providerId: "goose",
            });
            expect(config.liveForeignSession("agent-2")!.harnessName).toBe(
                config.harnessName("goose"),
            );
            await session3.destroy();
            expect(config.liveForeignSession("agent-2")).toBeUndefined();
        } finally {
            throwingUnsub();
            unsub();
        }
    });

    it("uses harnessId as harnessName for unnamed custom ACP harnesses and emits closed on closeProviders without double-emitting on late destroy", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                ...ACCOUNTS,
                "[harnesses.claude_code]",
                "[harnesses.my_custom_acp]",
                'type = "acp"',
                'command = "my-custom-acp"',
            ].join("\n"),
        );

        const events: ForeignSessionChangeEvent[] = [];
        const unsub = config.onForeignSessionChanged((event) => {
            events.push(event);
        });

        try {
            const acpProvider = await config.resolveProviderUnchecked(
                "my_custom_acp",
                "acp/my_custom_acp/default",
            );
            const acpSession = await acpProvider!.session("agent-acp", { instructions: "" });
            expect(config.liveForeignSession("agent-acp")).toMatchObject({
                agentId: "agent-acp",
                harnessId: "my_custom_acp",
                harnessType: "acp",
                harnessName: "my_custom_acp",
                providerId: "my_custom_acp",
            });
            expect(config.liveForeignSession("agent-acp")!.harnessName).toBe(
                config.harnessName("my_custom_acp"),
            );

            const claudeProvider = await config.resolveProviderUnchecked(
                "claude_alex_acme",
                "claude-code/opus",
            );
            const claudeSession = await claudeProvider!.session("agent-claude", {
                instructions: "",
            });
            expect(config.liveForeignSession("agent-claude")).toBeDefined();

            events.length = 0;
            config.closeProviders();

            expect(config.liveForeignSession("agent-acp")).toBeUndefined();
            expect(config.liveForeignSession("agent-claude")).toBeUndefined();
            expect(events).toEqual([
                { type: "closed", agentId: "agent-acp", harnessId: "my_custom_acp" },
                { type: "closed", agentId: "agent-claude", harnessId: "claude_code" },
            ]);

            // Late destroy() calls and repeated closeProviders() must NOT double-emit closed.
            await acpSession.destroy();
            await claudeSession.destroy();
            config.closeProviders();
            expect(events).toHaveLength(2);
        } finally {
            unsub();
        }
    });

    it("invokes onSessionClosed in finally even when session.destroy throws synchronously or rejects", async () => {
        const config = await testConfigRootedAt(
            await root(),
            ["[harnesses.goose]", 'type = "acp"', 'command = "goose"'].join("\n"),
        );
        const baseRoute = foreignAgentRoutes(config.configuration).find(
            (r) => r.harnessId === "goose",
        )!;
        const closed: string[] = [];

        class StubSession extends BaseSession {
            readonly #mode: "sync-throw" | "async-reject";
            constructor(id: string, mode: "sync-throw" | "async-reject") {
                super(id);
                this.#mode = mode;
            }
            override run(): SessionStream {
                throw new Error("not used");
            }
            override async compact(): Promise<SessionCompaction> {
                throw new Error("not used");
            }
            override destroy(): void | Promise<void> {
                if (this.#mode === "sync-throw") throw new Error("sync boom");
                return Promise.reject(new Error("async boom"));
            }
        }

        class StubProvider extends BaseProvider {
            static override readonly name = "stub";
            static override readonly inputTypes = ["text"] as const;
            static override readonly outputTypes = ["text"] as const;
            override async session(id: string): Promise<BaseSession> {
                return new StubSession(id, id === "sync-agent" ? "sync-throw" : "async-reject");
            }
        }

        const route = {
            ...baseRoute,
            agent: {
                ...baseRoute.agent,
                createProvider: () => new StubProvider(),
            },
        };
        const provider = createForeignAgentProvider(
            route,
            config.configuration.paths.agentHome,
            undefined,
            undefined,
            undefined,
            {
                onSessionClosed: (agentId) => {
                    closed.push(agentId);
                },
            },
        );

        const syncSession = await provider.session("sync-agent", { instructions: "" });
        expect(() => syncSession.destroy()).toThrow("sync boom");
        expect(closed).toEqual(["sync-agent"]);

        const asyncSession = await provider.session("async-agent", { instructions: "" });
        await expect(asyncSession.destroy()).rejects.toThrow("async boom");
        expect(closed).toEqual(["sync-agent", "async-agent"]);
    });

    it("creates fresh foreign providers for enabled routes and returns undefined for unknown or disabled harnesses", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [
                "[providers.claude]",
                "enabled = false",
                "[providers.claude_work]",
                'type = "claude"',
                'oauth_token = "tok"',
                "enabled = true",
                "[providers.codex]",
                "enabled = true",
                "[harnesses.claude_code]",
                "[harnesses.codex_cli]",
                "[harnesses.opencode]",
                "enabled = false",
                "[harnesses.goose]",
                'type = "acp"',
                'command = "goose"',
                'args = ["acp"]',
            ].join("\n"),
        );

        // Prefers an enabled account when providerId is omitted.
        const claude = config.createForeignProviderForRoute("claude_code");
        expect(claude).toBeDefined();
        expect(claude!.route.providerId).toBe("claude_work");
        expect(claude!.provider).toBeInstanceOf(ClaudeAgentProvider);
        expect(claude!.provider.externalSessions).toBeDefined();

        // Explicit providerId selects that exact route.
        const claudeDefault = config.createForeignProviderForRoute("claude_code", "claude");
        expect(claudeDefault).toBeDefined();
        expect(claudeDefault!.route.providerId).toBe("claude");
        expect(claudeDefault!.provider).toBeInstanceOf(ClaudeAgentProvider);

        const codex = config.createForeignProviderForRoute("codex_cli");
        expect(codex).toBeDefined();
        expect(codex!.provider).toBeInstanceOf(CodexAppServerProvider);
        expect(codex!.provider.externalSessions).toBeDefined();

        const goose = config.createForeignProviderForRoute("goose");
        expect(goose).toBeDefined();
        expect(goose!.provider).toBeInstanceOf(AcpProvider);
        expect(goose!.provider.externalSessions).toBeDefined();

        // Unknown, non-foreign ("happy"), disabled, or mismatched providerId all return undefined.
        expect(config.createForeignProviderForRoute("unknown_harness")).toBeUndefined();
        expect(config.createForeignProviderForRoute("happy")).toBeUndefined();
        expect(config.createForeignProviderForRoute("opencode")).toBeUndefined();
        expect(config.createForeignProviderForRoute("claude_code", "codex")).toBeUndefined();

        // Disabling an own-login harness via setProviderEnabled makes omitted-providerId lookup return undefined.
        config.setProviderEnabled("goose", false);
        expect(config.createForeignProviderForRoute("goose")).toBeUndefined();

        // Disabling all accounts of an attached harness makes omitted-providerId lookup return undefined.
        config.setProviderEnabled("claude_work", false);
        expect(config.createForeignProviderForRoute("claude_code")).toBeUndefined();
    });

    it("omits disabled own-login harnesses under default_enable = false when providerId is omitted", async () => {
        const dir = await root();
        const home = join(dir, "home");
        const bin = join(dir, "bin");
        await mkdir(bin, { recursive: true });
        await mkdir(join(home, ".local", "share", "opencode"), { recursive: true });
        await writeFile(
            join(home, ".local", "share", "opencode", "auth.json"),
            JSON.stringify({ openai: { type: "api", key: "k" } }),
        );
        const opencodePath = join(bin, "opencode");
        await writeFile(opencodePath, "#!/bin/sh\necho 1.0.0\n");
        await chmod(opencodePath, 0o755);

        const config = await testConfigRootedAt(
            await root(),
            "[providers]\ndefault_enable = false\n",
            {
                environment: {
                    HAPPY_AGENT_APPLICATIONS_DIRECTORY: "",
                    HAPPY_AGENT_PROGRAM_DIRECTORIES: "",
                    HOME: home,
                    PATH: `${bin}:/usr/bin:/bin`,
                },
            },
        );
        expect(config.isProviderEnabled("opencode")).toBe(false);
        expect(config.createForeignProviderForRoute("opencode")).toBeUndefined();
    });

    it("sanitizes raw credentials and paths from foreign provider construction, session, and externalSessions errors", async () => {
        const oauthSecret = "sk-ant-oat01-very-secret-claude-token";
        const apiKeySecret = "sk-proj-very-secret-codex-key";
        const goodAuthFile = "/Users/alex/.codex-secret-vault/auth.json";
        const badAuthFile = "/Users/alex/.codex-secret-vault/not-auth.json";
        const harnessTokenSecret = "goose-secret-env-token-999";

        const config = await testConfigRootedAt(
            await root(),
            [
                "[providers.claude_secret]",
                'type = "claude"',
                `oauth_token = "${oauthSecret}"`,
                "enabled = true",
                "[providers.codex_secret]",
                'type = "codex"',
                `api_key = "${apiKeySecret}"`,
                `auth_file = "${goodAuthFile}"`,
                "enabled = true",
                "[providers.codex_bad_auth]",
                'type = "codex"',
                `api_key = "${apiKeySecret}"`,
                `auth_file = "${badAuthFile}"`,
                "enabled = true",
                "[harnesses.claude_code]",
                "[harnesses.codex_cli]",
                "[harnesses.goose]",
                'type = "acp"',
                'command = "goose"',
                `env = { GOOSE_TOKEN = "${harnessTokenSecret}" }`,
            ].join("\n"),
        );

        // 1. Construction errors (bad Codex auth_file) redact the raw auth_file on BOTH paths.
        for (const run of [
            () => config.resolveProviderUnchecked("codex_bad_auth", "codex-cli/gpt-6.1-sol"),
            async () => config.createForeignProviderForRoute("codex_cli", "codex_bad_auth"),
        ]) {
            let caught: unknown;
            try {
                await run();
            } catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            const message = (caught as Error).message;
            expect(message).not.toContain(badAuthFile);
            expect(message).toContain("[private credential source]");
        }

        // 2. Real ClaudeAgentProvider.externalSessions.list() errors redact oauthToken on BOTH paths.
        const resolvedClaude = await config.resolveProviderUnchecked(
            "claude_secret",
            "claude-code/opus",
        );
        const routeClaude = config.createForeignProviderForRoute("claude_code", "claude_secret");
        expect(resolvedClaude).toBeInstanceOf(ClaudeAgentProvider);
        expect(routeClaude?.provider).toBeInstanceOf(ClaudeAgentProvider);

        const ctx = createRootContext();
        for (const provider of [resolvedClaude!, routeClaude!.provider]) {
            let caught: unknown;
            try {
                await provider.externalSessions!.list(ctx, { cursor: `bad ${oauthSecret}` });
            } catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(Error);
            expect((caught as Error).message).not.toContain(oauthSecret);
            expect((caught as Error).message).toContain("[private credential source]");
        }

        // 3. Protected provider redacts oauthToken, apiKey, authFile, and sensitive harness.env
        //    across session(), externalSessions.list(), and externalSessions.read() while keeping instanceof.
        const routes = foreignAgentRoutes(config.configuration);
        const claudeBase = routes.find(
            (r) => r.harnessId === "claude_code" && r.providerId === "claude_secret",
        )!;
        const codexBase = routes.find(
            (r) => r.harnessId === "codex_cli" && r.providerId === "codex_secret",
        )!;
        const gooseBase = routes.find((r) => r.harnessId === "goose")!;

        class LeakyProvider extends BaseProvider {
            static override readonly name = "leaky";
            static override readonly inputTypes = ["text"] as const;
            static override readonly outputTypes = ["text"] as const;
            readonly #secret: string;
            readonly #external: ExternalSessionsPort;
            constructor(secret: string) {
                super();
                this.#secret = secret;
                this.#external = {
                    list: async () => {
                        throw new Error(`list failed with ${this.#secret}`);
                    },
                    read: async () => {
                        throw new Error(`read failed with ${this.#secret}`);
                    },
                };
            }
            override get externalSessions(): ExternalSessionsPort {
                return this.#external;
            }
            override async session(): Promise<BaseSession> {
                throw new Error(`session failed with ${this.#secret}`);
            }
        }

        for (const [baseRoute, secret] of [
            [claudeBase, oauthSecret],
            [codexBase, apiKeySecret],
            [codexBase, goodAuthFile],
            [gooseBase, harnessTokenSecret],
        ] as const) {
            const stubRoute = {
                ...baseRoute,
                agent: {
                    ...baseRoute.agent,
                    createProvider: () => new LeakyProvider(secret),
                },
            };
            const protectedProvider = createProtectedForeignAgentProvider(
                stubRoute,
                config.configuration.paths.agentHome,
                ["test-host"],
            );
            expect(protectedProvider).toBeInstanceOf(LeakyProvider);
            expect(protectedProvider.externalSessions).toBeDefined();

            for (const op of [
                () => protectedProvider.session("agent-x", { instructions: "" }),
                () => protectedProvider.externalSessions!.list(ctx),
                () => protectedProvider.externalSessions!.read(ctx, "ext-1"),
            ]) {
                let err: unknown;
                try {
                    await op();
                } catch (caught) {
                    err = caught;
                }
                expect(err).toBeInstanceOf(Error);
                expect((err as Error).message).not.toContain(secret);
                expect((err as Error).message).toContain("[private credential source]");
            }
        }
    });

    it("redacts ambient process.env vendor credentials and default native login paths when ConfigModule has no environment override", async () => {
        const ambientAnthropicKey = "sk-ant-ambient-secret-key-123";
        const ambientOpenAiKey = "sk-openai-ambient-secret-key-456";
        const ambientClaudeDir = "/Users/alex/.ambient-claude-config-dir";

        vi.stubEnv("ANTHROPIC_API_KEY", ambientAnthropicKey);
        vi.stubEnv("OPENAI_API_KEY", ambientOpenAiKey);
        vi.stubEnv("CLAUDE_CONFIG_DIR", ambientClaudeDir);
        vi.stubEnv("CODEX_HOME", "");

        try {
            // Deliberately omit `options.environment` so ConfigModule uses its default `{}` just
            // as production `ConfigModule.load()` does.
            const config = await testConfigRootedAt(
                await root(),
                [
                    "[providers.claude]",
                    "enabled = true",
                    "[providers.codex]",
                    "enabled = true",
                    "[harnesses.claude_code]",
                    "[harnesses.codex_cli]",
                ].join("\n"),
            );

            const resolvedClaude = await config.resolveProviderUnchecked(
                "claude",
                "claude-code/opus",
            );
            const routeClaude = config.createForeignProviderForRoute("claude_code");
            expect(resolvedClaude).toBeInstanceOf(ClaudeAgentProvider);
            expect(routeClaude?.provider).toBeInstanceOf(ClaudeAgentProvider);

            const ctx = createRootContext();
            for (const provider of [resolvedClaude!, routeClaude!.provider]) {
                for (const secret of [ambientAnthropicKey, ambientOpenAiKey, ambientClaudeDir]) {
                    let caught: unknown;
                    try {
                        await provider.externalSessions!.list(ctx, { cursor: `bad ${secret}` });
                    } catch (error) {
                        caught = error;
                    }
                    expect(caught).toBeInstanceOf(Error);
                    expect((caught as Error).message).not.toContain(secret);
                    expect((caught as Error).message).toContain("[private credential source]");
                }
            }

            // When CLAUDE_CONFIG_DIR and CODEX_HOME are unset, default ~/.claude and ~/.codex
            // paths are also recorded and redacted.
            vi.stubEnv("CLAUDE_CONFIG_DIR", "");
            const defaultClaudeDir = join(homedir(), ".claude");
            const defaultCodexDir = join(homedir(), ".codex");
            const defaultCodexAuth = join(defaultCodexDir, "auth.json");

            const resolvedDefaultClaude = await config.resolveProviderUnchecked(
                "claude",
                "claude-code/opus",
            );
            const routeDefaultClaude = config.createForeignProviderForRoute("claude_code");
            for (const provider of [resolvedDefaultClaude!, routeDefaultClaude!.provider]) {
                let caught: unknown;
                try {
                    await provider.externalSessions!.list(ctx, {
                        cursor: `bad ${defaultClaudeDir}`,
                    });
                } catch (error) {
                    caught = error;
                }
                expect(caught).toBeInstanceOf(Error);
                expect((caught as Error).message).not.toContain(defaultClaudeDir);
                expect((caught as Error).message).toContain("[private credential source]");
            }

            const codexRoute = foreignAgentRoutes(config.configuration).find(
                (r) => r.harnessId === "codex_cli" && r.providerId === "codex",
            )!;
            class CodexDefaultPathLeakyProvider extends BaseProvider {
                static override readonly name = "leaky-codex";
                static override readonly inputTypes = ["text"] as const;
                static override readonly outputTypes = ["text"] as const;
                override async session(): Promise<BaseSession> {
                    throw new Error(`failed reading ${defaultCodexAuth} in ${defaultCodexDir}`);
                }
            }
            const protectedCodex = createProtectedForeignAgentProvider(
                {
                    ...codexRoute,
                    agent: {
                        ...codexRoute.agent,
                        createProvider: () => new CodexDefaultPathLeakyProvider(),
                    },
                },
                config.configuration.paths.agentHome,
                ["test-host"],
            );
            let codexErr: unknown;
            try {
                await protectedCodex.session("agent-default-codex", { instructions: "" });
            } catch (error) {
                codexErr = error;
            }
            expect(codexErr).toBeInstanceOf(Error);
            expect((codexErr as Error).message).not.toContain(defaultCodexAuth);
            expect((codexErr as Error).message).not.toContain(defaultCodexDir);
            expect((codexErr as Error).message).toContain("[private credential source]");
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("routes all five HarnessCallbacks through ConfigModule and isolates throwing bookkeeping listeners", async () => {
        const config = await testConfigRootedAt(
            await root(),
            [...ACCOUNTS, "[harnesses.codex_cli]"].join("\n"),
        );
        const provider = await config.resolveProviderUnchecked("codex", "codex-cli/gpt-6.1-sol");
        expect(provider).toBeInstanceOf(CodexAppServerProvider);

        const baseCtx = createRootContext();
        const agentCtx = withAgentContext(baseCtx, {
            id: "agent-callbacks",
            provider: "codex",
            permissionMode: "workspace_write",
        });
        const turnEnv = (provider as CodexAppServerProvider).options.environment(agentCtx);
        const detachedEnv = (provider as CodexAppServerProvider).options.environment(baseCtx);
        const callbacks = turnEnv.callbacks!;
        expect(callbacks).toBeDefined();

        const signal = new AbortController().signal;

        // 1. requestPermission: denied by default, then routes through reviewer -> asker.
        expect(
            await callbacks.requestPermission!(
                { action: "git status", allowForSession: true },
                signal,
            ),
        ).toBe("deny");

        const permCalls: string[] = [];
        const unsubReview = config.onHarnessPermissionReview(async (_ctx, ask) => {
            permCalls.push(
                `review:${ask.agentId}:${ask.harnessId}:${ask.harnessName}:${ask.action}`,
            );
            return { outcome: "escalate" };
        });
        const unsubPerm = config.onHarnessPermission(async (_ctx, ask) => {
            permCalls.push(`ask:${ask.agentId}:${ask.harnessId}:${ask.allowForSession}`);
            return "allow_once";
        });
        expect(
            await callbacks.requestPermission!(
                { action: "git status", allowForSession: true },
                signal,
            ),
        ).toBe("allow_once");
        expect(permCalls).toEqual([
            "review:agent-callbacks:codex_cli:Codex CLI:git status",
            "ask:agent-callbacks:codex_cli:true",
        ]);
        unsubReview();
        unsubPerm();

        // 2. requestUserInput: cancelled when unregistered or detached, routed when registered.
        const samplePrompt = {
            requestId: "req-1",
            questions: [
                {
                    id: "target",
                    header: "Target",
                    question: "Which environment?",
                    options: [{ label: "Staging" }, { label: "Prod" }],
                },
            ],
        };
        expect(await callbacks.requestUserInput!(samplePrompt, signal)).toEqual({
            cancelled: true,
            answers: {},
        });
        const unsubUserInput = config.onHarnessUserInput(async (_ctx, ask) => ({
            cancelled: false,
            answers: {
                [ask.request.questions[0]!.id]: [
                    `${ask.agentId}:${ask.harnessId}:${ask.harnessName}`,
                ],
            },
        }));
        expect(await callbacks.requestUserInput!(samplePrompt, signal)).toEqual({
            cancelled: false,
            answers: { target: ["agent-callbacks:codex_cli:Codex CLI"] },
        });
        expect(await detachedEnv.callbacks!.requestUserInput!(samplePrompt, signal)).toEqual({
            cancelled: true,
            answers: {},
        });
        const aborted = new AbortController();
        aborted.abort();
        expect(await callbacks.requestUserInput!(samplePrompt, aborted.signal)).toEqual({
            cancelled: true,
            answers: {},
        });
        unsubUserInput();
        expect(await callbacks.requestUserInput!(samplePrompt, signal)).toEqual({
            cancelled: true,
            answers: {},
        });

        // 3. reportPlan: routes to listeners, ignores detached ctx, isolates throwing listeners.
        const plans: Array<{ agentId: string; harnessId: string; plan: HarnessPlanUpdate }> = [];
        const unsubThrowPlan = config.onHarnessPlan(() => {
            throw new Error("plan listener failed");
        });
        const unsubPlan = config.onHarnessPlan((agentId, harnessId, plan) => {
            plans.push({ agentId, harnessId, plan });
        });
        const planPayload: HarnessPlanUpdate = {
            turnId: "turn-1",
            entries: [{ content: "Run tests", status: "in_progress" }],
        };
        expect(() => callbacks.reportPlan!(planPayload)).not.toThrow();
        expect(() => detachedEnv.callbacks!.reportPlan!(planPayload)).not.toThrow();
        expect(plans).toEqual([
            { agentId: "agent-callbacks", harnessId: "codex_cli", plan: planPayload },
        ]);
        unsubThrowPlan();
        unsubPlan();

        // 4. onDiffUpdated: routes to listeners, isolates throwing listeners.
        const diffs: Array<{ agentId: string; harnessId: string; diff: HarnessTurnDiffUpdate }> =
            [];
        const unsubThrowDiff = config.onHarnessDiff(() => {
            throw new Error("diff listener failed");
        });
        const unsubDiff = config.onHarnessDiff((agentId, harnessId, diff) => {
            diffs.push({ agentId, harnessId, diff });
        });
        const diffPayload: HarnessTurnDiffUpdate = {
            turnId: "turn-1",
            diff: "--- a/foo.ts\n+++ b/foo.ts\n",
        };
        expect(() => callbacks.onDiffUpdated!(diffPayload)).not.toThrow();
        expect(() => detachedEnv.callbacks!.onDiffUpdated!(diffPayload)).not.toThrow();
        expect(diffs).toEqual([
            { agentId: "agent-callbacks", harnessId: "codex_cli", diff: diffPayload },
        ]);
        unsubThrowDiff();
        unsubDiff();

        // 5. onCommandsChanged: routes to listeners, isolates throwing listeners.
        const commandsReceived: Array<{
            agentId: string;
            harnessId: string;
            commands: readonly HarnessSlashCommand[];
        }> = [];
        const unsubThrowCmds = config.onHarnessCommandsChanged(() => {
            throw new Error("commands listener failed");
        });
        const unsubCmds = config.onHarnessCommandsChanged((agentId, harnessId, commands) => {
            commandsReceived.push({ agentId, harnessId, commands });
        });
        const commandsPayload: readonly HarnessSlashCommand[] = [
            {
                name: "review",
                description: "Review local changes",
                hasArguments: false,
                source: "harness",
            },
        ];
        expect(() => callbacks.onCommandsChanged!(commandsPayload)).not.toThrow();
        expect(() => detachedEnv.callbacks!.onCommandsChanged!(commandsPayload)).not.toThrow();
        expect(commandsReceived).toEqual([
            {
                agentId: "agent-callbacks",
                harnessId: "codex_cli",
                commands: commandsPayload,
            },
        ]);
        unsubThrowCmds();
        unsubCmds();
    });

    it("preserves backward compatibility when createForeignAgentProvider receives askPermission directly", async () => {
        const config = await testConfigRootedAt(
            await root(),
            ["[harnesses.goose]", 'type = "acp"', 'command = "goose"'].join("\n"),
        );
        const route = foreignAgentRoutes(config.configuration).find(
            (r) => r.harnessId === "goose",
        )!;
        const seen: string[] = [];
        const provider = createForeignAgentProvider(
            route,
            config.configuration.paths.agentHome,
            undefined,
            async (_ctx, harnessId, question) => {
                seen.push(`${harnessId}:${question.action}`);
                return "allow_for_session";
            },
        );
        expect(provider).toBeInstanceOf(AcpProvider);
        const turnEnv = (provider as AcpProvider).options.environment(createRootContext());
        expect(
            await turnEnv.callbacks!.requestPermission!(
                { action: "write file", allowForSession: true },
                new AbortController().signal,
            ),
        ).toBe("allow_for_session");
        expect(seen).toEqual(["goose:write file"]);
    });

    it("lists enabled foreign harness routes excluding happy, disabled harnesses/accounts, deduplicating to the first enabled provider, and sorting by code point", async () => {
        const dir = await root();
        const bin = join(dir, "bin");
        await mkdir(bin, { recursive: true });
        const home = join(dir, "home");
        await mkdir(join(home, ".local", "share", "opencode"), { recursive: true });
        await writeFile(
            join(home, ".local", "share", "opencode", "auth.json"),
            JSON.stringify({ openai: { type: "api", key: "k" } }),
        );
        const opencodePath = join(bin, "opencode");
        await writeFile(opencodePath, "#!/bin/sh\necho 1.0.0\n");
        await chmod(opencodePath, 0o755);

        const isolated = {
            HAPPY_AGENT_APPLICATIONS_DIRECTORY: "",
            HAPPY_AGENT_PROGRAM_DIRECTORIES: "",
            HOME: home,
            PATH: `${bin}:/usr/bin:/bin`,
        };

        const config = await testConfigRootedAt(
            dir,
            [
                "[providers]",
                "default_enable = false",
                "[providers.claude_disabled]",
                'type = "claude"',
                "enabled = false",
                "[providers.claude_default_off]",
                'type = "claude"',
                "[providers.claude_primary]",
                'type = "claude"',
                "enabled = true",
                "[providers.claude_secondary]",
                'type = "claude"',
                "enabled = true",
                "[providers.codex_off]",
                'type = "codex"',
                "enabled = false",
                "[harnesses.happy]",
                "enabled = true",
                "[harnesses.claude_code]",
                "enabled = true",
                "[harnesses.codex_cli]",
                "enabled = true",
                "[harnesses.z_acp]",
                'type = "acp"',
                'command = "z-agent"',
                "enabled = true",
                "[harnesses.aa_acp]",
                'type = "acp"',
                'name = "Alpha ACP"',
                'command = "a-agent"',
                "enabled = true",
                "[harnesses.a_z]",
                'type = "acp"',
                'command = "under-agent"',
                "enabled = true",
                "[harnesses.runtime_off_acp]",
                'type = "acp"',
                'command = "runtime-off-agent"',
                "enabled = true",
                "[harnesses.disabled_acp]",
                'type = "acp"',
                'command = "off-agent"',
                "enabled = false",
            ].join("\n"),
            { environment: isolated },
        );

        // Under default_enable = false, both `claude_default_off` and auto-detected `opencode`
        // start disabled, and runtime-disabled accounts are excluded too.
        expect(config.isProviderEnabled("claude_default_off")).toBe(false);
        expect(config.isProviderEnabled("opencode")).toBe(false);
        config.setProviderEnabled("runtime_off_acp", false);

        const routes = config.enabledForeignHarnessRoutes();
        // Deterministic code-point order: "a_z" ('_'=95) < "aa_acp" ('a'=97) < "claude_code" < "z_acp".
        expect(routes).toEqual([
            {
                id: "a_z",
                name: "a_z",
                type: "acp",
                providerId: "a_z",
            },
            {
                id: "aa_acp",
                name: "Alpha ACP",
                type: "acp",
                providerId: "aa_acp",
            },
            {
                id: "claude_code",
                name: "Claude Code",
                type: "claude-code",
                providerId: "claude_primary",
            },
            {
                id: "z_acp",
                name: "z_acp",
                type: "acp",
                providerId: "z_acp",
            },
        ]);

        // Deduplication matches createForeignProviderForRoute(harnessId) when providerId is omitted.
        const resolvedClaude = config.createForeignProviderForRoute("claude_code");
        expect(resolvedClaude?.route.providerId).toBe("claude_primary");
        // codex_cli (disabled account), opencode (default_enable=false), runtime_off_acp
        // (runtime-disabled), disabled_acp (enabled=false), and happy are all omitted.
        expect(config.createForeignProviderForRoute("codex_cli")).toBeUndefined();
        expect(config.createForeignProviderForRoute("opencode")).toBeUndefined();
        expect(config.createForeignProviderForRoute("runtime_off_acp")).toBeUndefined();
        expect(config.createForeignProviderForRoute("disabled_acp")).toBeUndefined();
    });
});
