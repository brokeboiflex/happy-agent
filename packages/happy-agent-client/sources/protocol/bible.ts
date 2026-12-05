import { Type, type Static } from "@sinclair/typebox";

/**
 * Where the Bible stands on one daemon's machine. `state` is `disconnected`, `cloning`,
 * `syncing`, `synced`, `merging`, or `failed`; later daemons may add states, which clients show
 * like `syncing`.
 */
export const bibleStateSchema = Type.String();
export type BibleState = Static<typeof bibleStateSchema>;

/** A file over 50 MB that stays out of the repository. */
export const bibleSkippedFileSchema = Type.Object({
    path: Type.String(),
    size: Type.Number(),
});
export type BibleSkippedFile = Static<typeof bibleSkippedFileSchema>;

export const bibleStatusSchema = Type.Object({
    remote: Type.Union([Type.String(), Type.Null()]),
    path: Type.String(),
    state: bibleStateSchema,
    head: Type.Union([Type.String(), Type.Null()]),
    syncedAt: Type.Union([Type.Number(), Type.Null()]),
    error: Type.Union([Type.String(), Type.Null()]),
    mergeTaskId: Type.Union([Type.String(), Type.Null()]),
    skipped: Type.Array(bibleSkippedFileSchema),
    updatedAt: Type.Number(),
});
export type BibleStatus = Static<typeof bibleStatusSchema>;

/** `GET /v0/bible` and `PUT /v0/bible` answer with the status. */
export const bibleResponseSchema = Type.Object({ bible: bibleStatusSchema });
export type BibleResponse = Static<typeof bibleResponseSchema>;

/** `PUT /v0/bible`: an HTTPS, SSH, or file repository URL to connect, or `null` to disconnect. */
export const bibleConnectRequestSchema = Type.Object({
    remote: Type.Union([Type.String(), Type.Null()]),
});
export type BibleConnectRequest = Static<typeof bibleConnectRequestSchema>;

/** The ID `files.updated` events carry for changes inside the Bible folder. */
export const BIBLE_FILES_WORKSPACE_ID = "bible";
