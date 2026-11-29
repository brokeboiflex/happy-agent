import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import {
    comfyuiSystemStatsSchema,
    type ComfyuiSystemStats,
} from "../../sources/comfyui/ComfyuiClient.js";
import {
    COMFYUI_DESCRIBE_BYTES,
    COMFYUI_DESCRIBE_NAMES,
    COMFYUI_MODEL_KINDS,
    COMFYUI_RECORD_BYTES,
    COMFYUI_RECORD_NAMES,
    comfyuiModelLists,
    comfyuiServiceRecord,
} from "../../sources/comfyui/impl/comfyuiService.js";
import {
    meshComfyuiServiceSchema,
    meshNodeRecordSchema,
    type MeshNodeRecord,
} from "../../sources/mesh/index.js";
import { readMeshNodeRecord } from "../../sources/mesh/MeshNode.js";
import { PEER_MAX_FRAME } from "../../sources/peerMessaging/index.js";
import { recorded } from "./fixtures.js";

const stats = recorded("system_stats").body as ComfyuiSystemStats;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const names = (count: number, length: number, prefix = "model") =>
    Array.from(
        { length: count },
        (_, index) =>
            `${prefix}-${String(index).padStart(5, "0")}-${"x".repeat(length)}.safetensors`,
    );
/** A node's record with everything but its services, as large as a real one gets. */
const record = (services: MeshNodeRecord["services"]): MeshNodeRecord => ({
    name: "Gaming PC",
    platform: "win32",
    arch: "x64",
    hostname: "GAMING-PC",
    version: "2026.11.3",
    cpu: { model: "AMD Ryzen 9 7950X", cores: 32 },
    memoryBytes: 64 * 1024 ** 3,
    gpus: [{ name: "NVIDIA GeForce RTX 4090", vendor: "nvidia", vramBytes: 24 * 1024 ** 3 }],
    services,
    interfaces: Array.from({ length: 32 }, (_, index) => ({
        name: `Ethernet adapter with a long descriptive name ${String(index)}`,
        address: `192.168.1.${String(index + 1)}`,
        netmask: "255.255.255.0",
        broadcast: "192.168.1.255",
        mac: "d8:bb:c1:12:34:56",
    })),
    tailscale: ["100.101.102.103"],
});

describe("what a node says about its ComfyUI in its mesh record", () => {
    it("reads the recorded system_stats of a real ComfyUI with the schema the client checks", () => {
        expect(Value.Check(comfyuiSystemStatsSchema, stats)).toBe(true);
    });

    it("carries the version, the devices, and the installed files by kind, sorted", () => {
        const service = comfyuiServiceRecord(stats, [
            {
                kind: "checkpoints",
                names: ["sd_xl_base_1.0.safetensors", "SDXL\\dream.safetensors"],
            },
            { kind: "loras", names: ["pixel-art.safetensors"] },
            { kind: "vae", names: [] },
        ]);
        expect(service).toEqual({
            version: "0.46.0",
            devices: [{ name: "cpu", type: "cpu", vramBytes: 25769803776 }],
            models: [
                {
                    kind: "checkpoints",
                    // Names stay exactly as ComfyUI wrote them, Windows separators included.
                    names: ["SDXL\\dream.safetensors", "sd_xl_base_1.0.safetensors"],
                    total: 2,
                    truncated: false,
                },
                { kind: "loras", names: ["pixel-art.safetensors"], total: 1, truncated: false },
            ],
        });
        expect(Value.Check(meshComfyuiServiceSchema, service)).toBe(true);
    });

    it("describes a CUDA device by ComfyUI's own name and total memory", () => {
        const cuda: ComfyuiSystemStats = {
            system: { comfyui_version: "0.46.0" },
            devices: [
                {
                    name: "cuda:0 NVIDIA GeForce RTX 4090 : cudaMallocAsync",
                    type: "cuda",
                    vram_total: 25757220864,
                    vram_free: 24110956544,
                },
                { name: "odd", type: "other", vram_total: null },
            ],
        };
        expect(comfyuiServiceRecord(cuda, []).devices).toEqual([
            {
                name: "cuda:0 NVIDIA GeForce RTX 4090 : cudaMallocAsync",
                type: "cuda",
                vramBytes: 25757220864,
            },
            { name: "odd", type: "other", vramBytes: null },
        ]);
    });

    it("says nothing that changes from one look to the next", () => {
        const now = comfyuiServiceRecord(stats, [{ kind: "loras", names: ["b", "a"] }]);
        const later = comfyuiServiceRecord(
            {
                ...stats,
                system: { ...stats.system, ram_free: 1 },
                devices: stats.devices.map((device) => ({ ...device, vram_free: 1 })),
            },
            [{ kind: "loras", names: ["a", "b"] }],
        );
        expect(later).toEqual(now);
    });

    it("cuts each list to a hundred names and says how many there are", () => {
        const service = comfyuiServiceRecord(stats, [
            { kind: "checkpoints", names: names(3, 10) },
            { kind: "loras", names: names(250, 10) },
        ]);
        expect(service.models[0]).toMatchObject({ total: 3, truncated: false });
        expect(service.models[1]).toMatchObject({ total: 250, truncated: true });
        expect(service.models[1]!.names).toHaveLength(COMFYUI_RECORD_NAMES);
        // The names kept are the first in order, so the same cut is made every time.
        expect(service.models[1]!.names).toEqual(names(COMFYUI_RECORD_NAMES, 10));
    });

    it("stays within its budget and inside one frame however much is installed", () => {
        const listings = COMFYUI_MODEL_KINDS.map((kind) => ({
            kind,
            names: names(5000, 300, kind),
        }));
        const service = comfyuiServiceRecord(stats, listings);
        expect(bytes(service.models)).toBeLessThanOrEqual(COMFYUI_RECORD_BYTES);
        expect(Value.Check(meshComfyuiServiceSchema, service)).toBe(true);
        for (const models of service.models) {
            expect(models.total).toBe(5000);
            expect(models.truncated).toBe(true);
            // A budget that is used up still leaves every kind some of its names.
            expect(models.names.length).toBeGreaterThan(0);
        }
        const whole = record({ comfyui: service });
        expect(Value.Check(meshNodeRecordSchema, whole)).toBe(true);
        expect(bytes({ type: "node", node: whole })).toBeLessThan(PEER_MAX_FRAME / 2);
    });

    it("leaves out a name the record could not carry, and counts it", () => {
        const [models] = comfyuiModelLists(
            [{ kind: "checkpoints", names: ["ok.safetensors", "y".repeat(600), ""] }],
            COMFYUI_RECORD_NAMES,
            COMFYUI_RECORD_BYTES,
        );
        expect(models).toEqual({
            kind: "checkpoints",
            names: ["ok.safetensors"],
            total: 3,
            truncated: true,
        });
    });

    it("gives a node that is asked directly more names, still inside one frame", () => {
        const lists = comfyuiModelLists(
            COMFYUI_MODEL_KINDS.map((kind) => ({ kind, names: names(5000, 300, kind) })),
            COMFYUI_DESCRIBE_NAMES,
            COMFYUI_DESCRIBE_BYTES,
        );
        expect(bytes(lists)).toBeLessThanOrEqual(COMFYUI_DESCRIBE_BYTES);
        expect(bytes(lists)).toBeGreaterThan(COMFYUI_RECORD_BYTES);
        expect(bytes(lists)).toBeLessThan(PEER_MAX_FRAME - 16 * 1024);
        const small = comfyuiModelLists(
            [{ kind: "embeddings", names: names(150, 10) }],
            COMFYUI_DESCRIBE_NAMES,
            COMFYUI_DESCRIBE_BYTES,
        );
        expect(small[0]).toMatchObject({ total: 150, truncated: false });
    });
});

describe("a record that announces a service this build reads differently", () => {
    it("keeps a ComfyUI it can read and drops what it does not know about it", () => {
        const service = comfyuiServiceRecord(stats, [{ kind: "loras", names: ["a"] }]);
        const read = readMeshNodeRecord({
            ...record({ comfyui: service }),
            services: { comfyui: { ...service, queue: 3 }, futureService: { port: 1 } },
        });
        expect(read?.services).toEqual({ comfyui: service });
    });

    it("drops a ComfyUI it cannot read and keeps the rest of the node", () => {
        const read = readMeshNodeRecord({
            ...record({}),
            services: { comfyui: { port: 8188 } },
        });
        expect(read).toEqual(record({}));
    });

    it("still refuses a record that is not one", () => {
        expect(readMeshNodeRecord({ ...record({}), name: "" })).toBeNull();
        expect(readMeshNodeRecord({ ...record({}), services: "comfyui" })).toBeNull();
        expect(readMeshNodeRecord(null)).toBeNull();
    });
});
