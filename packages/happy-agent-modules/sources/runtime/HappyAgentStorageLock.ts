import { randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";

import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { AgentStorageLock } from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";

import { recordedProcessState } from "./recordedProcess.js";

const lockRecordSchema = Type.Object(
    {
        pid: Type.Integer({ minimum: 1 }),
        token: Type.String({ minLength: 1, maxLength: 128 }),
    },
    { additionalProperties: false },
);
type LockRecord = Static<typeof lockRecordSchema>;

/** Acquire the single-owner process lock required by AgentStorage. */
export async function acquireHappyAgentStorageLock(
    ctx: Context,
    path: string,
): Promise<AgentStorageLock> {
    const record: LockRecord = { pid: process.pid, token: randomUUID() };
    const handle = await createLockFile(ctx, path, record);
    return new FileAgentStorageLock(path, handle, record.token);
}

class FileAgentStorageLock implements AgentStorageLock {
    readonly #path: string;
    readonly #handle: FileHandle;
    readonly #token: string;
    #released = false;

    constructor(path: string, handle: FileHandle, token: string) {
        this.#path = path;
        this.#handle = handle;
        this.#token = token;
    }

    async release(_ctx: Context): Promise<void> {
        if (this.#released) return;
        this.#released = true;
        try {
            const current = await readLockRecord(this.#path);
            if (current?.record.token === this.#token) await unlink(this.#path);
        } finally {
            await this.#handle.close();
        }
    }
}

async function createLockFile(ctx: Context, path: string, record: LockRecord): Promise<FileHandle> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            const handle = await open(path, "wx", 0o600);
            try {
                await handle.writeFile(JSON.stringify(record), "utf8");
                await handle.sync();
                return handle;
            } catch (error) {
                await handle.close();
                await unlink(path).catch(() => undefined);
                throw error;
            }
        } catch (error) {
            if (!isAlreadyExists(error)) throw error;
            const owner = await readLockRecord(path);
            if (owner !== undefined) {
                // A daemon that stopped uncleanly leaves its lock behind, and the system may since
                // have given its process ID to an unrelated program.
                const state = await recordedProcessState(owner.record.pid, owner.writtenAtMs);
                if (state === "running" || state === "unknown") {
                    throw new Error(
                        `The Happy agent store is already owned by process ${String(owner.record.pid)}.`,
                    );
                }
                ctx.log.warn(
                    state === "reused"
                        ? `Removed the stale store lock ${path}: process ${String(owner.record.pid)} started after it was written, so it is not Happy Agent.`
                        : `Removed the stale store lock ${path}: process ${String(owner.record.pid)} is no longer running.`,
                );
            }
            await unlink(path).catch((unlinkError: unknown) => {
                if (!isMissing(unlinkError)) throw unlinkError;
            });
        }
    }
    throw new Error("The Happy agent store lock could not be acquired.");
}

/** The lock's owner, and when that owner wrote it. */
async function readLockRecord(
    path: string,
): Promise<{ record: LockRecord; writtenAtMs: number } | undefined> {
    let handle: FileHandle;
    try {
        handle = await open(path, "r");
    } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
    }
    try {
        const [text, stats] = await Promise.all([handle.readFile("utf8"), handle.stat()]);
        const parsed: unknown = JSON.parse(text);
        return Value.Check(lockRecordSchema, parsed)
            ? { record: parsed, writtenAtMs: stats.mtimeMs }
            : undefined;
    } catch (error) {
        if (error instanceof SyntaxError) return undefined;
        throw error;
    } finally {
        await handle.close();
    }
}

function isAlreadyExists(error: unknown): boolean {
    return error instanceof Error && "code" in error && error.code === "EEXIST";
}

function isMissing(error: unknown): boolean {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
}
