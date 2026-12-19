import type { PlatformPath } from "node:path";

import { computePermissions, type Compute } from "@slopus/happy-agent-compute";
import { Type, type Static } from "@sinclair/typebox";
import { parseHappyAgentConfigToml } from "../../config/index.js";
import { machinePaths } from "../../impl/machinePaths.js";
import { readComputeRegularFile } from "../../utils/readComputeRegularFile.js";
import { readRegularFile } from "../../utils/readRegularFile.js";

const PRODUCT = computePermissions("full_access");

/** The project configuration files a change to which re-arms sync. */
export const PROJECT_CONFIG_FILE_NAMES: readonly string[] = ["happy.toml"];

const MAX_PROJECT_CONFIG_BYTES = 1_048_576;

/**
 * The workspace-shaped part of the configuration, read for one folder.
 *
 * `sync` and `protectedSync` say which project files are replicated into every workspace,
 * `setupCommands` is what a new workspace runs once its checkout exists, and the two keep flags
 * decide what archival leaves on disk: a worktree Git can rebuild, or a copied folder that is
 * only ever the person's own.
 */
export const workspaceFolderSettingsSchema = Type.Object(
    {
        keepCopiesOnArchive: Type.Boolean(),
        keepWorktreesOnArchive: Type.Boolean(),
        protectedSync: Type.Array(Type.String()),
        setupCommands: Type.Array(Type.String()),
        sync: Type.Array(Type.String()),
    },
    { additionalProperties: false },
);

export type WorkspaceFolderSettings = Static<typeof workspaceFolderSettingsSchema>;

export const DEFAULT_WORKSPACE_FOLDER_SETTINGS: WorkspaceFolderSettings = {
    keepCopiesOnArchive: true,
    keepWorktreesOnArchive: false,
    protectedSync: [],
    setupCommands: [],
    sync: [],
};

/**
 * Reads a folder's own `happy.toml` over the agent's resolved defaults.
 *
 * The sync list and the setup commands belong to the folder being worked in, and they are read
 * again on every pass rather than cached, so an uncommitted change to a project's configuration
 * takes effect without restarting the agent. An unreadable or invalid file yields the defaults
 * instead of failing the workspace, and so does a file that is not UTF-8 text, anything but a
 * regular file, such as a FIFO, which is never waited on, and a file over the bound, of which no
 * more than the bound is read. `machine` is the machine the folder is on, this one's own files when
 * it is absent, and `paths` are its path rules.
 */
export async function loadWorkspaceFolderSettings(
    folder: string,
    defaults: WorkspaceFolderSettings = DEFAULT_WORKSPACE_FOLDER_SETTINGS,
    machine?: Pick<Compute, "fs">,
    paths: PlatformPath = machinePaths(process.platform),
): Promise<WorkspaceFolderSettings> {
    let source: string;
    try {
        const bytes = await readProjectConfig(
            paths.join(folder, PROJECT_CONFIG_FILE_NAMES[0] ?? "happy.toml"),
            machine,
        );
        if (bytes === undefined || bytes.byteLength > MAX_PROJECT_CONFIG_BYTES) return defaults;
        source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        return defaults;
    }
    let workspace: Record<string, unknown> | undefined;
    try {
        workspace = parseHappyAgentConfigToml(source).values.workspace as
            | Record<string, unknown>
            | undefined;
    } catch {
        return defaults;
    }
    if (workspace === undefined) return defaults;
    return {
        keepCopiesOnArchive: boolean(
            workspace.keep_copies_on_archive,
            defaults.keepCopiesOnArchive,
        ),
        keepWorktreesOnArchive: boolean(
            workspace.keep_worktrees_on_archive,
            defaults.keepWorktreesOnArchive,
        ),
        protectedSync: strings(workspace.protected_sync, defaults.protectedSync),
        setupCommands: strings(workspace.setup_commands, defaults.setupCommands),
        sync: strings(workspace.sync, defaults.sync),
    };
}

/**
 * A project's `happy.toml` within the bound, or undefined when it is not there. Anything else
 * throws: a file that is not a regular one, or is over the bound.
 */
async function readProjectConfig(
    path: string,
    machine: Pick<Compute, "fs"> | undefined,
): Promise<Uint8Array | undefined> {
    if (machine !== undefined) {
        return await readComputeRegularFile(machine.fs, PRODUCT, path, {
            maxBytes: MAX_PROJECT_CONFIG_BYTES,
        });
    }
    const read = await readRegularFile(path, MAX_PROJECT_CONFIG_BYTES, "refuse");
    if (read.state === "missing") return undefined;
    if (read.state !== "read") throw new Error(`'${path}' cannot be read as configuration.`);
    return read.bytes;
}

function strings(value: unknown, fallback: readonly string[]): string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === "string")
        ? [...value]
        : [...fallback];
}

function boolean(value: unknown, fallback: boolean): boolean {
    return typeof value === "boolean" ? value : fallback;
}
