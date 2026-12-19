import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, resolve, sep } from "node:path";

import { AGENT_SOCKET_PATH_MAX_BYTES } from "@slopus/happy-agent";

/** A file a scenario starts with: text, bytes, or bytes with a mode that matters. */
export type GymFixture =
    | string
    | Uint8Array
    | { readonly content: string | Uint8Array; readonly mode?: number };

export interface GymHomeOptions {
    /** Files written into the agent's working directory before it starts. */
    readonly files?: Readonly<Record<string, GymFixture>>;
    /** Extra `happy.toml` content, appended after whatever the gym itself configures. */
    readonly config?: string;
    /** The default permission mode for messages whose composer mode does not override it. */
    readonly permissionMode?: "read_only" | "workspace_write" | "auto" | "full_access";
}

export interface GymHome {
    /** The throwaway folder holding both homes. */
    readonly root: string;
    /** Happy's private root, the folder `startHappyAgent` is pointed at. */
    readonly happyHome: string;
    /** The public Happy folder, where the daemon keeps its user-facing configuration. */
    readonly publicHomePath: string;
    /**
     * The agent's working directory, where fixtures land. It is a sibling of the public home
     * rather than the public home itself, because the daemon seeds starter configuration files
     * into the public home and a workspace must only ever hold what the scenario put there.
     */
    readonly workspacePath: string;
    /** Delete everything this home owns. */
    remove(): Promise<void>;
}

/**
 * The folder gym installations are made in: `HAPPY_AGENT_GYM_SCRATCH_DIRECTORY` when it is set,
 * otherwise the system temporary directory.
 *
 * Never the checkout. The daemon's socket lives four folders below this one and a Unix socket path
 * is bounded, so a scratch folder inside the checkout made whether a gym could start depend on how
 * deep the repository was checked out. The system temporary directory is short on macOS and Linux,
 * and every installation inside it is still its own owner-only `mkdtemp` folder.
 */
export function gymScratchDirectory(): string {
    const configured = process.env.HAPPY_AGENT_GYM_SCRATCH_DIRECTORY;
    return configured === undefined || configured === "" ? tmpdir() : resolve(configured);
}

/**
 * Make one throwaway Happy installation in its own folder under `gymScratchDirectory()`.
 *
 * The daemon refuses a socket path longer than it can bind, and a gym would rather explain that up
 * front, with the folder to change, than fail inside `listen`.
 */
export async function createGymHome(options: GymHomeOptions = {}): Promise<GymHome> {
    const scratch = gymScratchDirectory();
    await mkdir(scratch, { recursive: true });
    const runRoot = await mkdtemp(join(scratch, "gym-"));
    const root = await mkdtemp(join(runRoot, "i"));
    const happyHome = join(root, ".happy");
    const publicHome = join(root, process.platform === "darwin" ? "Happy" : "happy");
    const configHome = join(publicHome, process.platform === "darwin" ? "Config" : "config");
    const workspacePath = join(root, "workspace");
    const socketPath = join(happyHome, "agent", "server.sock");
    const socketPathBytes = Buffer.byteLength(socketPath);
    if (socketPathBytes > AGENT_SOCKET_PATH_MAX_BYTES) {
        await rm(root, { force: true, recursive: true });
        await rm(runRoot, { force: true, recursive: true });
        throw new Error(
            `A gym cannot start in ${scratch}: its daemon socket would be ${String(
                socketPathBytes,
            )} bytes long, and a Unix socket path can be at most ${String(
                AGENT_SOCKET_PATH_MAX_BYTES,
            )} bytes. Point HAPPY_AGENT_GYM_SCRATCH_DIRECTORY at a shorter folder.`,
        );
    }

    await mkdir(workspacePath, { recursive: true });
    await mkdir(configHome, { recursive: true });
    const config = [
        ...(options.permissionMode === undefined
            ? []
            : ["[defaults]", `permission_mode = "${options.permissionMode}"`, ""]),
        ...(options.config === undefined ? [] : [options.config, ""]),
    ].join("\n");
    if (config.trim().length > 0) {
        await writeFile(join(configHome, "happy.toml"), config, "utf8");
    }

    for (const [path, fixture] of Object.entries(options.files ?? {})) {
        const target = resolveFixturePath(workspacePath, path);
        await mkdir(join(target, ".."), { recursive: true });
        const { content, mode } = normalizeFixture(fixture);
        await writeFile(target, content, mode === undefined ? {} : { mode });
    }

    return {
        happyHome,
        publicHomePath: publicHome,
        remove: async () => {
            await rm(root, { force: true, recursive: true });
            await rm(runRoot, { force: true, recursive: true });
        },
        root,
        workspacePath,
    };
}

/** Fixture paths are relative to the working directory, and may not point outside it. */
export function resolveFixturePath(workspacePath: string, path: string): string {
    if (isAbsolute(path)) {
        throw new Error(`A gym fixture path must be relative, but "${path}" is absolute.`);
    }
    const target = resolve(workspacePath, normalize(path));
    if (target !== workspacePath && !target.startsWith(workspacePath + sep)) {
        throw new Error(`A gym fixture path must stay inside the workspace, but "${path}" leaves.`);
    }
    return target;
}

function normalizeFixture(fixture: GymFixture): {
    content: string | Uint8Array;
    mode: number | undefined;
} {
    if (typeof fixture === "string" || fixture instanceof Uint8Array) {
        return { content: fixture, mode: undefined };
    }
    return { content: fixture.content, mode: fixture.mode };
}
