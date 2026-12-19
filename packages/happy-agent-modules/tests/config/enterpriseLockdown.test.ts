import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import { ConfigModule } from "../../sources/config/index.js";

const temporaryDirectories: string[] = [];
const GLOBAL = join(process.platform === "darwin" ? "Happy/Config" : "happy/config", "happy.toml");
const RUNTIME = join(".happy", "agent", "runtime.toml");

afterEach(async () => {
    await Promise.all(
        temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
});

async function temporaryRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "happy-agent-enterprise-lockdown-"));
    temporaryDirectories.push(root);
    return root;
}

async function writeLayer(root: string, relativePath: string, source: string): Promise<void> {
    const path = join(root, relativePath);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, source);
}

/** Load with the project layer read from `root`, as the daemon does from its working directory. */
async function load(root: string): Promise<ConfigModule> {
    const previousCwd = process.cwd();
    process.chdir(root);
    try {
        return await ConfigModule.load(join(root, ".happy"), {
            probeDefaultHarnesses: false,
        });
    } finally {
        process.chdir(previousCwd);
    }
}

describe("enterprise lockdown configuration", () => {
    it("is off when nothing sets it", async () => {
        const root = await temporaryRoot();
        const config = await load(root);
        expect(config.configuration.values.settings.enterpriseLockdown).toBe(false);
    });

    it("is turned on by the global happy.toml", async () => {
        const root = await temporaryRoot();
        await writeLayer(root, GLOBAL, "[settings]\nenterprise_lockdown = true\n");
        const config = await load(root);
        expect(config.configuration.values.settings.enterpriseLockdown).toBe(true);
    });

    it("ignores a repository's happy.toml turning it on", async () => {
        const root = await temporaryRoot();
        await writeLayer(root, "happy.toml", "[settings]\nenterprise_lockdown = true\n");
        const config = await load(root);
        expect(config.configuration.values.settings.enterpriseLockdown).toBe(false);
    });

    it("cannot be lifted by a repository's happy.toml or generated runtime.toml", async () => {
        const root = await temporaryRoot();
        await writeLayer(root, GLOBAL, "[settings]\nenterprise_lockdown = true\n");
        await writeLayer(root, "happy.toml", "[settings]\nenterprise_lockdown = false\n");
        await writeLayer(root, RUNTIME, "[settings]\nenterprise_lockdown = false\n");
        const config = await load(root);
        expect(config.configuration.values.settings.enterpriseLockdown).toBe(true);
    });

    it("removes every foreign harness and keeps Happy's own loop", async () => {
        const root = await temporaryRoot();
        const harnesses = [
            "[harnesses.claude_code]",
            "[harnesses.codex_cli]",
            "[harnesses.goose]",
            'type = "acp"',
            'command = "goose"',
            'args = ["acp"]',
        ];
        await writeLayer(root, GLOBAL, harnesses.join("\n"));
        const open = await load(root);
        expect(Object.keys(open.configuration.values.harnesses).sort()).toEqual([
            "claude_code",
            "codex_cli",
            "goose",
            "happy",
        ]);

        await writeLayer(
            root,
            GLOBAL,
            ["[settings]", "enterprise_lockdown = true", "", ...harnesses].join("\n"),
        );
        const locked = await load(root);
        expect(Object.keys(locked.configuration.values.harnesses)).toEqual(["happy"]);
        expect(locked.configuration.values.providers.goose).toBeUndefined();
    });

    it("keeps Tailcat and ComfyUI off and refuses turning Tailcat on", async () => {
        const root = await temporaryRoot();
        const features = [
            "[feature.tailcat]",
            "enabled = true",
            "",
            "[comfyui]",
            "enabled = true",
            'url = "http://127.0.0.1:8188"',
        ];
        await writeLayer(root, GLOBAL, features.join("\n"));
        const open = await load(root);
        expect(open.tailcatEnabled).toBe(true);
        expect(open.comfyui.enabled).toBe(true);

        await writeLayer(
            root,
            GLOBAL,
            ["[settings]", "enterprise_lockdown = true", "", ...features].join("\n"),
        );
        const locked = await load(root);
        expect(locked.tailcatEnabled).toBe(false);
        expect(locked.comfyui.enabled).toBe(false);
        await expect(locked.updateRuntimeTailcatEnabled(createRootContext(), true)).rejects.toThrow(
            "enterprise policy",
        );
        await locked.updateRuntimeTailcatEnabled(createRootContext(), false);
        expect(locked.tailcatEnabled).toBe(false);
    });
});
