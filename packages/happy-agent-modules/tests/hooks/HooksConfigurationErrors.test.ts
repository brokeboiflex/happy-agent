import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { withLogger, type Context, type LogContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import { AbortModule } from "../../sources/abort/index.js";
import { ComputeModule } from "../../sources/compute/index.js";
import { ConfigModule } from "../../sources/config/index.js";
import { HistoryModule } from "../../sources/history/index.js";
import { HooksModule } from "../../sources/hooks/index.js";
import { PresenceModule } from "../../sources/presence/index.js";
import { RunnersModule } from "../../sources/runners/index.js";
import { SecretsModule } from "../../sources/secrets/index.js";
import { UserInputModule } from "../../sources/userInput/index.js";
import { Fifos, fifosExist } from "../support/fifo.js";
import { moduleDatabase } from "../support/moduleDatabase.js";
import { resolveModuleHooks } from "../support/moduleHooks.js";

const roots: string[] = [];
const fifos = new Fifos();

afterEach(async () => {
    await fifos.release();
    await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("HooksModule configuration errors", () => {
    it("keeps the text of a broken happy.toml out of the log", async () => {
        const root = await mkdtemp(join(tmpdir(), "hooks-configuration-errors-"));
        roots.push(root);
        const config = await ConfigModule.load(join(root, ".happy"));
        const runners = new RunnersModule(config);
        const compute = new ComputeModule(config, new SecretsModule(), runners);
        const module = new HooksModule(
            config,
            compute,
            new UserInputModule(new PresenceModule(config)),
            new AbortModule(compute),
            new HistoryModule(),
        );
        // A typo right below a provider key: the TOML parser quotes the lines around it.
        const path = config.configuration.paths.globalConfigPath;
        await mkdir(dirname(path), { recursive: true });
        await writeFile(
            path,
            ["[providers.custom]", 'api_key = "sk-secret-in-the-file"', "[hooks", ""].join("\n"),
        );
        const db = moduleDatabase([], "hooks-configuration-errors-test");
        const [logCtx, lines] = capturingLog(db.context);
        const agents = { config: async () => undefined } as never;
        try {
            const hooks = await resolveModuleHooks(logCtx, module, agents);
            // An agent's session ends, which reads every hook file.
            await hooks.agentArchived?.(
                logCtx,
                { agents } as never,
                {
                    id: "agent",
                    metadata: undefined,
                } as never,
            );

            await expect.poll(() => lines.join("\n")).toContain(path);
            expect(lines.join("\n")).toContain("is not valid TOML at line 3, column 2");
            expect(lines.join("\n")).not.toContain("sk-secret-in-the-file");
        } finally {
            await module.close();
            db.close();
        }
    });
});

describe("HooksModule hook files", () => {
    it.runIf(fifosExist)(
        "refuses a FIFO at hooks.json without waiting for a writer",
        async () => {
            const { config, readHooks } = await hooksWorld();
            const path = config.configuration.paths.hooksConfigPath;
            await mkdir(dirname(path), { recursive: true });
            await fifos.make(path);

            await readHooks(`Hooks in ${path} were skipped: it is not a regular file.`);
        },
        5_000,
    );

    it("refuses a hooks.json over the bound without reading it", async () => {
        const { config, readHooks } = await hooksWorld();
        const path = config.configuration.paths.hooksConfigPath;
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, JSON.stringify({ hooks: {}, padding: "x".repeat(2 * 1_048_576) }));

        await readHooks(`Hooks in ${path} were skipped: it is larger than the 1048576-byte limit.`);
    });
});

/**
 * A hooks module over a fresh installation, and a way to make it read every hook file, as an
 * agent's session ending does, until it logs `expected`.
 */
async function hooksWorld(): Promise<{
    readonly config: ConfigModule;
    readonly readHooks: (expected: string) => Promise<void>;
}> {
    const root = await mkdtemp(join(tmpdir(), "hooks-files-"));
    roots.push(root);
    const config = await ConfigModule.load(join(root, ".happy"));
    const compute = new ComputeModule(config, new SecretsModule(), new RunnersModule(config));
    const module = new HooksModule(
        config,
        compute,
        new UserInputModule(new PresenceModule(config)),
        new AbortModule(compute),
        new HistoryModule(),
    );
    return {
        config,
        readHooks: async (expected) => {
            const db = moduleDatabase([], "hooks-files-test");
            const [logCtx, lines] = capturingLog(db.context);
            const agents = { config: async () => undefined } as never;
            try {
                const hooks = await resolveModuleHooks(logCtx, module, agents);
                // The session's end is told to its hooks in the background, which read every file.
                await hooks.agentArchived?.(
                    logCtx,
                    { agents } as never,
                    { id: "agent", metadata: undefined } as never,
                );
                await expect.poll(() => lines.join("\n"), { timeout: 3_000 }).toContain(expected);
            } finally {
                await module.close();
                db.close();
            }
        },
    };
}

/** A context whose log records are kept, each as everything a logger could write from it. */
function capturingLog(base: Context): [Context, string[]] {
    const lines: string[] = [];
    const record = (context: LogContext, ...args: unknown[]) => {
        lines.push([written(context), ...args.map((arg) => written(arg))].join(" "));
    };
    return [
        withLogger(base, {
            trace: record,
            debug: record,
            info: record,
            warn: record,
            error: record,
            fatal: record,
        }),
        lines,
    ];
}

/** A value as a logger could write it: an error with its stack, own fields, and causes. */
function written(value: unknown, depth = 0): string {
    if (value instanceof Error) {
        return [
            value.stack ?? "",
            value.message,
            JSON.stringify({ ...value }),
            depth < 8 ? written(value.cause, depth + 1) : "",
        ].join("\n");
    }
    if (typeof value === "string") return value;
    try {
        return JSON.stringify(value) ?? String(value);
    } catch {
        return String(value);
    }
}
