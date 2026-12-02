import { Type, type Static } from "@sinclair/typebox";

import { projectIdSchema } from "./Project.js";

/** At most this many folders are listed from one folder. */
export const MAX_FOLDER_LISTING_ENTRIES = 2_000;

/** A listing reads no more than this many names of one folder, files and dot-names included. */
export const MAX_FOLDER_LISTING_NAMES = 50_000;

/** The folder a listing is of, as its machine names it. */
export const projectFolderSchema = Type.Object(
    {
        path: Type.String({ minLength: 1 }),
        /** The last segment, or the path itself at a filesystem root. */
        name: Type.String({ minLength: 1 }),
        /** The folder above, `null` at a filesystem root. */
        parent: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
        /** The folder a listing without a path is of. */
        home: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
);

/** One folder directly inside the listed one. */
export const projectFolderEntrySchema = Type.Object(
    {
        name: Type.String({ minLength: 1 }),
        path: Type.String({ minLength: 1 }),
        /** The project registered at exactly this path and not archived. */
        projectId: Type.Union([projectIdSchema, Type.Null()]),
        /** Whether the folder contains a `.git` entry. */
        git: Type.Boolean(),
    },
    { additionalProperties: false },
);

/** The folders inside one folder, for someone choosing a folder to register or to create. */
export const projectFolderListingSchema = Type.Object(
    {
        folder: projectFolderSchema,
        entries: Type.Array(projectFolderEntrySchema, { maxItems: MAX_FOLDER_LISTING_ENTRIES }),
        /** Present only when the folder holds more folders than `entries` shows. */
        truncated: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
);

export type ProjectFolder = Static<typeof projectFolderSchema>;
export type ProjectFolderEntry = Static<typeof projectFolderEntrySchema>;
export type ProjectFolderListing = Static<typeof projectFolderListingSchema>;

/** Which folder to list, and on which machine. */
export interface ListProjectFolderRequest {
    /** An absolute path; omitted, the home folder of the user the machine's work runs as. */
    readonly path?: string;
    /** The runner whose filesystem to browse, placed as registration places a folder. */
    readonly runnerId?: string;
}
