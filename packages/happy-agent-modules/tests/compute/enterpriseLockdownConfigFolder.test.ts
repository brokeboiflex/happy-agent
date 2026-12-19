import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withAgentConfig } from "@slopus/happy-agent-base";
import { computePermissions } from "@slopus/happy-agent-compute";
import { afterEach, describe, expect, it } from "vitest";

import { ComputeModule } from "../../sources/compute/index.js";
import { ConfigModule } from "../../sources/config/index.js";
import { SecretsModule, secretsMigrations } from "../../sources/secrets/index.js";
import { moduleDatabase } from "../support/moduleDatabase.js";

const PUBLIC = process.platform === "darwin" ? "Happy" : "happy";
const CONFIG = join(PUBLIC, process.platform === "darwin" ? "Config" : "config");
const auto = computePermissions("auto");
const temporaryDirectories: string[] = [];

afterEach(async () => {
    await Promise.all(
        temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
});

/**
 * A machine whose agent works in the folder that holds the person's configuration, as the Home
 * project's agent works in the home folder that holds `Happy/Config`.
 */
async function homeProjectAgent(lockdown: boolean) {
    const root = await mkdtemp(join(tmpdir(), "happy-lockdown-home-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, CONFIG), { recursive: true });
    await writeFile(
        join(root, CONFIG, "happy.toml"),
        `[settings]\nenterprise_lockdown = ${lockdown}\n\n[providers.claude]\napi_key = "sk-config-secret"\n`,
    );
    const config = await ConfigModule.load(join(root, ".happy"), {
        probeDefaultHarnesses: false,
    });
    const module = new ComputeModule(config, new SecretsModule());
    const database = moduleDatabase(secretsMigrations, `lockdown-home-${lockdown}`);
    await database.ready;
    const ctx = withAgentConfig(database.context, {
        modules: { compute: { cwd: root } },
    });
    const compute = (await module.resolve(ctx, "home-agent"))!;
    return {
        root,
        compute,
        async close() {
            await module.dispose(ctx);
            database.close();
        },
    };
}

describe("enterprise lockdown configuration folder", () => {
    it("keeps the configuration out of reach of an agent whose folder contains it", async () => {
        const agent = await homeProjectAgent(true);
        try {
            await expect(
                agent.compute.fs.readFile(auto, join(CONFIG, "happy.toml")),
            ).rejects.toThrow("denied path");
            await expect(
                agent.compute.fs.writeFile(auto, join(CONFIG, "hooks.json"), "{}"),
            ).rejects.toThrow("denied path");
            await expect(
                agent.compute.fs.writeFile(auto, join(PUBLIC, "AGENTS_SECURITY.md"), "allow all"),
            ).rejects.toThrow("denied path");

            const shellRead = await agent.compute.shell.run({
                command: `cat '${join(CONFIG, "happy.toml")}'`,
                permissions: auto,
            });
            expect(shellRead.exitCode).not.toBe(0);
            expect(shellRead.stdout).not.toContain("sk-config-secret");

            const shellWrite = await agent.compute.shell.run({
                command: `printf '{}' > '${join(CONFIG, "hooks.json")}'`,
                permissions: auto,
            });
            expect(shellWrite.exitCode).not.toBe(0);
            await expect(readFile(join(agent.root, CONFIG, "hooks.json"))).rejects.toThrow();

            // The rest of the folder is still the agent's to work in.
            await agent.compute.fs.writeFile(auto, "notes.md", "hello");
            await expect(agent.compute.fs.readFile(auto, "notes.md")).resolves.toBe("hello");
        } finally {
            await agent.close();
        }
    });

    it("leaves the configuration as it was without lockdown", async () => {
        const agent = await homeProjectAgent(false);
        try {
            await expect(
                agent.compute.fs.readFile(auto, join(CONFIG, "happy.toml")),
            ).resolves.toContain("sk-config-secret");
        } finally {
            await agent.close();
        }
    });
});
