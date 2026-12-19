import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withAgentConfig } from "@slopus/happy-agent-base";
import { computePermissions } from "@slopus/happy-agent-compute";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ComputeModule } from "../../sources/compute/index.js";
import { lockdownEnvironment } from "../../sources/compute/impl/lockdownEnvironment.js";
import { ConfigModule } from "../../sources/config/index.js";
import {
    GLOBAL_SECRET_OWNER_ID,
    SecretsModule,
    secretsMigrations,
} from "../../sources/secrets/index.js";
import { moduleDatabase } from "../support/moduleDatabase.js";

const AMBIENT = "HAPPY_LOCKDOWN_AMBIENT_TOKEN";
const PROBE = `printf '%s|%s' "\${${AMBIENT}-unset}" "\${HOME:+home}"`;
const temporaryDirectories: string[] = [];

beforeEach(() => {
    process.env[AMBIENT] = "daemon-secret";
});

afterEach(async () => {
    delete process.env[AMBIENT];
    await Promise.all(
        temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
});

async function temporaryDirectory(prefix: string): Promise<string> {
    const path = await mkdtemp(join(tmpdir(), prefix));
    temporaryDirectories.push(path);
    return path;
}

async function config(lockdown: boolean): Promise<ConfigModule> {
    const root = await temporaryDirectory("happy-lockdown-config-");
    const globalPath = join(
        root,
        process.platform === "darwin" ? "Happy/Config" : "happy/config",
        "happy.toml",
    );
    await mkdir(join(globalPath, ".."), { recursive: true });
    await writeFile(globalPath, `[settings]\nenterprise_lockdown = ${lockdown}\n`);
    return await ConfigModule.load(join(root, ".happy"), {
        probeDefaultHarnesses: false,
    });
}

describe("enterprise lockdown command environment", () => {
    it("keeps only allowlisted variables", () => {
        expect(
            lockdownEnvironment({
                ANTHROPIC_API_KEY: "sk-ant",
                AWS_SECRET_ACCESS_KEY: "aws",
                GITHUB_TOKEN: "ghp",
                HOME: "/home/a",
                LC_ALL: "C",
                PATH: "/usr/bin",
                TMPDIR: "/tmp",
            }),
        ).toEqual({
            HOME: "/home/a",
            LC_ALL: "C",
            PATH: "/usr/bin",
            TMPDIR: "/tmp",
        });
    });

    it.each(["auto", "full_access"] as const)(
        "hides the daemon's variables from %s commands only under lockdown",
        async (mode) => {
            const cwd = await temporaryDirectory("happy-lockdown-cwd-");
            for (const [lockdown, expected] of [
                [false, "daemon-secret|home"],
                [true, "unset|home"],
            ] as const) {
                const module = new ComputeModule(await config(lockdown), new SecretsModule());
                const database = moduleDatabase(secretsMigrations, `lockdown-${mode}-${lockdown}`);
                await database.ready;
                const ctx = withAgentConfig(database.context, {
                    modules: { compute: { cwd } },
                });
                try {
                    const compute = await module.resolve(ctx, "lockdown-agent");
                    await expect(
                        compute!.shell.run({
                            command: PROBE,
                            permissions: computePermissions(mode),
                        }),
                    ).resolves.toMatchObject({ exitCode: 0, stdout: expected });
                } finally {
                    await module.dispose(ctx);
                    database.close();
                }
            }
        },
    );

    it("still delivers a secret the command selected", async () => {
        const cwd = await temporaryDirectory("happy-lockdown-secret-cwd-");
        const database = moduleDatabase(secretsMigrations, "lockdown-secret");
        await database.ready;
        const secrets = new SecretsModule();
        await secrets.register(database.context, GLOBAL_SECRET_OWNER_ID, {
            id: "selected",
            description: "The selected test token",
            environment: { HAPPY_SELECTED_TOKEN: "selected-value" },
        });
        await secrets.attach(
            database.context,
            GLOBAL_SECRET_OWNER_ID,
            "lockdown-agent",
            "selected",
        );
        const module = new ComputeModule(await config(true), secrets);
        const ctx = withAgentConfig(database.context, {
            modules: { compute: { cwd } },
        });
        try {
            const compute = await module.resolve(ctx, "lockdown-agent");
            await expect(
                compute!.shell.run({
                    command: `printf '%s|%s' "$HAPPY_SELECTED_TOKEN" "\${${AMBIENT}-unset}"`,
                    permissions: computePermissions("auto"),
                    secrets: ["selected"],
                }),
            ).resolves.toMatchObject({ exitCode: 0, stdout: "selected-value|unset" });
        } finally {
            await module.dispose(ctx);
            database.close();
        }
    });
});
