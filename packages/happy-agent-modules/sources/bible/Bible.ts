import { Type, type Static } from "@sinclair/typebox";
import { defineMeshRpcMethod } from "../mesh/index.js";

/** The largest file the Bible commits, the same bound the daemon's file routes keep. */
export const BIBLE_MAX_FILE_BYTES = 50 * 1024 * 1024;
/** At most this many files left out for their size are named in the status. */
export const BIBLE_MAX_SKIPPED = 100;

/**
 * Where the Bible on this machine stands.
 *
 * - `disconnected` — this machine has no Bible repository.
 * - `cloning` — the first copy is being made.
 * - `syncing` — committing, fetching, rebasing, or pushing.
 * - `synced` — the last pass finished and nothing was owed.
 * - `merging` — this machine's changes and the repository's conflict; an agent is merging them.
 * - `failed` — the last pass stopped; `error` says why. It is tried again on its own.
 */
export const bibleStateSchema = Type.Union([
    Type.Literal("disconnected"),
    Type.Literal("cloning"),
    Type.Literal("syncing"),
    Type.Literal("synced"),
    Type.Literal("merging"),
    Type.Literal("failed"),
]);
export type BibleState = Static<typeof bibleStateSchema>;

export const bibleSkippedFileSchema = Type.Object({
    /** Relative to the Bible folder, `/`-separated. */
    path: Type.String({ minLength: 1, maxLength: 4096 }),
    size: Type.Integer({ minimum: 0 }),
});
export type BibleSkippedFile = Static<typeof bibleSkippedFileSchema>;

export const bibleStatusSchema = Type.Object({
    remote: Type.Union([Type.String(), Type.Null()]),
    /** The Bible folder on this machine, absolute. */
    path: Type.String(),
    state: bibleStateSchema,
    /** The commit this machine's copy is at, or `null` before it has one. */
    head: Type.Union([Type.String(), Type.Null()]),
    /** When a pass last finished with nothing owed, epoch milliseconds. */
    syncedAt: Type.Union([Type.Integer(), Type.Null()]),
    error: Type.Union([Type.String(), Type.Null()]),
    /** The task whose agent is merging a conflict, while `state` is `merging`. */
    mergeTaskId: Type.Union([Type.String(), Type.Null()]),
    /** Files over 50 MB that are kept out of the repository. */
    skipped: Type.Array(bibleSkippedFileSchema, { maxItems: BIBLE_MAX_SKIPPED }),
    updatedAt: Type.Integer(),
});
export type BibleStatus = Static<typeof bibleStatusSchema>;

/**
 * A node pushed to the Bible: fetch now rather than at the next tick. Only a hint; a node that
 * misses it fetches on its own schedule. A node whose Bible is another repository ignores it.
 */
export const bibleChangedMethod = defineMeshRpcMethod({
    name: "bible.changed",
    access: "link",
    params: Type.Object({ remote: Type.String({ minLength: 1, maxLength: 2048 }) }),
    result: Type.Object({ accepted: Type.Boolean() }),
});
