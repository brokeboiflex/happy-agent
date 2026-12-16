import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";

import type { HarnessTurnCheckpointInfo } from "@/core/HarnessPorts.js";
import type { SessionMessage } from "@/core/SessionContext.js";

/** Default bounded retention cap for checkpoints kept in one foreign session ledger. */
export const MAX_LEDGER_CHECKPOINTS = 200;

/** Runtime schema for one persisted per-turn checkpoint inside a foreign harness session. */
export const foreignTurnCheckpointSchema = Type.Object(
    {
        nativeSessionId: Type.String({ minLength: 1 }),
        cwd: Type.String(),
        consumed: Type.Integer({ minimum: 0 }),
        fingerprint: Type.String(),
        nativeUserMessageId: Type.Optional(Type.String()),
        nativeTurnEndId: Type.Optional(Type.String()),
        forkedFromSessionId: Type.Optional(Type.String()),
        recordedAt: Type.Number(),
    },
    { additionalProperties: false },
);

/** One persisted per-turn checkpoint inside a foreign harness session. */
export type ForeignTurnCheckpoint = Readonly<Static<typeof foreignTurnCheckpointSchema>>;

/** Runtime schema for the v2 foreign session ledger stored on disk. */
export const foreignSessionLedgerRecordSchema = Type.Object(
    {
        version: Type.Literal(2),
        activeSessionId: Type.String({ minLength: 1 }),
        cwd: Type.String(),
        forkedFromSessionId: Type.Optional(Type.String()),
        checkpoints: Type.Array(foreignTurnCheckpointSchema),
        activeIndex: Type.Integer({ minimum: -1 }),
    },
    { additionalProperties: false },
);

/** Complete v2 persisted ledger state for one Happy conversation's foreign harness session. */
export type ForeignSessionLedgerRecord = Readonly<
    Omit<Static<typeof foreignSessionLedgerRecordSchema>, "checkpoints"> & {
        readonly checkpoints: readonly ForeignTurnCheckpoint[];
    }
>;

/** Legacy v1 ACP session record shape (`acpSessionStore.ts`), upgraded in memory on read. */
const legacyAcpSessionRecordSchema = Type.Object({
    acpSessionId: Type.String({ minLength: 1 }),
    cwd: Type.String(),
    consumed: Type.Integer({ minimum: 0 }),
    fingerprint: Type.String(),
});

/** Input accepted by `ForeignSessionLedger.recordTurn()`. */
export interface ForeignTurnCheckpointInput {
    readonly nativeSessionId: string;
    readonly cwd: string;
    readonly consumed: number;
    readonly fingerprint: string;
    readonly nativeUserMessageId?: string;
    readonly nativeTurnEndId?: string;
    readonly recordedAt?: number;
    readonly forkedFromSessionId?: string;
}

/** One matched checkpoint together with its index in the ledger. */
export interface ForeignCheckpointMatch {
    readonly index: number;
    readonly checkpoint: ForeignTurnCheckpoint;
}

export interface ForeignSessionLedgerOptions {
    /** Maximum number of checkpoints retained; oldest entries are pruned beyond this cap. */
    readonly maxCheckpoints?: number;
}

/** Disk location for one Happy conversation's foreign session ledger. */
export function foreignSessionLedgerPath(stateDirectory: string, id: string): string {
    return join(stateDirectory, "sessions", `${encodeURIComponent(id)}.json`);
}

/**
 * Identity of a transcript prefix as far as a foreign harness is concerned: what people and
 * agents said. Assistant and tool records are deliberately left out — their canonical form is
 * re-derived by Agent Base, while the words that entered the conversation never change.
 *
 * Matches `acpTranscriptFingerprint` byte-for-byte so upgraded v1 records continue seamlessly.
 */
export function transcriptFingerprint(messages: readonly SessionMessage[]): string {
    const hash = createHash("sha256");
    hash.update(String(messages.length));
    for (const message of messages) {
        hash.update(`\u0000${message.role}`);
        if (message.role !== "user" && message.role !== "agent") continue;
        for (const block of message.content) {
            if (block.type === "text") hash.update(block.text);
        }
    }
    return hash.digest("hex");
}

function parseLedgerRecord(raw: unknown): ForeignSessionLedgerRecord | undefined {
    if (Value.Check(foreignSessionLedgerRecordSchema, raw)) {
        if (raw.activeIndex >= raw.checkpoints.length) return undefined;
        if (raw.checkpoints.length === 0 && raw.activeIndex !== -1) return undefined;
        return raw;
    }
    if (Value.Check(legacyAcpSessionRecordSchema, raw)) {
        return {
            version: 2,
            activeSessionId: raw.acpSessionId,
            cwd: raw.cwd,
            checkpoints: [
                {
                    nativeSessionId: raw.acpSessionId,
                    cwd: raw.cwd,
                    consumed: raw.consumed,
                    fingerprint: raw.fingerprint,
                    recordedAt: 0,
                },
            ],
            activeIndex: 0,
        };
    }
    return undefined;
}

function toCheckpointInfo(checkpoint: ForeignTurnCheckpoint): HarnessTurnCheckpointInfo {
    return {
        nativeSessionId: checkpoint.nativeSessionId,
        ...(checkpoint.nativeUserMessageId === undefined
            ? {}
            : { nativeUserMessageId: checkpoint.nativeUserMessageId }),
        ...(checkpoint.nativeTurnEndId === undefined
            ? {}
            : { nativeTurnEndId: checkpoint.nativeTurnEndId }),
        consumed: checkpoint.consumed,
        fingerprint: checkpoint.fingerprint,
        ...(checkpoint.forkedFromSessionId === undefined
            ? {}
            : { forkedFromSessionId: checkpoint.forkedFromSessionId }),
    };
}

/**
 * Per-turn checkpoint ledger linking a Happy conversation to its foreign harness session.
 *
 * Persists atomically in format v2 under `<stateDirectory>/sessions/<encodeURIComponent(id)>.json`
 * and transparently upgrades legacy v1 `{ acpSessionId, cwd, consumed, fingerprint }` records in
 * memory on read. Supports non-destructive index rewind, per-checkpoint fork provenance, bounded
 * checkpoint retention, commit-after-persist atomicity, and tombstone-safe clearing.
 */
export class ForeignSessionLedger {
    readonly #stateDirectory: string;
    readonly #id: string;
    readonly #maxCheckpoints: number;
    #record: ForeignSessionLedgerRecord | undefined;

    constructor(stateDirectory: string, id: string, options?: ForeignSessionLedgerOptions) {
        const maxCheckpoints = options?.maxCheckpoints ?? MAX_LEDGER_CHECKPOINTS;
        if (!Number.isInteger(maxCheckpoints) || maxCheckpoints < 1) {
            throw new RangeError(
                `ForeignSessionLedger maxCheckpoints must be a positive integer, got ${String(maxCheckpoints)}.`,
            );
        }
        this.#stateDirectory = stateDirectory;
        this.#id = id;
        this.#maxCheckpoints = maxCheckpoints;
    }

    /** Full path to this conversation's persisted ledger file. */
    get path(): string {
        return foreignSessionLedgerPath(this.#stateDirectory, this.#id);
    }

    /** Current in-memory ledger snapshot, or `undefined` when empty/cleared. */
    snapshot(): ForeignSessionLedgerRecord | undefined {
        return this.#record;
    }

    /** Load and validate the persisted ledger from disk, upgrading legacy v1 records in memory. */
    async load(): Promise<ForeignSessionLedgerRecord | undefined> {
        try {
            const text = await readFile(this.path, "utf8");
            const parsed = parseLedgerRecord(JSON.parse(text) as unknown);
            this.#record = parsed;
            return parsed;
        } catch {
            this.#record = undefined;
            return undefined;
        }
    }

    /**
     * Record a completed turn checkpoint, pruning rewound tail entries and capping retention.
     * When `persist !== false`, writes atomically to disk before updating in-memory state.
     */
    async recordTurn(
        input: ForeignTurnCheckpointInput,
        options?: { readonly persist?: boolean },
    ): Promise<ForeignTurnCheckpoint> {
        const existing = this.#record;
        const activeCheckpoint =
            existing !== undefined && existing.activeIndex >= 0
                ? existing.checkpoints[existing.activeIndex]
                : undefined;

        const forkedFromSessionId =
            input.forkedFromSessionId !== undefined
                ? input.forkedFromSessionId
                : activeCheckpoint?.nativeSessionId === input.nativeSessionId
                  ? activeCheckpoint.forkedFromSessionId
                  : undefined;

        const checkpoint: ForeignTurnCheckpoint = {
            nativeSessionId: input.nativeSessionId,
            cwd: input.cwd,
            consumed: input.consumed,
            fingerprint: input.fingerprint,
            ...(input.nativeUserMessageId === undefined
                ? {}
                : { nativeUserMessageId: input.nativeUserMessageId }),
            ...(input.nativeTurnEndId === undefined
                ? {}
                : { nativeTurnEndId: input.nativeTurnEndId }),
            ...(forkedFromSessionId === undefined ? {} : { forkedFromSessionId }),
            recordedAt: input.recordedAt ?? Date.now(),
        };
        if (!Value.Check(foreignTurnCheckpointSchema, checkpoint)) {
            throw new RangeError(
                `Invalid foreign turn checkpoint for session "${input.nativeSessionId}".`,
            );
        }

        const base =
            existing === undefined || existing.activeIndex < 0
                ? []
                : existing.checkpoints.slice(0, existing.activeIndex + 1);
        let next = [...base, checkpoint];
        if (next.length > this.#maxCheckpoints) {
            next = next.slice(next.length - this.#maxCheckpoints);
        }

        const nextRecord: ForeignSessionLedgerRecord = {
            version: 2,
            activeSessionId: checkpoint.nativeSessionId,
            cwd: checkpoint.cwd,
            ...(forkedFromSessionId === undefined ? {} : { forkedFromSessionId }),
            checkpoints: next,
            activeIndex: next.length - 1,
        };

        if (options?.persist !== false) {
            await this.#writeRecord(nextRecord);
        }
        this.#record = nextRecord;
        return checkpoint;
    }

    /** Persist the current in-memory ledger atomically to disk. */
    async save(): Promise<void> {
        if (this.#record === undefined) return;
        await this.#writeRecord(this.#record);
    }

    /** The active checkpoint at `activeIndex`, or `undefined` if empty or rewound before turn 0. */
    latest(): ForeignTurnCheckpoint | undefined {
        if (this.#record === undefined || this.#record.activeIndex < 0) return undefined;
        return this.#record.checkpoints[this.#record.activeIndex];
    }

    /** Active lineage checkpoints (`0..activeIndex`). */
    checkpoints(): readonly ForeignTurnCheckpoint[] {
        if (this.#record === undefined || this.#record.activeIndex < 0) return [];
        return this.#record.checkpoints.slice(0, this.#record.activeIndex + 1);
    }

    /** All retained checkpoints, including any soft-rewound tail past `activeIndex`. */
    allCheckpoints(): readonly ForeignTurnCheckpoint[] {
        return this.#record?.checkpoints ?? [];
    }

    /** Active checkpoint projected to the closed `HarnessTurnCheckpointInfo` contract. */
    latestCheckpointInfo(): HarnessTurnCheckpointInfo | undefined {
        const current = this.latest();
        return current === undefined ? undefined : toCheckpointInfo(current);
    }

    /** Active lineage checkpoints projected to `HarnessTurnCheckpointInfo` with per-checkpoint provenance. */
    checkpointInfos(): readonly HarnessTurnCheckpointInfo[] {
        return this.checkpoints().map((checkpoint) => toCheckpointInfo(checkpoint));
    }

    /**
     * Find the most recent checkpoint with the given `consumed` input count.
     * Searches active lineage (`0..activeIndex`) by default; pass `{ includeRewound: true }` to
     * also inspect soft-rewound checkpoints.
     */
    findByConsumed(
        consumed: number,
        options?: { readonly includeRewound?: boolean },
    ): ForeignCheckpointMatch | undefined {
        if (this.#record === undefined) return undefined;
        const limit = options?.includeRewound
            ? this.#record.checkpoints.length - 1
            : this.#record.activeIndex;
        for (let index = limit; index >= 0; index--) {
            const checkpoint = this.#record.checkpoints[index];
            if (checkpoint !== undefined && checkpoint.consumed === consumed) {
                return { index, checkpoint };
            }
        }
        return undefined;
    }

    /**
     * Find the most recent checkpoint matching either `nativeTurnEndId` or `nativeUserMessageId`.
     * Searches active lineage (`0..activeIndex`) by default; pass `{ includeRewound: true }` to
     * also inspect soft-rewound checkpoints.
     */
    findByNativeId(
        nativeId: string,
        options?: { readonly includeRewound?: boolean },
    ): ForeignCheckpointMatch | undefined {
        if (this.#record === undefined) return undefined;
        const limit = options?.includeRewound
            ? this.#record.checkpoints.length - 1
            : this.#record.activeIndex;
        for (let index = limit; index >= 0; index--) {
            const checkpoint = this.#record.checkpoints[index];
            if (
                checkpoint !== undefined &&
                (checkpoint.nativeTurnEndId === nativeId ||
                    checkpoint.nativeUserMessageId === nativeId)
            ) {
                return { index, checkpoint };
            }
        }
        return undefined;
    }

    /**
     * Move `activeIndex` to `index` (`-1` rewinds before the first checkpoint; `0..length-1`
     * selects a retained checkpoint and restores its `activeSessionId`, `cwd`, and
     * `forkedFromSessionId`). Persists atomically before mutating in-memory state unless
     * `persist: false`.
     */
    async rewindToIndex(
        index: number,
        options?: { readonly persist?: boolean },
    ): Promise<ForeignTurnCheckpoint | undefined> {
        if (
            this.#record === undefined ||
            !Number.isInteger(index) ||
            index < -1 ||
            index >= this.#record.checkpoints.length
        ) {
            throw new RangeError(
                `Checkpoint index ${String(index)} is out of bounds for ledger length ${String(this.#record?.checkpoints.length ?? 0)}.`,
            );
        }

        const existing = this.#record;
        if (index === -1) {
            const nextRecord: ForeignSessionLedgerRecord = {
                version: 2,
                activeSessionId: existing.activeSessionId,
                cwd: existing.cwd,
                checkpoints: existing.checkpoints,
                activeIndex: -1,
            };
            if (options?.persist !== false) {
                await this.#writeRecord(nextRecord);
            }
            this.#record = nextRecord;
            return undefined;
        }

        const target = existing.checkpoints[index]!;
        const nextRecord: ForeignSessionLedgerRecord = {
            version: 2,
            activeSessionId: target.nativeSessionId,
            cwd: target.cwd,
            ...(target.forkedFromSessionId === undefined
                ? {}
                : { forkedFromSessionId: target.forkedFromSessionId }),
            checkpoints: existing.checkpoints,
            activeIndex: index,
        };
        if (options?.persist !== false) {
            await this.#writeRecord(nextRecord);
        }
        this.#record = nextRecord;
        return target;
    }

    /**
     * Forget the persisted foreign session so a later process cannot continue a replaced session.
     * Falls back to overwriting the file with a `"{}"` tombstone when unlinking fails, and clears
     * in-memory state only once disk invalidation succeeds.
     */
    async clear(ctx?: Context): Promise<void> {
        const target = this.path;
        try {
            await rm(target, { force: true });
        } catch (error) {
            if ((error as { code?: string } | undefined)?.code !== "ENOENT") {
                ctx?.log.warn(
                    "Could not remove replaced foreign session ledger; writing tombstone.",
                    { id: this.#id, path: target },
                    error,
                );
                try {
                    await writeFile(target, "{}", { mode: 0o600 });
                } catch (tombstoneError) {
                    throw new Error(
                        `Failed to clear or invalidate foreign session ledger for ${this.#id}: ${String(tombstoneError)}`,
                        { cause: error },
                    );
                }
            }
        }
        this.#record = undefined;
    }

    async #writeRecord(record: ForeignSessionLedgerRecord): Promise<void> {
        const target = this.path;
        await mkdir(join(this.#stateDirectory, "sessions"), { recursive: true, mode: 0o700 });
        const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
        try {
            await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
            await rename(temporary, target);
        } catch (error) {
            await rm(temporary, { force: true }).catch(() => undefined);
            throw error;
        }
    }
}
