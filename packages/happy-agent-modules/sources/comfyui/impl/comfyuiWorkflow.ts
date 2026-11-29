import nodePath from "node:path";
import { Type } from "@sinclair/typebox";
import type { ComfyuiFile, ComfyuiHistoryEntry, ComfyuiUploaded } from "../ComfyuiClient.js";
import type { ComfyuiWorkflow } from "./comfyuiGraphs.js";

/** The most nodes one workflow may have, and the most output files one job brings back. */
export const MAX_COMFYUI_NODES = 500;
export const MAX_COMFYUI_OUTPUTS = 64;
/** A workflow travels to the node that runs it in one 128 KiB frame, beside the rest of the request. */
export const MAX_COMFYUI_WORKFLOW_BYTES = 96 * 1024;

/** An API-format workflow as a tool and a procedure accept it. */
export const comfyuiWorkflowSchema = Type.Record(
    Type.String({ minLength: 1, maxLength: 128 }),
    Type.Object({
        class_type: Type.String({ minLength: 1, maxLength: 256 }),
        inputs: Type.Record(Type.String({ minLength: 1, maxLength: 256 }), Type.Unknown()),
    }),
    { minProperties: 1, maxProperties: MAX_COMFYUI_NODES },
);

/**
 * What a loader node is given for a file ComfyUI stored in its input folder: the name alone,
 * or `subfolder/name`. ComfyUI reads the forward slash on every platform.
 */
export function comfyuiInputValue(uploaded: ComfyuiUploaded): string {
    return uploaded.subfolder === "" ? uploaded.name : `${uploaded.subfolder}/${uploaded.name}`;
}

/**
 * The name a file is uploaded under. The content hash comes first, so the same picture sent
 * twice takes one place in ComfyUI's input folder and two different pictures never collide.
 */
export function comfyuiUploadName(path: string, sha256: string): string {
    const base = nodePath
        .basename(path.replaceAll("\\", "/"))
        .replaceAll(/[^A-Za-z0-9._-]+/gu, "_")
        .replace(/^[._]+/u, "")
        .slice(-80);
    return `${sha256.slice(0, 16)}-${base === "" ? "input" : base}`;
}

/** Give one input of one node its value. The node must exist; the input may be new. */
export function comfyuiSetInput(
    workflow: ComfyuiWorkflow,
    nodeId: string,
    input: string,
    value: unknown,
): ComfyuiWorkflow {
    const node = workflow[nodeId];
    if (node === undefined) throw new Error(`The workflow has no node "${nodeId}".`);
    return { ...workflow, [nodeId]: { ...node, inputs: { ...node.inputs, [input]: value } } };
}

/** One file an output node saved, with the node that saved it. */
export interface ComfyuiOutputFile extends ComfyuiFile {
    readonly nodeId: string;
}

/**
 * The files a finished prompt saved. An output node reports them under a key of its own
 * choosing (`images`, `gifs`, `audio`, and whatever a custom node invents), each as
 * `{ filename, subfolder, type }`, so every list of such entries is read. Only files of type
 * `output` count: a preview node writes `temp` files that ComfyUI deletes again.
 */
export function comfyuiOutputFiles(entry: ComfyuiHistoryEntry): ComfyuiOutputFile[] {
    const files: ComfyuiOutputFile[] = [];
    const seen = new Set<string>();
    // Node IDs are usually numbers; reading them in that order keeps the files in graph order.
    const nodeIds = Object.keys(entry.outputs).sort((left, right) =>
        left.localeCompare(right, "en", { numeric: true }),
    );
    for (const nodeId of nodeIds) {
        const output = entry.outputs[nodeId];
        if (typeof output !== "object" || output === null) continue;
        for (const value of Object.values(output)) {
            if (!Array.isArray(value)) continue;
            for (const item of value as unknown[]) {
                if (typeof item !== "object" || item === null) continue;
                const { filename, subfolder, type } = item as Record<string, unknown>;
                if (typeof filename !== "string" || filename === "" || type !== "output") continue;
                const folder = typeof subfolder === "string" ? subfolder : "";
                // A file two nodes report, or a cached run reports again, is one file.
                const key = `${folder}\n${filename}`;
                if (seen.has(key)) continue;
                seen.add(key);
                files.push({ nodeId, filename, subfolder: folder, type });
            }
        }
    }
    return files;
}

/** The extension of a file ComfyUI named, lower-case and with its dot; empty when it has none. */
export function comfyuiExtension(filename: string): string {
    const extension = nodePath.extname(filename).toLowerCase();
    return /^\.[a-z0-9]{1,8}$/u.test(extension) ? extension : "";
}

/**
 * The name the output at `index` is delivered under: the base name alone when the job saved one
 * file, and `base-1`, `base-2`, and so on when it saved several.
 */
export function comfyuiOutputName(
    base: string,
    index: number,
    count: number,
    extension: string,
): string {
    return `${base}${count === 1 ? "" : `-${String(index + 1)}`}${extension}`;
}

/** A base file name a person may give: one path segment, legal on every platform. */
export const comfyuiFileNameSchema = Type.String({
    minLength: 1,
    maxLength: 120,
    pattern: '^[^\\\\/:*?"<>|\\x00-\\x1f.][^\\\\/:*?"<>|\\x00-\\x1f]*$',
});
