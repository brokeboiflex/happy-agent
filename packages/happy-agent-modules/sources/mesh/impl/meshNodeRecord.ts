import os from "node:os";
import type { SystemMonitorGpu } from "@slopus/happy-agent-client";
import type { MeshGpu, MeshLinks, MeshNodeRecord, MeshNodeServices } from "../MeshNode.js";
import {
    meshTailscaleAddresses,
    meshWakeInterfaces,
    type MeshOsInterfaces,
} from "./meshInterfaces.js";

/** The System Monitor's GPU readings, reduced to what identifies the hardware. */
export function meshGpus(gpus: readonly SystemMonitorGpu[]): MeshGpu[] {
    return gpus
        .filter((gpu) => gpu.name.trim().length > 0)
        .slice(0, 16)
        .map((gpu) => ({
            name: gpu.name.trim().slice(0, 256),
            vendor: gpu.vendor,
            vramBytes:
                gpu.memoryTotalBytes === null || !Number.isFinite(gpu.memoryTotalBytes)
                    ? null
                    : Math.max(0, Math.round(gpu.memoryTotalBytes)),
        }));
}

/** This machine's record, from what the caller probed and what the operating system says now. */
export function meshNodeRecord(input: {
    readonly name: string;
    readonly version: string;
    readonly gpus: readonly MeshGpu[];
    readonly services: MeshNodeServices;
    readonly interfaces: MeshOsInterfaces;
    /** Windows only: the MACs of the physical adapters, when they could be read. */
    readonly physicalMacs: ReadonlySet<string> | undefined;
    readonly links?: MeshLinks;
}): MeshNodeRecord {
    const cpus = os.cpus();
    return {
        name: input.name,
        platform: process.platform,
        arch: process.arch,
        hostname: os.hostname().slice(0, 256),
        version: input.version.slice(0, 128),
        cpu: { model: (cpus[0]?.model ?? "").trim().slice(0, 256), cores: cpus.length },
        memoryBytes: os.totalmem(),
        gpus: [...input.gpus],
        services: input.services,
        interfaces: meshWakeInterfaces(input.interfaces, input.physicalMacs),
        tailscale: meshTailscaleAddresses(input.interfaces),
        ...(input.links === undefined ? {} : { links: input.links }),
    };
}
