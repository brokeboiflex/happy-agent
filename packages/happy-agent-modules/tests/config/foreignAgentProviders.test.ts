import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { AcpProvider } from "@slopus/happy-providers";
import { afterEach, describe, expect, it } from "vitest";

import {
    foreignAgentRoutes,
    foreignAgentStart,
} from "../../sources/config/impl/createForeignAgentProvider.js";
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
        expect(claude).toBeInstanceOf(AcpProvider);
        expect((claude as AcpProvider).options.stateDirectory).toContain(
            join("foreign-agents", "claude_code", "claude_alex_acme"),
        );
        const native = await config.resolveProviderUnchecked(
            "claude_alex_acme",
            "anthropic/opus-5-5",
        );
        expect(native).not.toBeInstanceOf(AcpProvider);

        const all = foreignAgentRoutes(config.configuration);
        const route = (harness: string, provider: string) =>
            all.find((r) => r.harnessId === harness && r.providerId === provider)!;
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
});
