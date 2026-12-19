import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { createHostCompute } from "@slopus/happy-agent-compute";
import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfigModule } from "../../sources/config/index.js";
import { Fifos } from "../support/fifo.js";

const roots: string[] = [];
const fifos = new Fifos();
const execFile = promisify(execFileCallback);
/** Windows has no FIFOs. */
const posix = process.platform !== "win32";
const configHome = process.platform === "darwin" ? ["Happy", "Config"] : ["happy", "config"];

afterEach(async () => {
    await fifos.release();
    await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function temporaryRoot(): Promise<string> {
    // The real path, since the project file is found from the working directory, which is one.
    const root = await realpath(await mkdtemp(join(tmpdir(), "config-file-reads-")));
    roots.push(root);
    return root;
}

async function put(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
}

/** A typo right below a provider key: the TOML parser quotes the lines around its mistake. */
const keyAboveTypo = [
    "[providers.custom]",
    'api_key = "sk-secret-in-the-file"',
    "[settings",
    "",
].join("\n");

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
    return typeof value === "string" ? value : String(value);
}

describe("configuration file reads", () => {
    it.each([
        ["the user's happy.toml", (root: string) => join(root, ...configHome, "happy.toml")],
        ["runtime.toml", (root: string) => join(root, ".happy", "agent", "runtime.toml")],
        ["the project's happy.toml", (root: string) => join(root, "project", "happy.toml")],
    ])(
        "keeps the text of %s out of the error that stops the daemon starting",
        async (_name, file) => {
            const root = await temporaryRoot();
            const path = file(root);
            await put(path, keyAboveTypo);
            await mkdir(join(root, "project"), { recursive: true });
            const previous = process.cwd();
            process.chdir(join(root, "project"));
            let failure: unknown;
            try {
                failure = await ConfigModule.load(join(root, ".happy")).catch(
                    (error: unknown) => error,
                );
            } finally {
                process.chdir(previous);
            }

            expect(failure).toBeInstanceOf(Error);
            expect((failure as Error).message).toBe(
                `Could not read Happy Agent configuration '${path}'. It is not valid TOML at line 3, column 2.`,
            );
            expect(written(failure)).not.toContain("sk-secret-in-the-file");
        },
    );

    it("keeps the text of a project's happy.toml out of the network policy its commands get", async () => {
        const root = await temporaryRoot();
        const config = await ConfigModule.load(join(root, ".happy"));
        const project = join(root, "project");
        await put(join(project, "happy.toml"), keyAboveTypo);

        const failure = await config.networkPolicy(project).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe(
            `Could not read Happy Agent configuration '${join(project, "happy.toml")}'. It is not valid TOML at line 3, column 2.`,
        );
        expect(written(failure)).not.toContain("sk-secret-in-the-file");
    });

    it("still says which setting is wrong in a file that parses", async () => {
        const root = await temporaryRoot();
        const path = join(root, ...configHome, "happy.toml");
        await put(path, '[settings]\nshow_usage = "yes"\n');

        await expect(ConfigModule.load(join(root, ".happy"))).rejects.toThrow(
            `Could not read Happy Agent configuration '${path}'. settings contains an invalid value.`,
        );
    });

    it("refuses at start an mcp.toml with other tables, as every later read does", async () => {
        const root = await temporaryRoot();
        const path = join(root, ...configHome, "mcp.toml");
        const servers = '[mcp_servers.docs]\ncommand = "docs"\nenabled = false\n';
        const withSettings = `[settings]\nshow_usage = true\n${servers}`;
        // A later read: MCP's reload, configure_mcp_server, or a sync.
        await put(path, servers);
        const config = await ConfigModule.load(join(root, ".happy"));
        await put(path, withSettings);
        const later = await config.readMcpServers().catch((error: unknown) => error);

        const atStart = await ConfigModule.load(join(root, ".happy")).catch(
            (error: unknown) => error,
        );

        const expected = `Happy Agent's MCP settings file ${path} is invalid.`;
        expect((later as Error).message).toBe(expected);
        expect(atStart).toBeInstanceOf(Error);
        expect((atStart as Error).message).toBe(expected);
    });

    it.runIf(posix)(
        "refuses a FIFO at a folder's mcp.toml without waiting for a writer",
        async () => {
            const root = await temporaryRoot();
            const config = await ConfigModule.load(join(root, ".happy"));
            const folder = join(root, "folder");
            await mkdir(folder, { recursive: true });
            // Opening a FIFO for reading waits for a writer that never comes.
            await execFile("mkfifo", [join(folder, "mcp.toml")]);

            const failure = await config
                .readWorkspaceMcpServers(folder)
                .catch((error: unknown) => error);

            expect(failure).toBeInstanceOf(Error);
            expect((failure as Error).message).toBe(
                `The folder's MCP settings file ${join(folder, "mcp.toml")} could not be read.`,
            );
        },
        5_000,
    );

    it.runIf(posix)(
        "refuses a FIFO at the user's happy.toml without waiting for a writer",
        async () => {
            const root = await temporaryRoot();
            const path = join(root, ...configHome, "happy.toml");
            await mkdir(dirname(path), { recursive: true });
            await execFile("mkfifo", [path]);

            await expect(ConfigModule.load(join(root, ".happy"))).rejects.toThrow(
                `Could not read Happy Agent configuration '${path}'. It is not a regular file.`,
            );
        },
        5_000,
    );

    it("sizes its reads by the files rather than by their bound", async () => {
        const root = await temporaryRoot();
        await put(join(root, ...configHome, "happy.toml"), "[settings]\nshow_usage = true\n");
        await put(join(root, ...configHome, "mcp.toml"), '[mcp_servers.docs]\ncommand = "d"\n');
        const sizes: number[] = [];
        const allocUnsafe = Buffer.allocUnsafe.bind(Buffer);
        const spy = vi.spyOn(Buffer, "allocUnsafe").mockImplementation((size) => {
            sizes.push(size);
            return allocUnsafe(size);
        });
        let config: ConfigModule;
        try {
            config = await ConfigModule.load(join(root, ".happy"));
            await config.readMcpServers();
            await config.networkPolicy(root);
        } finally {
            spy.mockRestore();
        }

        expect(Math.max(0, ...sizes)).toBeLessThan(64 * 1_024);
        expect(Object.keys(config.mcpServers)).toEqual(["docs"]);
    });
    it.runIf(posix)(
        "refuses a FIFO at a runner folder's mcp.toml without waiting for a writer",
        async () => {
            const root = await temporaryRoot();
            const config = await ConfigModule.load(join(root, ".happy"));
            const folder = join(root, "folder");
            await mkdir(folder, { recursive: true });
            const path = await fifos.make(join(folder, "mcp.toml"));
            // A runner's files are read through its machine, as a host compute reads them there.
            const machineCtx = createRootContext().named("runner-machine");
            const machine = createHostCompute({ ctx: machineCtx, cwd: folder, home: root });
            try {
                const failure = await config
                    .readWorkspaceMcpServers(folder, machine)
                    .catch((error: unknown) => error);

                expect(failure).toBeInstanceOf(Error);
                expect((failure as Error).message).toBe(
                    `The folder's MCP settings file ${path} could not be read.`,
                );
            } finally {
                await machine.dispose(machineCtx);
            }
        },
        5_000,
    );

    it.each([
        ["one byte that is not UTF-8", Buffer.from([0xe9])],
        // Under the bound, but three times larger once each byte is replaced.
        ["400 KB that is not UTF-8", Buffer.alloc(400 * 1_024, 0xff)],
    ])(
        "refuses a happy.toml holding %s rather than reading replacement characters",
        async (_name, bytes) => {
            const root = await temporaryRoot();
            const path = join(root, ...configHome, "happy.toml");
            await mkdir(dirname(path), { recursive: true });
            await writeFile(
                path,
                Buffer.concat([
                    Buffer.from("[settings]\nshow_usage = true\n# "),
                    bytes,
                    Buffer.from("\n"),
                ]),
            );

            await expect(ConfigModule.load(join(root, ".happy"))).rejects.toThrow(
                `Could not read Happy Agent configuration '${path}'. It is not valid UTF-8 text.`,
            );
        },
    );

    it("refuses a runner folder's mcp.toml that is not UTF-8 text", async () => {
        const root = await temporaryRoot();
        const config = await ConfigModule.load(join(root, ".happy"));
        const folder = join(root, "folder");
        const path = join(folder, "mcp.toml");
        await mkdir(folder, { recursive: true });
        await writeFile(
            path,
            Buffer.concat([
                Buffer.from('[mcp_servers.docs]\ncommand = "docs"\n# caf'),
                Buffer.from([0xe9]),
                Buffer.from("\n"),
            ]),
        );
        const machineCtx = createRootContext().named("runner-machine");
        const machine = createHostCompute({ ctx: machineCtx, cwd: folder, home: root });
        try {
            await expect(config.readWorkspaceMcpServers(folder, machine)).rejects.toThrow(
                `The folder's MCP settings file ${path} is invalid.`,
            );
        } finally {
            await machine.dispose(machineCtx);
        }
    });
});
