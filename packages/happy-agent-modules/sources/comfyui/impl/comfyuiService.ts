import type { MeshComfyuiModels, MeshComfyuiService } from "../../mesh/index.js";
import type { ComfyuiSystemStats } from "../ComfyuiClient.js";

/**
 * The model folders a node describes, in the order an agent reads them: what a text-to-image
 * graph loads first, then what the other common graphs need. ComfyUI has more folders; an
 * agent that needs another asks for it by name.
 */
export const COMFYUI_MODEL_KINDS: readonly string[] = [
    "checkpoints",
    "diffusion_models",
    "loras",
    "vae",
    "text_encoders",
    "controlnet",
    "upscale_models",
    "background_removal",
];

/** The names one kind may list in a node's record. */
export const COMFYUI_RECORD_NAMES = 100;
/**
 * The most the service may add to a node's record, in bytes of JSON. The record travels in
 * one 128 KiB frame with the rest of the node's description.
 */
export const COMFYUI_RECORD_BYTES = 32 * 1024;
/** The names one kind may list when a node is asked directly; the answer is one frame too. */
export const COMFYUI_DESCRIBE_NAMES = 200;
export const COMFYUI_DESCRIBE_BYTES = 80 * 1024;
/** The schema's own bounds on one name and one device. */
const MAX_NAME_LENGTH = 512;
const MAX_DEVICES = 8;

/** The files of one model folder as ComfyUI listed them. */
export interface ComfyuiModelListing {
    readonly kind: string;
    readonly names: readonly string[];
}

function bytesOf(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * Model lists small enough to send: sorted, at most `perKind` names each, and within `budget`
 * bytes of JSON altogether. The longest list is halved until they fit. A list that lost names
 * says so with `truncated`, and `total` keeps counting every installed file.
 */
export function comfyuiModelLists(
    listings: readonly ComfyuiModelListing[],
    perKind: number,
    budget: number,
): MeshComfyuiModels[] {
    const lists = listings
        .map((listing) => {
            // A name the record cannot carry is one an agent could not pass back either.
            const usable = [...new Set(listing.names)]
                .filter((name) => name.length > 0 && name.length <= MAX_NAME_LENGTH)
                .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
            return {
                kind: listing.kind.slice(0, 64),
                names: usable.slice(0, perKind),
                total: listing.names.length,
            };
        })
        .filter((list) => list.kind.length > 0 && list.total > 0)
        .slice(0, 16);
    while (lists.length > 0 && bytesOf(lists) > budget) {
        const longest = lists.reduce((left, right) =>
            bytesOf(right.names) > bytesOf(left.names) ? right : left,
        );
        if (longest.names.length === 0) break;
        longest.names = longest.names.slice(0, Math.floor(longest.names.length / 2));
    }
    return lists.map((list) => ({ ...list, truncated: list.names.length < list.total }));
}

/** ComfyUI's devices as a record names them. */
export function comfyuiDevices(stats: ComfyuiSystemStats): MeshComfyuiService["devices"] {
    return stats.devices.slice(0, MAX_DEVICES).map((device) => ({
        name: device.name.slice(0, 256),
        type: device.type.slice(0, 32),
        vramBytes:
            typeof device.vram_total === "number" && Number.isFinite(device.vram_total)
                ? Math.max(0, Math.round(device.vram_total))
                : null,
    }));
}

/**
 * What this node says about its ComfyUI in its mesh record. Only what stays the same from one
 * probe to the next belongs here: a record is announced again whenever it changes, so free
 * memory and the queue are asked for when they are needed instead.
 */
export function comfyuiServiceRecord(
    stats: ComfyuiSystemStats,
    listings: readonly ComfyuiModelListing[],
): MeshComfyuiService {
    return {
        version: stats.system.comfyui_version.slice(0, 64),
        devices: comfyuiDevices(stats),
        models: comfyuiModelLists(listings, COMFYUI_RECORD_NAMES, COMFYUI_RECORD_BYTES),
    };
}
