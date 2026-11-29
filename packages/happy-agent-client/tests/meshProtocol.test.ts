import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import { HappyAgentClient } from "../sources/HappyAgentClient.js";
import { healthResponseSchema } from "../sources/protocol/daemon.js";
import { meshUpdatedPayloadSchema, type HappyAgentEvent } from "../sources/protocol/events.js";
import {
    meshNodeListResponseSchema,
    meshWakeResponseSchema,
    type MeshNodeListResponse,
    type MeshWakeResponse,
} from "../sources/protocol/mesh.js";

const registry: MeshNodeListResponse = {
    version: "01900000-0000-7000-8000-000000000001",
    nodes: [
        {
            nodeId: "mac",
            self: true,
            online: true,
            since: 1755400000000,
            recordedAt: 1755400000500,
            wakeable: true,
            record: {
                name: "Steve's Mac",
                platform: "darwin",
                arch: "arm64",
                hostname: "steves-mac.local",
                version: "2026.11.3",
                cpu: { model: "Apple M4 Pro", cores: 14 },
                memoryBytes: 68719476736,
                gpus: [{ name: "Apple M4 Pro", vendor: "apple", vramBytes: null }],
                services: {},
                interfaces: [
                    {
                        name: "en0",
                        address: "192.168.1.20",
                        netmask: "255.255.255.0",
                        broadcast: "192.168.1.255",
                        mac: "a4:83:e7:12:34:56",
                    },
                ],
                tailscale: ["100.72.10.5"],
            },
        },
        // A configured peer that has never connected: listed, with nothing known about it.
        {
            nodeId: "pc",
            self: false,
            online: false,
            since: null,
            record: null,
            recordedAt: null,
            wakeable: false,
        },
    ],
};
const woken: MeshWakeResponse = {
    nodeId: "pc",
    sent: true,
    outcome: "sent",
    message: "A magic packet for node pc was sent by node nas.",
    attempts: [
        { nodeId: "mac", self: true, outcome: "no_interface_on_subnet", packets: [] },
        {
            nodeId: "nas",
            self: false,
            outcome: "sent",
            packets: [
                {
                    interface: "eth0",
                    address: "192.168.1.9",
                    mac: "d8:bb:c1:12:34:56",
                    destinations: ["192.168.1.255:9", "255.255.255.255:9"],
                },
            ],
        },
    ],
};

function client(answer: (url: string, init: RequestInit | undefined) => Response) {
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    const instance = new HappyAgentClient({
        endpoint: "http://main",
        token: "main-token",
        fetch: async (input, init) => {
            expect(new Headers(init?.headers).get("authorization")).toBe("Bearer main-token");
            requests.push({
                url: input.toString(),
                method: init?.method ?? "GET",
                body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
            });
            return answer(input.toString(), init);
        },
    });
    return { instance, requests };
}

describe("the mesh", () => {
    it("reads the registry of this node and its peers", async () => {
        expect(Value.Check(meshNodeListResponseSchema, registry)).toBe(true);
        const { instance, requests } = client(() => Response.json(registry));
        await expect(instance.listMeshNodes()).resolves.toEqual(registry);
        expect(requests).toEqual([
            { url: "http://main/v0/mesh/nodes", method: "GET", body: undefined },
        ]);
    });

    it("tolerates a newer daemon's services and fields, and requires what clients rely on", () => {
        const newer = structuredClone(registry) as unknown as {
            added?: boolean;
            nodes: Array<{ record: Record<string, unknown> | null }>;
        };
        newer.added = true;
        newer.nodes[0]!.record!.services = { comfyui: { port: 8188 } };
        newer.nodes[0]!.record!.added = true;
        expect(Value.Check(meshNodeListResponseSchema, newer)).toBe(true);
        expect(Value.Check(meshNodeListResponseSchema, { nodes: registry.nodes })).toBe(false);
        expect(
            Value.Check(meshNodeListResponseSchema, {
                ...registry,
                nodes: [{ ...registry.nodes[1], online: "no" }],
            }),
        ).toBe(false);
    });

    it("asks the daemon to wake a node and returns who sent what", async () => {
        expect(Value.Check(meshWakeResponseSchema, woken)).toBe(true);
        // An outcome a later daemon adds is still a readable answer; `sent` decides success.
        expect(
            Value.Check(meshWakeResponseSchema, {
                ...woken,
                sent: false,
                outcome: "asleep_forever",
            }),
        ).toBe(true);
        const { instance, requests } = client(() => Response.json(woken));
        await expect(instance.wakeMeshNode("pc")).resolves.toEqual(woken);
        expect(requests).toEqual([
            { url: "http://main/v0/mesh/nodes/pc/wake", method: "POST", body: {} },
        ]);
        await expect(instance.wakeMeshNode("../config")).rejects.toThrow("node ID is invalid");
        expect(requests).toHaveLength(1);
    });

    it("types the complete registry as the mesh.updated event", () => {
        const event: HappyAgentEvent = {
            cursor: registry.version,
            type: "mesh.updated",
            occurredAt: 1,
            payload: registry,
        };
        expect(Value.Check(meshUpdatedPayloadSchema, event.payload)).toBe(true);
        expect(Value.Check(meshUpdatedPayloadSchema, { nodes: [] })).toBe(false);
    });

    it("is detected through a health capability, which older daemons omit", () => {
        const health = {
            healthy: true,
            ready: true,
            status: "ready",
            version: { protocol: 36, daemon: "2026.11.3" },
        };
        expect(Value.Check(healthResponseSchema, health)).toBe(true);
        expect(Value.Check(healthResponseSchema, { ...health, capabilities: { mesh: true } })).toBe(
            true,
        );
        expect(
            Value.Check(healthResponseSchema, { ...health, capabilities: { mesh: "yes" } }),
        ).toBe(false);
    });
});
