import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfigModule } from "../../sources/config/index.js";
import { readClaudeSettingsEnvironment } from "../../sources/config/impl/readClaudeSettingsEnvironment.js";
import { readCodexModelProvider } from "../../sources/config/impl/readCodexModelProvider.js";
import { readCodexPlanType } from "../../sources/config/impl/readCodexPlanType.js";
import { Fifos, fifosExist } from "../support/fifo.js";

/**
 * Files of other tools that configuration reads on every provider it builds or probes: Claude
 * Code's `settings.json`, Codex's `config.toml`, the AWS shared credentials and config files, and
 * Codex's `auth.json`, whose plan the Ultrafast tier cache reads. Whatever a person has at those
 * paths, reading them costs no more than the file and never waits.
 */

const roots: string[] = [];
const fifos = new Fifos();

afterEach(async () => {
    await fifos.release();
    await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function temporaryRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "foreign-configuration-reads-"));
    roots.push(root);
    return root;
}

/** Every buffer `read` allocates, by size. */
async function allocations<T>(read: () => Promise<T>): Promise<{ result: T; largest: number }> {
    const sizes: number[] = [];
    const alloc = Buffer.alloc.bind(Buffer);
    const allocUnsafe = Buffer.allocUnsafe.bind(Buffer);
    const spies = [
        vi.spyOn(Buffer, "alloc").mockImplementation((size, ...rest) => {
            sizes.push(size);
            return alloc(size, ...rest);
        }),
        vi.spyOn(Buffer, "allocUnsafe").mockImplementation((size) => {
            sizes.push(size);
            return allocUnsafe(size);
        }),
    ];
    try {
        return { result: await read(), largest: Math.max(0, ...sizes) };
    } finally {
        for (const spy of spies) spy.mockRestore();
    }
}

describe("other tools' configuration files", () => {
    it.runIf(fifosExist)(
        "reads no environment from a FIFO at Claude Code's settings.json, without waiting",
        async () => {
            const root = await temporaryRoot();
            const path = await fifos.make(join(root, "settings.json"));

            await expect(readClaudeSettingsEnvironment(root)).resolves.toEqual({ path, env: {} });
        },
        5_000,
    );

    it("sizes its read of Claude Code's settings.json by the file", async () => {
        const root = await temporaryRoot();
        const path = join(root, "settings.json");
        await writeFile(path, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gw.test" } }));

        const { result, largest } = await allocations(() => readClaudeSettingsEnvironment(root));

        expect(result).toEqual({ path, env: { ANTHROPIC_BASE_URL: "https://gw.test" } });
        expect(largest).toBeLessThan(64 * 1_024);
    });

    it.runIf(fifosExist)(
        "reads no provider from a FIFO at Codex's config.toml, without waiting",
        async () => {
            const root = await temporaryRoot();
            await fifos.make(join(root, "config.toml"));

            await expect(readCodexModelProvider(root, {})).resolves.toBeNull();
        },
        5_000,
    );

    it("sizes its read of Codex's config.toml by the file", async () => {
        const root = await temporaryRoot();
        await writeFile(join(root, "config.toml"), 'openai_base_url = "https://gw.test/v1"\n');

        const { result, largest } = await allocations(() => readCodexModelProvider(root, {}));

        expect(result).toEqual({
            kind: "openai",
            baseUrl: "https://gw.test/v1",
            path: join(root, "config.toml"),
        });
        expect(largest).toBeLessThan(64 * 1_024);
    });

    it.runIf(fifosExist)(
        "finds no Bedrock credential in a FIFO at the AWS credentials file, without waiting",
        async () => {
            const root = await temporaryRoot();
            await mkdir(join(root, ".aws"), { recursive: true });
            const credentialsFile = await fifos.make(join(root, ".aws", "credentials"));
            const config = await ConfigModule.load(join(root, ".happy"), {
                environment: {
                    AWS_ACCESS_KEY_ID: "",
                    AWS_BEARER_TOKEN_BEDROCK: "",
                    AWS_CONFIG_FILE: join(root, ".aws", "config"),
                    AWS_CONTAINER_CREDENTIALS_FULL_URI: "",
                    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "",
                    AWS_ROLE_ARN: "",
                    AWS_SECRET_ACCESS_KEY: "",
                    AWS_SHARED_CREDENTIALS_FILE: credentialsFile,
                    AWS_WEB_IDENTITY_TOKEN_FILE: "",
                    HOME: root,
                },
            });

            await expect(config.probeLocalProviderCredentials("bedrock")).resolves.toBe("missing");
        },
        5_000,
    );

    it.runIf(fifosExist)(
        "names no ChatGPT plan from a FIFO at Codex's auth.json, without waiting",
        async () => {
            const root = await temporaryRoot();
            const path = await fifos.make(join(root, "auth.json"));

            await expect(readCodexPlanType(path)).resolves.toBeUndefined();
        },
        5_000,
    );

    it("names no ChatGPT plan from a Codex auth.json over its byte bound", async () => {
        const root = await temporaryRoot();
        const path = join(root, "auth.json");
        const login = { tokens: { id_token: idToken({ chatgpt_plan_type: "pro" }) } };
        await writeFile(path, JSON.stringify(login));
        await expect(readCodexPlanType(path)).resolves.toBe("pro");

        // Each "é" is two bytes, so the file holds more bytes than the 256 KiB bound while its
        // text has fewer characters than that.
        await writeFile(path, JSON.stringify({ ...login, padding: "é".repeat(200 * 1_024) }));

        await expect(readCodexPlanType(path)).resolves.toBeUndefined();
    });
});

/** An unsigned ID token carrying Codex's ChatGPT auth claims. */
function idToken(auth: Record<string, unknown>): string {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${part({ alg: "none" })}.${part({ "https://api.openai.com/auth": auth })}.signature`;
}
