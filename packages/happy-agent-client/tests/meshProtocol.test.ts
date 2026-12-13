import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import { HappyAgentClient } from "../sources/HappyAgentClient.js";
import { healthResponseSchema } from "../sources/protocol/daemon.js";
import {
    meshTransferUpdatedPayloadSchema,
    meshUpdatedPayloadSchema,
    type HappyAgentEvent,
} from "../sources/protocol/events.js";
import { HappyAgentApiError } from "../sources/HappyAgentApiError.js";
import {
    meshInvitationCancelResponseSchema,
    meshInvitationCreateResponseSchema,
    meshInvitationListResponseSchema,
    meshLinksSchema,
    meshLinksUpdateRequestSchema,
    meshLinksUpdateResponseSchema,
    meshNodeListResponseSchema,
    meshNodeRemoveResponseSchema,
    meshPairingAcceptResponseSchema,
    meshPhoneReportRequestSchema,
    meshPhoneReportResponseSchema,
    meshTransferCancelResponseSchema,
    meshTransferFilesResponseSchema,
    meshTransferListResponseSchema,
    meshWakeResponseSchema,
    type MeshInvitationCreateResponse,
    type MeshLinks,
    type MeshLinksUpdateResponse,
    type MeshNodeListResponse,
    type MeshNodeRemoveResponse,
    type MeshPairingAcceptResponse,
    type MeshPhoneReportResponse,
    type MeshTransfer,
    type MeshTransferFilesResponse,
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

const created: MeshInvitationCreateResponse = {
    invitation: {
        invitationId: "TA2pURd831F31XaEZis-Jw",
        nodeId: "mac",
        name: "Steve's Mac",
        createdAt: 1764400000000,
        expiresAt: 1764400600000,
        addresses: ["100.72.10.5:24780", "192.168.1.20:24780"],
        loopbackOnly: false,
    },
    code: "HPAIR1D4G2J8EXAMPLE",
};
const accepted: MeshPairingAcceptResponse = {
    nodeId: "mac",
    name: "Steve's Mac",
    address: "100.72.10.5:24780",
    online: true,
};
const removed: MeshNodeRemoveResponse = {
    nodeId: "pc",
    removed: true,
    peerForgot: false,
    peerOutcome: "unreachable",
    message: "Node pc was removed here. It could not be told.",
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

    it("says where each peer comes from and whether it can be removed, when the daemon knows", () => {
        const marked = structuredClone(registry) as MeshNodeListResponse;
        marked.nodes[1] = { ...marked.nodes[1]!, source: "pairing", removable: true };
        expect(Value.Check(meshNodeListResponseSchema, marked)).toBe(true);
        // A daemon without pairing sends neither field, and a later one may name a new source.
        expect(Value.Check(meshNodeListResponseSchema, registry)).toBe(true);
        marked.nodes[1] = { ...marked.nodes[1]!, source: "provisioned", removable: false };
        expect(Value.Check(meshNodeListResponseSchema, marked)).toBe(true);
        expect(
            Value.Check(meshNodeListResponseSchema, {
                ...registry,
                nodes: [{ ...registry.nodes[1], removable: "yes" }],
            }),
        ).toBe(false);
    });

    it("opens, lists, and cancels invitations", async () => {
        expect(Value.Check(meshInvitationCreateResponseSchema, created)).toBe(true);
        const { instance, requests } = client((url, init) =>
            init?.method === "POST"
                ? Response.json(created, { status: 201 })
                : init?.method === "DELETE"
                  ? Response.json({
                        invitationId: created.invitation.invitationId,
                        cancelled: true,
                    })
                  : Response.json({ invitations: [created.invitation] }),
        );
        await expect(instance.createMeshInvitation()).resolves.toEqual(created);
        const listed = await instance.listMeshInvitations();
        expect(Value.Check(meshInvitationListResponseSchema, listed)).toBe(true);
        // The code is returned once; a listed invitation never carries it.
        expect(JSON.stringify(listed)).not.toContain(created.code);
        const cancelled = await instance.cancelMeshInvitation(created.invitation.invitationId);
        expect(Value.Check(meshInvitationCancelResponseSchema, cancelled)).toBe(true);
        expect(requests).toEqual([
            { url: "http://main/v0/mesh/pairing/invitations", method: "POST", body: {} },
            { url: "http://main/v0/mesh/pairing/invitations", method: "GET", body: undefined },
            {
                url: "http://main/v0/mesh/pairing/invitations/TA2pURd831F31XaEZis-Jw",
                method: "DELETE",
                body: undefined,
            },
        ]);
        await expect(instance.cancelMeshInvitation("../nodes/pc")).rejects.toThrow(
            "invitation ID is invalid",
        );
        expect(requests).toHaveLength(3);
    });

    it("joins the device that created a code, and reports why a code cannot be used", async () => {
        expect(Value.Check(meshPairingAcceptResponseSchema, accepted)).toBe(true);
        const { instance, requests } = client(() => Response.json(accepted));
        await expect(instance.acceptMeshInvitation(created.code)).resolves.toEqual(accepted);
        expect(requests).toEqual([
            {
                url: "http://main/v0/mesh/pairing/accept",
                method: "POST",
                body: { code: created.code },
            },
        ]);
        const refusing = client(() =>
            Response.json(
                {
                    error: "This pairing code has expired. Create a new one on the other device.",
                    code: "invalid_invitation",
                    reason: "expired",
                },
                { status: 400 },
            ),
        );
        const failure = await refusing.instance
            .acceptMeshInvitation(created.code)
            .catch((error) => error);
        expect(failure).toBeInstanceOf(HappyAgentApiError);
        expect(failure).toMatchObject({
            status: 400,
            code: "invalid_invitation",
            body: { reason: "expired" },
        });
    });

    it("removes a node and says whether the other side forgot too", async () => {
        expect(Value.Check(meshNodeRemoveResponseSchema, removed)).toBe(true);
        // An outcome a later daemon adds is still a readable answer; `peerForgot` decides.
        expect(
            Value.Check(meshNodeRemoveResponseSchema, { ...removed, peerOutcome: "queued" }),
        ).toBe(true);
        const { instance, requests } = client(() => Response.json(removed));
        await expect(instance.removeMeshNode("pc")).resolves.toEqual(removed);
        expect(requests).toEqual([
            { url: "http://main/v0/mesh/nodes/pc", method: "DELETE", body: undefined },
        ]);
        await expect(instance.removeMeshNode("../pairing")).rejects.toThrow("node ID is invalid");
        expect(requests).toHaveLength(1);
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
        // Pairing is its own flag: a daemon may serve the mesh without it.
        expect(
            Value.Check(healthResponseSchema, {
                ...health,
                capabilities: { mesh: true, meshPairing: true },
            }),
        ).toBe(true);
        expect(
            Value.Check(healthResponseSchema, { ...health, capabilities: { meshPairing: 1 } }),
        ).toBe(false);
    });
});

const transfer: MeshTransfer = {
    id: "tz4a98xxat96iws9zmbrgj3a",
    direction: "incoming",
    nodeId: "pc",
    source: "~/happy/Tasks/render_the_title_frames/frames",
    destination: "/Users/steve/Happy/Inbox/pc/frames",
    kind: "directory",
    ifExists: "fail",
    state: "running",
    error: null,
    filesDone: 2,
    filesFailed: 0,
    filesTotal: 3,
    bytesDone: 4194304,
    bytesTotal: 6291456,
    createdAt: 1755400000000,
    updatedAt: 1755400002000,
    finishedAt: null,
};
const files: MeshTransferFilesResponse = {
    files: [
        {
            path: "frames/0001.png",
            destination: "/Users/steve/Happy/Inbox/pc/frames/0001.png",
            size: 2097152,
            sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
            status: "transferred",
            error: null,
        },
        {
            path: "frames/0002.png",
            destination: null,
            size: 2097152,
            sha256: null,
            status: "failed",
            error: "It changed on the sending node while it was being transferred.",
        },
    ],
    nextOffset: 200,
};

describe("mesh file transfers", () => {
    it("reads the transfer registry and one transfer's files, page by page", async () => {
        expect(Value.Check(meshTransferListResponseSchema, { transfers: [transfer] })).toBe(true);
        expect(Value.Check(meshTransferFilesResponseSchema, files)).toBe(true);
        const { instance, requests } = client((url) =>
            Response.json(url.includes("/files") ? files : { transfers: [transfer] }),
        );
        await expect(instance.listMeshTransfers()).resolves.toEqual({ transfers: [transfer] });
        await expect(instance.listMeshTransferFiles(transfer.id)).resolves.toEqual(files);
        await instance.listMeshTransferFiles(transfer.id, { offset: 200 });
        expect(requests).toEqual([
            { url: "http://main/v0/mesh/transfers", method: "GET", body: undefined },
            {
                url: `http://main/v0/mesh/transfers/${transfer.id}/files`,
                method: "GET",
                body: undefined,
            },
            {
                url: `http://main/v0/mesh/transfers/${transfer.id}/files?offset=200`,
                method: "GET",
                body: undefined,
            },
        ]);
        await expect(instance.listMeshTransferFiles("../nodes")).rejects.toThrow("ID is invalid");
        await expect(instance.listMeshTransferFiles(transfer.id, { offset: -1 })).rejects.toThrow(
            "offset is invalid",
        );
        expect(requests).toHaveLength(3);
    });

    it("cancels a transfer and returns its record", async () => {
        const cancelled = { ...transfer, state: "cancelled", finishedAt: 1755400003000 };
        expect(Value.Check(meshTransferCancelResponseSchema, { transfer: cancelled })).toBe(true);
        const { instance, requests } = client(() => Response.json({ transfer: cancelled }));
        await expect(instance.cancelMeshTransfer(transfer.id)).resolves.toEqual({
            transfer: cancelled,
        });
        expect(requests).toEqual([
            {
                url: `http://main/v0/mesh/transfers/${transfer.id}/cancel`,
                method: "POST",
                body: {},
            },
        ]);
        await expect(instance.cancelMeshTransfer("../../config")).rejects.toThrow("ID is invalid");
        expect(requests).toHaveLength(1);
    });

    it("tolerates a newer daemon's states and fields, and requires what clients rely on", () => {
        // A state or policy a later daemon adds is still a readable record.
        expect(
            Value.Check(meshTransferListResponseSchema, {
                transfers: [{ ...transfer, state: "verifying", ifExists: "merge", added: true }],
            }),
        ).toBe(true);
        const { bytesDone: _bytesDone, ...withoutProgress } = transfer;
        expect(Value.Check(meshTransferListResponseSchema, { transfers: [withoutProgress] })).toBe(
            false,
        );
        expect(
            Value.Check(meshTransferListResponseSchema, {
                transfers: [{ ...transfer, direction: "sideways" }],
            }),
        ).toBe(false);
    });

    it("types one transfer's complete record as the mesh.transfer.updated event", () => {
        const event: HappyAgentEvent = {
            cursor: "01900000-0000-7000-8000-000000000002",
            type: "mesh.transfer.updated",
            occurredAt: 1,
            payload: { transfer },
        };
        expect(Value.Check(meshTransferUpdatedPayloadSchema, event.payload)).toBe(true);
        expect(Value.Check(meshTransferUpdatedPayloadSchema, { transfer: {} })).toBe(false);
    });

    it("is detected through a health capability of its own", () => {
        const health = {
            healthy: true,
            ready: true,
            status: "ready",
            version: { protocol: 36, daemon: "2026.11.3" },
        };
        expect(
            Value.Check(healthResponseSchema, {
                ...health,
                capabilities: { mesh: true, meshTransfers: true },
            }),
        ).toBe(true);
        expect(
            Value.Check(healthResponseSchema, { ...health, capabilities: { meshTransfers: 1 } }),
        ).toBe(false);
    });
});

describe("mesh device-map links protocol", () => {
    const links: MeshLinks = {
        peers: [{ nodeId: "pc", name: "Gaming PC", platform: "win32", peerControlsThis: false }],
        phones: [
            {
                deviceId: "dv3n8k1m5q9r2t6w0y4z7a1c",
                phoneId: "p123456789012345678901234",
                name: "Steve's iPhone",
                platform: "ios",
                computers: [
                    {
                        nodeId: "mac",
                        deviceId: "dv3n8k1m5q9r2t6w0y4z7a1c",
                        name: "Steve's Mac",
                        platform: "darwin",
                    },
                ],
            },
        ],
        pending: [{ a: "mac", b: "pc", want: "bControlsA", waitingFor: ["pc"] }],
    };

    it("accepts peerControlsThis and optional record.links on nodes", () => {
        const withLinks: MeshNodeListResponse = {
            ...registry,
            nodes: [
                {
                    ...registry.nodes[0]!,
                    record: { ...registry.nodes[0]!.record!, links },
                },
                {
                    ...registry.nodes[1]!,
                    peerControlsThis: false,
                },
            ],
        };
        expect(Value.Check(meshLinksSchema, links)).toBe(true);
        expect(Value.Check(meshNodeListResponseSchema, withLinks)).toBe(true);
        expect(Value.Check(meshUpdatedPayloadSchema, withLinks)).toBe(true);
        expect(
            Value.Check(meshNodeListResponseSchema, {
                ...registry,
                nodes: [registry.nodes[0]!, { ...registry.nodes[1]!, peerControlsThis: "yes" }],
            }),
        ).toBe(false);
    });

    it("validates PUT /v0/mesh/links and PUT /v0/mesh/phone schemas and client methods", async () => {
        const calls: Array<{ url: string; method: string; body: unknown }> = [];
        const linksReply: MeshLinksUpdateResponse = { a: "done", b: "pending", failed: null };
        const phoneReply: MeshPhoneReportResponse = links.phones[0]!;
        const client = new HappyAgentClient({
            endpoint: "http://agent.test",
            fetch: async (input, init) => {
                const url = String(input);
                const method = init?.method ?? "GET";
                const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
                calls.push({ url, method, body });
                return new Response(
                    JSON.stringify(url.endsWith("/v0/mesh/phone") ? phoneReply : linksReply),
                    { status: 200, headers: { "content-type": "application/json" } },
                );
            },
        });
        const linksReq = {
            a: "mac",
            b: "pc",
            want: "aControlsB" as const,
            idempotencyKey: "k1",
        };
        expect(Value.Check(meshLinksUpdateRequestSchema, linksReq)).toBe(true);
        const res = await client.setMeshLinks(linksReq);
        expect(Value.Check(meshLinksUpdateResponseSchema, res)).toBe(true);
        expect(res).toEqual(linksReply);

        const phoneReq = {
            phoneId: "p123456789012345678901234",
            name: "Steve's iPhone",
            platform: "ios",
            computers: links.phones[0]!.computers,
        };
        expect(Value.Check(meshPhoneReportRequestSchema, phoneReq)).toBe(true);
        const reported = await client.reportMeshPhone(phoneReq);
        expect(Value.Check(meshPhoneReportResponseSchema, reported)).toBe(true);
        expect(reported).toEqual(phoneReply);
        expect(calls).toEqual([
            { url: "http://agent.test/v0/mesh/links", method: "PUT", body: linksReq },
            { url: "http://agent.test/v0/mesh/phone", method: "PUT", body: phoneReq },
        ]);
    });
});
