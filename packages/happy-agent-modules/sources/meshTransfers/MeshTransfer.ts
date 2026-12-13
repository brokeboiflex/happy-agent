import { cuid2Schema } from "@slopus/happy-agent-base";
import { Type, type Static } from "@sinclair/typebox";
import { peerNodeIdSchema } from "../config/index.js";
import { defineMeshRpcMethod } from "../mesh/index.js";
import { MAX_TRANSFER_PATH_LENGTH } from "./impl/transferPaths.js";
import { MESH_TRANSFER_CHUNK_BYTES } from "./impl/transferWindow.js";

const timestampSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const countSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const messageSchema = Type.String({ maxLength: 1024 });
/** An absolute path on the machine that owns it, or one beginning with `~/` for its home. */
export const meshTransferLocationSchema = Type.String({ minLength: 1, maxLength: 4096 });
const relativePathSchema = Type.String({ minLength: 1, maxLength: MAX_TRANSFER_PATH_LENGTH });
const sha256Schema = Type.String({ pattern: "^[0-9a-f]{64}$" });

/** The most entries one transfer may list; a larger folder is sent in parts or as an archive. */
export const MAX_TRANSFER_ENTRIES = 50000;
/** Finished transfers kept for the registry, newest first; older ones are forgotten. */
export const MAX_RECENT_TRANSFERS = 100;

/**
 * What happens when something already stands where a file would be written. An identical file is
 * never a conflict: it is left alone and reported as `unchanged`.
 */
export const meshTransferIfExistsSchema = Type.Union([
    /** Refuse the whole transfer before writing anything. The default. */
    Type.Literal("fail"),
    /** Replace each file that differs. Other files already in a destination folder stay. */
    Type.Literal("overwrite"),
    /** Keep what is there and write beside it under the next free name, such as `scene (2)`. */
    Type.Literal("rename"),
]);
export type MeshTransferIfExists = Static<typeof meshTransferIfExistsSchema>;

export const meshTransferStateSchema = Type.Union([
    /** Recorded; the node that writes the files has not started yet. */
    Type.Literal("queued"),
    Type.Literal("running"),
    /** The peer session is down. The transfer resumes by itself when it returns. */
    Type.Literal("waiting"),
    Type.Literal("completed"),
    /** It ended with an error. `error` says why; files already written stay. */
    Type.Literal("failed"),
    Type.Literal("cancelled"),
]);
export type MeshTransferState = Static<typeof meshTransferStateSchema>;

/** One transfer as this node knows it: the node that writes the files, or the one that serves them. */
export const meshTransferSchema = Type.Object({
    id: cuid2Schema,
    /** `incoming` on the node that writes the files, `outgoing` on the node they come from. */
    direction: Type.Union([Type.Literal("incoming"), Type.Literal("outgoing")]),
    /** The other node. */
    nodeId: peerNodeIdSchema,
    /** The file or folder on the node it comes from, as it was asked for. */
    source: meshTransferLocationSchema,
    /**
     * The file or folder on the node that writes it, once that node has settled it; `null`
     * before. It is absolute, and it already carries the name a `rename` chose.
     */
    destination: Type.Union([meshTransferLocationSchema, Type.Null()]),
    /** `null` until the source has been listed. */
    kind: Type.Union([Type.Literal("file"), Type.Literal("directory"), Type.Null()]),
    ifExists: meshTransferIfExistsSchema,
    state: meshTransferStateSchema,
    /** One sentence saying why it failed, was cancelled, or is waiting; `null` otherwise. */
    error: Type.Union([messageSchema, Type.Null()]),
    filesDone: countSchema,
    /** Files that ended in an error, counted in `filesDone` too. */
    filesFailed: countSchema,
    filesTotal: countSchema,
    bytesDone: countSchema,
    bytesTotal: countSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    /** When it completed, failed, or was cancelled; `null` while it can still move. */
    finishedAt: Type.Union([timestampSchema, Type.Null()]),
});
export type MeshTransfer = Static<typeof meshTransferSchema>;

/** Active transfers and the most recently finished ones, newest first. */
export const meshTransferListSchema = Type.Object({
    transfers: Type.Array(meshTransferSchema, { maxItems: MAX_RECENT_TRANSFERS * 2 }),
});
export type MeshTransferList = Static<typeof meshTransferListSchema>;

/** What became of one file of a transfer. */
export const meshTransferFileSchema = Type.Object({
    /** Its path below the parent of the transferred file or folder, `/`-separated, as sent. */
    path: relativePathSchema,
    /** Where it was written, absolute; `null` when it was not written. */
    destination: Type.Union([meshTransferLocationSchema, Type.Null()]),
    size: countSchema,
    /** `null` when the file never got far enough to be checked. */
    sha256: Type.Union([sha256Schema, Type.Null()]),
    status: Type.Union([
        Type.Literal("transferred"),
        /** An identical file was already there. */
        Type.Literal("unchanged"),
        Type.Literal("failed"),
    ]),
    /** Why it failed; `null` otherwise. */
    error: Type.Union([messageSchema, Type.Null()]),
});
export type MeshTransferFile = Static<typeof meshTransferFileSchema>;

export const MAX_TRANSFER_FILE_PAGE = 200;
export const meshTransferFilePageSchema = Type.Object({
    files: Type.Array(meshTransferFileSchema, { maxItems: MAX_TRANSFER_FILE_PAGE }),
    /** The offset of the next page, or `null` after the last. */
    nextOffset: Type.Union([countSchema, Type.Null()]),
});
export type MeshTransferFilePage = Static<typeof meshTransferFilePageSchema>;

/** What a module or tool asks for: a file or folder, a node, and where it goes. */
export interface MeshTransferRequest {
    readonly nodeId: string;
    /** `send`: on this node. `fetch`: on the other node. Absolute, or beginning with `~/`. */
    readonly path: string;
    /**
     * The folder to put it in, on the node that writes it; the file or folder keeps its name.
     * Omitted, it goes to that node's inbox for the sending node.
     */
    readonly destination?: string;
    readonly ifExists?: MeshTransferIfExists;
}

/** Why a node refused a transfer procedure. Every code is terminal for what was asked. */
const refusalCodeSchema = Type.Union([
    /** The policy of the answering node keeps that path from its peers. */
    Type.Literal("denied"),
    Type.Literal("not_found"),
    /** Neither a regular file nor a folder: a link, a device, a socket. */
    Type.Literal("unsupported_type"),
    /** The file is not what the listing said: another size or modification time. */
    Type.Literal("changed"),
    /** The listing the request continues is gone; list again from the start. */
    Type.Literal("listing_expired"),
    Type.Literal("too_many_files"),
    Type.Literal("invalid_path"),
    Type.Literal("cancelled"),
    Type.Literal("unknown_transfer"),
    Type.Literal("io_error"),
]);
export type MeshTransferRefusalCode = Static<typeof refusalCodeSchema>;
const refusalSchema = Type.Object({
    ok: Type.Literal(false),
    /** A node newer than this one may refuse with a code this one does not know. */
    code: Type.String({ minLength: 1, maxLength: 64 }),
    message: messageSchema,
});

const manifestEntrySchema = Type.Union([
    Type.Object({ kind: Type.Literal("directory"), path: relativePathSchema }),
    Type.Object({
        kind: Type.Literal("file"),
        path: relativePathSchema,
        size: countSchema,
        /** Whole milliseconds. */
        mtimeMs: countSchema,
        /** The permission bits on a POSIX source; absent from a Windows one. */
        mode: Type.Optional(Type.Integer({ minimum: 0, maximum: 0o777 })),
    }),
]);
export type MeshTransferManifestEntry = Static<typeof manifestEntrySchema>;
/** The entries one listing answer may carry; the answer must fit one frame. */
export const MAX_MANIFEST_PAGE_ENTRIES = 250;

/**
 * List what is below `path` on the answering node. Entries are relative to the parent of `path`,
 * so each begins with the name of the file or folder itself.
 */
export const meshTransferManifestMethod = defineMeshRpcMethod({
    name: "transfer.manifest",
    access: "control",
    params: Type.Object({
        /** The transfer this listing is for, so the answering node can show it too. */
        transferId: cuid2Schema,
        path: meshTransferLocationSchema,
        /** Where the asking node means to write it, for the answering node's registry. */
        destination: Type.Optional(Type.Union([meshTransferLocationSchema, Type.Null()])),
        ifExists: Type.Optional(meshTransferIfExistsSchema),
        /** Absent for the first page; afterwards the listing that page named. */
        listingId: Type.Optional(cuid2Schema),
        offset: Type.Optional(countSchema),
    }),
    result: Type.Union([
        Type.Object({
            ok: Type.Literal(true),
            listingId: cuid2Schema,
            kind: Type.Union([Type.Literal("file"), Type.Literal("directory")]),
            /** The name of the file or folder itself: the first name of every entry. */
            name: Type.String({ minLength: 1, maxLength: 1024 }),
            total: countSchema,
            totalBytes: countSchema,
            offset: countSchema,
            entries: Type.Array(manifestEntrySchema, { maxItems: MAX_MANIFEST_PAGE_ENTRIES }),
            /** What the listing left out: links and special files, and denied locations. */
            skipped: Type.Object({ links: countSchema, denied: countSchema }),
        }),
        refusalSchema,
    ]),
});

/** Read one byte range of one listed file. */
export const meshTransferReadMethod = defineMeshRpcMethod({
    name: "transfer.read",
    access: "control",
    params: Type.Object({
        transferId: cuid2Schema,
        path: meshTransferLocationSchema,
        /** The entry's path from the listing. */
        file: relativePathSchema,
        offset: countSchema,
        length: Type.Integer({ minimum: 1, maximum: MESH_TRANSFER_CHUNK_BYTES }),
        /** The size and modification time the listing gave; another one answers `changed`. */
        size: countSchema,
        mtimeMs: countSchema,
    }),
    result: Type.Union([
        Type.Object({
            ok: Type.Literal(true),
            /** Base64 of exactly `length` bytes. */
            data: Type.String({ maxLength: Math.ceil(MESH_TRANSFER_CHUNK_BYTES / 3) * 4 }),
            /** Present when this one answer is the whole file: the SHA-256 of it. */
            sha256: Type.Optional(sha256Schema),
        }),
        refusalSchema,
    ]),
});

/**
 * The SHA-256 of a listed file, or of its first `length` bytes. A large file takes a while to
 * read, so the node answers `pending` after `waitMs` and keeps hashing; asking again waits for
 * the same computation.
 */
export const meshTransferHashMethod = defineMeshRpcMethod({
    name: "transfer.hash",
    access: "control",
    params: Type.Object({
        transferId: cuid2Schema,
        path: meshTransferLocationSchema,
        file: relativePathSchema,
        size: countSchema,
        mtimeMs: countSchema,
        /** Hash only the first `length` bytes: the part a resumed file already holds. */
        length: Type.Optional(countSchema),
        waitMs: Type.Integer({ minimum: 0, maximum: 60000 }),
    }),
    result: Type.Union([
        Type.Object({ ok: Type.Literal(true), state: Type.Literal("ready"), sha256: sha256Schema }),
        Type.Object({ ok: Type.Literal(true), state: Type.Literal("pending") }),
        refusalSchema,
    ]),
});

/** Ask the answering node to fetch `path` from the asking node: how a node sends. */
export const meshTransferOfferMethod = defineMeshRpcMethod({
    name: "transfer.offer",
    access: "control",
    params: Type.Object({
        transferId: cuid2Schema,
        /** On the asking node. */
        path: meshTransferLocationSchema,
        /** On the answering node; absent for its inbox. */
        destination: Type.Optional(Type.Union([meshTransferLocationSchema, Type.Null()])),
        ifExists: Type.Optional(meshTransferIfExistsSchema),
    }),
    result: Type.Union([
        Type.Object({ ok: Type.Literal(true), transfer: meshTransferSchema }),
        refusalSchema,
    ]),
});

/**
 * The answering node's record of a transfer. With `waitMs`, the answer waits until the record
 * differs from the one the asking node last saw, named by its `updatedAt`.
 */
export const meshTransferStatusMethod = defineMeshRpcMethod({
    name: "transfer.status",
    access: "control",
    params: Type.Object({
        transferId: cuid2Schema,
        seenUpdatedAt: Type.Optional(timestampSchema),
        waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 60000 })),
    }),
    result: Type.Union([
        Type.Object({ ok: Type.Literal(true), transfer: meshTransferSchema }),
        refusalSchema,
    ]),
});

/** One page of what became of each file, from the node that wrote them. */
export const meshTransferFilesMethod = defineMeshRpcMethod({
    name: "transfer.files",
    access: "control",
    params: Type.Object({ transferId: cuid2Schema, offset: countSchema }),
    result: Type.Union([
        Type.Object({
            ok: Type.Literal(true),
            files: Type.Array(meshTransferFileSchema, { maxItems: MAX_TRANSFER_FILE_PAGE }),
            nextOffset: Type.Union([countSchema, Type.Null()]),
        }),
        refusalSchema,
    ]),
});

/** Stop a transfer on the answering node. Either node of a transfer may ask. */
export const meshTransferCancelMethod = defineMeshRpcMethod({
    name: "transfer.cancel",
    access: "control",
    params: Type.Object({ transferId: cuid2Schema }),
    result: Type.Union([
        Type.Object({ ok: Type.Literal(true), transfer: meshTransferSchema }),
        refusalSchema,
    ]),
});
