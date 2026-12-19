import type { ComputeFileSystem, ComputePermissions } from "@slopus/happy-agent-compute";

/**
 * Read at most `maxBytes` of a regular file through a machine's filesystem, such as a runner's or
 * this machine's host compute, or undefined when nothing is at the path.
 *
 * The compute package opens a file in blocking mode, so reading a FIFO through it waits for a
 * writer that never comes, holding whatever lock or turn the reader holds forever, on a runner
 * as on this machine. The path is therefore asked about first, which never blocks, and anything
 * but a regular file is refused before it is opened, as is a file over the bound. With `noFollow`
 * the path's own entry is asked about and read, so a symbolic link is refused too. A FIFO swapped
 * in between the question and the read can still hold it; only the compute package can close
 * that window. Every refusal throws an error naming the path and never the file's contents.
 */
export async function readComputeRegularFile(
    fs: Pick<ComputeFileSystem, "lstat" | "readFileBuffer" | "stat">,
    permissions: ComputePermissions,
    path: string,
    options: { readonly maxBytes: number; readonly noFollow?: boolean },
): Promise<Uint8Array | undefined> {
    try {
        const stats =
            options.noFollow === true
                ? await fs.lstat(permissions, path)
                : await fs.stat(permissions, path);
        if (!stats.isFile) throw new Error(`'${path}' is not a regular file.`);
        if (stats.size > options.maxBytes) {
            throw new Error(`'${path}' is larger than ${String(options.maxBytes)} bytes.`);
        }
        return await fs.readFileBuffer(permissions, path, {
            maxBytes: options.maxBytes,
            ...(options.noFollow === true ? { noFollow: true } : {}),
        });
    } catch (error: unknown) {
        // Not there, or removed between the question and the read.
        if (isMissing(error)) return undefined;
        throw error;
    }
}

function isMissing(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
}
