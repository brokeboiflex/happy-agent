import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
    createServer as createHttpServer,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
    meshLinksUpdateResponseSchema,
    meshNodeListResponseSchema,
    meshPhoneReportResponseSchema,
    type MeshInvitationCreateResponse,
    type MeshLinksUpdateResponse,
    type MeshNodeListResponse,
    type MeshPhoneReportResponse,
} from "../../happy-agent-client/sources/protocol/mesh.js";
import {
    httpPhoneTransport,
    startPhonePairing,
    type PairedPhone,
} from "../../happy-agent-modules/tests/mobileConnector/support/fakePhone.js";

const running: AgentGym[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    await Promise.all(running.splice(0).map((gym) => gym.dispose()));
});

type Command = { name: string; arguments: Record<string, unknown> };

async function freePort(): Promise<number> {
    const server = createNetServer();
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return address.port;
}

const COMFYUI_FIXTURES = join(
    import.meta.dirname,
    "../../happy-agent-modules/tests/comfyui/fixtures",
);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Minimal ComfyUI stub serving status, models, and a `LoadImage -> SaveImage` workflow. */
async function startComfyuiStub(): Promise<{ url: string; close: () => Promise<void> }> {
    const port = await freePort();
    const inputs = new Map<string, Buffer>();
    const outputs = new Map<string, Buffer>();
    const prompts = new Map<string, Record<string, { class_type: string; inputs: any }>>();
    const history = new Map<string, unknown>();
    let number = 0;
    const historyTemplate = Object.values(
        JSON.parse(readFileSync(join(COMFYUI_FIXTURES, "history-scaled-upload.json"), "utf8")).body,
    )[0] as any;
    const submitTemplate = JSON.parse(
        readFileSync(join(COMFYUI_FIXTURES, "submit-accepted.json"), "utf8"),
    ).body;
    const uploadTemplate = JSON.parse(
        readFileSync(join(COMFYUI_FIXTURES, "upload.json"), "utf8"),
    ).body;
    const readBody = async (req: IncomingMessage): Promise<Buffer> => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        return Buffer.concat(chunks);
    };
    const json = (res: ServerResponse, status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
    };
    const handle = async (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const route = `${req.method} ${url.pathname}`;
        if (route === "GET /system_stats") {
            return json(res, 200, {
                system: { comfyui_version: "0.46.0" },
                devices: [
                    {
                        name: "cuda:0 Stub GPU",
                        type: "cuda",
                        vram_total: 8_589_934_592,
                        vram_free: 6_442_450_944,
                    },
                ],
            });
        }
        if (route === "GET /queue") {
            return json(res, 200, { queue_running: [], queue_pending: [] });
        }
        if (route === "GET /models") {
            return json(res, 200, ["checkpoints"]);
        }
        if (route === "GET /models/checkpoints") {
            return json(res, 200, ["sd_xl_base_1.0.safetensors"]);
        }
        if (req.method === "GET" && url.pathname.startsWith("/models/")) {
            return json(res, 200, []);
        }
        if (route === "POST /upload/image") {
            const form = await new Request("http://127.0.0.1/upload/image", {
                method: "POST",
                headers: { "content-type": req.headers["content-type"] ?? "" },
                body: new Uint8Array(await readBody(req)),
            }).formData();
            const image = form.get("image") as File;
            const subfolder = String(form.get("subfolder") ?? "");
            const key = subfolder === "" ? image.name : `${subfolder}/${image.name}`;
            inputs.set(key, Buffer.from(await image.arrayBuffer()));
            return json(res, 200, { ...uploadTemplate, name: image.name, subfolder });
        }
        if (route === "POST /prompt") {
            const asked = JSON.parse((await readBody(req)).toString("utf8"));
            const workflow = asked.prompt as Record<string, { class_type: string; inputs: any }>;
            const promptId = typeof asked.prompt_id === "string" ? asked.prompt_id : randomUUID();
            prompts.set(promptId, workflow);
            number++;
            const [saveNode, save] = Object.entries(workflow).find(
                ([, node]) => node.class_type === "SaveImage",
            )!;
            const loader = workflow[save.inputs.images[0]]!;
            const prefix = String(save.inputs.filename_prefix);
            const subfolder = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
            const filename = `${prefix.slice(prefix.lastIndexOf("/") + 1)}_00001_.png`;
            outputs.set(`${subfolder}/${filename}`, inputs.get(loader.inputs.image)!);
            history.set(promptId, {
                ...historyTemplate,
                prompt: [number, promptId, workflow, {}, [saveNode]],
                outputs: { [saveNode]: { images: [{ filename, subfolder, type: "output" }] } },
                status: {
                    ...historyTemplate.status,
                    messages: historyTemplate.status.messages.map(
                        ([event, data]: [string, any]) => [event, { ...data, prompt_id: promptId }],
                    ),
                },
            });
            return json(res, 200, { ...submitTemplate, prompt_id: promptId, number });
        }
        if (req.method === "GET" && url.pathname.startsWith("/history/")) {
            const promptId = decodeURIComponent(url.pathname.slice("/history/".length));
            const entry = history.get(promptId);
            return json(res, 200, entry === undefined ? {} : { [promptId]: entry });
        }
        if (route === "GET /view") {
            const bytes = outputs.get(
                `${url.searchParams.get("subfolder") ?? ""}/${url.searchParams.get("filename") ?? ""}`,
            );
            if (bytes === undefined || url.searchParams.get("type") !== "output") {
                res.writeHead(404);
                return res.end();
            }
            res.writeHead(200, { "content-type": "image/png" });
            return res.end(bytes);
        }
        return json(res, 404, {});
    };
    const server: Server = createHttpServer((req, res) => {
        handle(req, res).catch(() => {
            res.writeHead(500);
            res.end();
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolve());
    });
    const close = async () => await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanups.push(close);
    return { url: `http://127.0.0.1:${String(port)}`, close };
}

interface DaemonFixture {
    readonly gym: AgentGym;
    readonly commands: Command[];
    readonly chiefId: string;
    readonly publicPort?: number;
}

async function startDaemon(options: {
    name: string;
    comfyuiUrl?: string;
    withPublicMobile?: boolean;
    extraConfig?: string;
    peerPort?: number;
}): Promise<DaemonFixture> {
    const peerPort = options.peerPort ?? (await freePort());
    const publicPort = options.withPublicMobile ? await freePort() : undefined;
    const commands: Command[] = [];
    const lines =
        options.extraConfig !== undefined
            ? [options.extraConfig.trimEnd()]
            : [`[peer_messaging]`, `host = "127.0.0.1"`, `port = ${String(peerPort)}`];
    if (options.comfyuiUrl !== undefined) {
        lines.push(`[comfyui]`, `enabled = true`, `url = "${options.comfyuiUrl}"`);
    }
    if (publicPort !== undefined) {
        lines.push(
            `[api]`,
            `public_port = ${String(publicPort)}`,
            `public_url = "https://agent-${String(publicPort)}.example.com:8443"`,
        );
    }
    const gym = await createAgentGym({
        config: `${lines.join("\n")}\n`,
        permissionMode: "full_access",
        timeoutMs: 20_000,
        inference: (request) => {
            if (request.sessionId.startsWith("naming:"))
                return { content: [{ type: "text", text: "Device map task" }] };
            const command = commands.shift();
            return command === undefined
                ? { content: [{ type: "text", text: `Completed on ${options.name}.` }] }
                : { content: [{ type: "tool_call", ...command }] };
        },
    });
    running.push(gym);
    await gym.raw.ok("PATCH", "/v0/config", { node: { name: options.name } });
    const chief = (await gym.client.listBots()).bots.find(
        (bot) => bot.isAdmin && bot.status === "active",
    )!;
    return {
        gym,
        commands,
        chiefId: chief.agent.id,
        ...(publicPort === undefined ? {} : { publicPort }),
    };
}

async function runTool(
    f: DaemonFixture,
    name: string,
    args: Record<string, unknown>,
    actingId = f.chiefId,
): Promise<string> {
    f.commands.push({ name, arguments: args });
    await f.gym.send(`Use ${name} for this device map verification.`, {
        sessionId: actingId,
        permissionMode: "full_access",
    });
    return f.gym.inference.toolResults().at(-1)!.text;
}

async function meshNodes(gym: AgentGym): Promise<MeshNodeListResponse> {
    const list = await gym.raw.ok<MeshNodeListResponse>("GET", "/v0/mesh/nodes");
    expect(Value.Check(meshNodeListResponseSchema, list)).toBe(true);
    return list;
}

async function pairCode(
    inviter: AgentGym,
    joiner: AgentGym,
): Promise<{ inviterId: string; joinerId: string }> {
    const created = await inviter.raw.post<MeshInvitationCreateResponse>(
        "/v0/mesh/pairing/invitations",
        {},
    );
    expect(created.status).toBe(201);
    const accepted = await joiner.raw.post("/v0/mesh/pairing/accept", { code: created.body.code });
    expect(accepted.status).toBe(200);
    const inviterId = created.body.invitation.nodeId;
    const joinerId = (await meshNodes(joiner)).nodes.find((n) => n.self)!.nodeId!;
    // Wait until both sides see each other online with announced records carrying `links`.
    await inviter.waitUntil(async () => {
        const list = await meshNodes(inviter);
        const p = list.nodes.find((n) => n.nodeId === joinerId);
        return p?.online && p.record?.links !== undefined ? p : undefined;
    }, `inviter to receive ${joinerId}'s record`);
    await joiner.waitUntil(async () => {
        const list = await meshNodes(joiner);
        const p = list.nodes.find((n) => n.nodeId === inviterId);
        return p?.online && p.record?.links !== undefined ? p : undefined;
    }, `joiner to receive ${inviterId}'s record`);
    return { inviterId, joinerId };
}

async function putLinks(
    gym: AgentGym,
    body: {
        a: string;
        b: string;
        want: "both" | "aControlsB" | "bControlsA" | "none";
        idempotencyKey: string;
    },
): Promise<MeshLinksUpdateResponse> {
    const res = await gym.raw.ok<MeshLinksUpdateResponse>("PUT", "/v0/mesh/links", body);
    expect(Value.Check(meshLinksUpdateResponseSchema, res)).toBe(true);
    return res;
}

async function pairPhone(
    gym: AgentGym,
    publicPort: number,
    deviceName: string,
): Promise<PairedPhone> {
    const phoneOrigin = `http://127.0.0.1:${String(publicPort)}`;
    const started = await gym.http.ok<{
        mobileConnector: { pairing: { id: string; qr: string | null } };
    }>("POST", "/v0/mobile-connector/pairing");
    const session = await startPhonePairing(
        started.mobileConnector.pairing.qr!,
        httpPhoneTransport(phoneOrigin),
        {
            name: deviceName,
            platform: "ios",
        },
    );
    const confirming = session.confirm();
    await gym.waitUntil(async () => {
        const current = await gym.http.ok<{
            mobileConnector: { pairing: { mobileConfirmed: boolean } };
        }>("GET", "/v0/mobile-connector");
        return current.mobileConnector.pairing.mobileConfirmed ? current : undefined;
    }, "phone to confirm emoji");
    await gym.http.ok("POST", "/v0/mobile-connector/pairing/confirm", {
        pairingId: started.mobileConnector.pairing.id,
    });
    return await confirming;
}

async function phoneHttp(
    publicPort: number,
    method: string,
    path: string,
    token: string,
    body?: unknown,
): Promise<{ status: number; body: unknown }> {
    const res = await fetch(`http://127.0.0.1:${String(publicPort)}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
}

describe("mesh device map links, access control, pending sync, and phones", () => {
    it("enforces one-way control across delegation, transfers, ComfyUI, and peer messaging while keeping link procedures and outOfReach semantics", async () => {
        const comfyA = await startComfyuiStub();
        const comfyB = await startComfyuiStub();
        const A = await startDaemon({ name: "Studio Mac", comfyuiUrl: comfyA.url });
        const B = await startDaemon({ name: "Render PC", comfyuiUrl: comfyB.url });

        const { inviterId: idA, joinerId: idB } = await pairCode(A.gym, B.gym);

        // Wait until both nodes announce ComfyUI in their peer records.
        await A.gym.waitUntil(async () => {
            const p = (await meshNodes(A.gym)).nodes.find((n) => n.nodeId === idB);
            return p?.record?.services && "comfyui" in p.record.services ? p : undefined;
        }, "A to see B's ComfyUI");
        await B.gym.waitUntil(async () => {
            const p = (await meshNodes(B.gym)).nodes.find((n) => n.nodeId === idA);
            return p?.record?.services && "comfyui" in p.record.services ? p : undefined;
        }, "B to see A's ComfyUI");

        // Existing/new pairing starts both ways (`peerControlsThis: true`).
        expect((await meshNodes(A.gym)).nodes.find((n) => n.nodeId === idB)?.peerControlsThis).toBe(
            true,
        );
        expect((await meshNodes(B.gym)).nodes.find((n) => n.nodeId === idA)?.peerControlsThis).toBe(
            true,
        );

        // Set A -> B only on A.
        expect(
            await putLinks(A.gym, {
                a: idA,
                b: idB,
                want: "aControlsB",
                idempotencyKey: "k-oneway",
            }),
        ).toEqual({ a: "done", b: "done", failed: null });

        // Wait until B has received A's updated record with peerControlsThis: false for B.
        await B.gym.waitUntil(async () => {
            const p = (await meshNodes(B.gym)).nodes.find((n) => n.nodeId === idA);
            const entry = p?.record?.links?.peers.find((peer) => peer.nodeId === idB);
            return entry?.peerControlsThis === false ? entry : undefined;
        }, "B to receive A's updated control flag");

        // `list_nodes` shows both directions clearly on A and on B.
        const listOnA = JSON.parse(await runTool(A, "list_nodes", {})) as {
            nodes: Array<{
                nodeId: string | null;
                thisControlsPeer: boolean | null;
                peerControlsThis: boolean | null;
            }>;
        };
        expect(listOnA.nodes.find((n) => n.nodeId === idB)).toMatchObject({
            thisControlsPeer: true,
            peerControlsThis: false,
        });
        const listOnB = JSON.parse(await runTool(B, "list_nodes", {})) as {
            nodes: Array<{
                nodeId: string | null;
                thisControlsPeer: boolean | null;
                peerControlsThis: boolean | null;
            }>;
        };
        expect(listOnB.nodes.find((n) => n.nodeId === idA)).toMatchObject({
            thisControlsPeer: false,
            peerControlsThis: true,
        });

        // B's delegation, transfer, ComfyUI, and peer messaging calls into A are refused.
        const expectedRefusal =
            "Studio Mac does not let this computer use it. Change it in Settings › Devices.";

        const bDelegate = await runTool(B, "delegate_to_node", {
            node_id: idA,
            title: "Should fail",
            text: "Try to run on Studio Mac.",
        });
        expect(bDelegate).toContain(expectedRefusal);

        const bListAgents = await runTool(B, "list_node_agents", { node_id: idA });
        expect(bListAgents).toContain(expectedRefusal);

        const fileOnA = join(A.gym.workspacePath, "from-a.txt");
        await writeFile(fileOnA, "secret-from-a\n");
        const bFetch = await runTool(B, "fetch_from_node", { node_id: idA, path: fileOnA });
        expect(bFetch).toContain(expectedRefusal);

        const fileOnB = join(B.gym.workspacePath, "from-b.txt");
        await writeFile(fileOnB, "hello-from-b\n");
        const bSend = await runTool(B, "send_to_node", { node_id: idA, path: fileOnB });
        expect(bSend).toContain(expectedRefusal);

        const bComfy = await runTool(B, "comfyui_status", { node_id: idA });
        expect(bComfy).toContain(expectedRefusal);

        const bMsg = await runTool(B, "send_peer_agent_message", {
            node_id: idA,
            to_agent_id: A.chiefId,
            text: "Unauthorized peer message",
        });
        expect(bMsg).toContain("not acknowledged");

        // Meanwhile A's delegation, transfer (fetch), ComfyUI status, and peer messaging into B work!
        const aListAgents = await runTool(A, "list_node_agents", { node_id: idB });
        expect(aListAgents).toContain(B.chiefId);

        const aDelegate = await runTool(A, "delegate_to_node", {
            node_id: idB,
            title: "Authorized task",
            text: "Say hello from Render PC.",
            wait_seconds: 30,
        });
        expect(aDelegate).toContain("Completed on Render PC.");

        const aFetch = JSON.parse(
            await runTool(A, "fetch_from_node", {
                node_id: idB,
                path: fileOnB,
                destination: A.gym.workspacePath,
            }),
        ) as { transfer: { state: string } };
        expect(aFetch.transfer.state).toBe("completed");

        const aComfy = JSON.parse(await runTool(A, "comfyui_status", { node_id: idB })) as {
            nodes: Array<{ node_id: string; live: boolean; version: string | null }>;
        };
        expect(aComfy.nodes.find((n) => n.node_id === idB)).toMatchObject({
            live: true,
            version: "0.46.0",
        });

        const aMsg = JSON.parse(
            await runTool(A, "send_peer_agent_message", {
                node_id: idB,
                to_agent_id: B.chiefId,
                text: "Authorized message from A",
            }),
        ) as { accepted: boolean };
        expect(aMsg.accepted).toBe(true);

        // Link-level wake route still works from B even without control over A (no_interfaces or sent, never forbidden).
        const wakeFromB = await B.gym.raw.ok<{ nodeId: string; outcome: string }>(
            "POST",
            `/v0/mesh/nodes/${idA}/wake`,
            {},
        );
        expect(wakeFromB.nodeId).toBe(idA);

        // B asking for B -> A gets outOfReach (and preserves A -> B).
        expect(
            await putLinks(B.gym, { a: idB, b: idA, want: "both", idempotencyKey: "k-b-ask" }),
        ).toEqual({ a: "done", b: "outOfReach", failed: null });
        expect(
            await putLinks(B.gym, {
                a: idB,
                b: idA,
                want: "aControlsB",
                idempotencyKey: "k-b-flip",
            }),
        ).toEqual({ a: "outOfReach", b: "outOfReach", failed: null });
        // A -> B is still intact on B!
        expect((await meshNodes(B.gym)).nodes.find((n) => n.nodeId === idA)?.peerControlsThis).toBe(
            true,
        );

        // A grants B -> A.
        expect(
            await putLinks(A.gym, { a: idA, b: idB, want: "both", idempotencyKey: "k-a-grant" }),
        ).toEqual({ a: "done", b: "done", failed: null });
        await B.gym.waitUntil(async () => {
            const p = (await meshNodes(B.gym)).nodes.find((n) => n.nodeId === idA);
            const entry = p?.record?.links?.peers.find((peer) => peer.nodeId === idB);
            return entry?.peerControlsThis === true ? entry : undefined;
        }, "B to see A granted control");

        const bAgentsAfterGrant = await runTool(B, "list_node_agents", { node_id: idA });
        expect(bAgentsAfterGrant).toContain(A.chiefId);
    }, 60_000);

    it("queues pending changes for an offline peer, applies them automatically on reconnect, manages a third peer pair, and unlinks both ends on want: none", async () => {
        const A = await startDaemon({ name: "MacBook" });
        const B = await startDaemon({ name: "Studio PC" });
        const C = await startDaemon({ name: "Mac mini" });

        const { inviterId: idA, joinerId: idB } = await pairCode(A.gym, B.gym);
        const { joinerId: idC } = await pairCode(A.gym, C.gym);

        // Stop C, ask A for "only C uses A" (C's side must change from true -> false; A has reach).
        await C.gym.restart({
            whileStopped: async () => {
                await A.gym.waitUntil(async () => {
                    const p = (await meshNodes(A.gym)).nodes.find((n) => n.nodeId === idC);
                    return p?.online === false ? p : undefined;
                }, "A to see C offline");

                const res = await putLinks(A.gym, {
                    a: idA,
                    b: idC,
                    want: "bControlsA",
                    idempotencyKey: "k-c-pending",
                });
                expect(res).toEqual({ a: "done", b: "pending", failed: null });

                const selfLinks = (await meshNodes(A.gym)).nodes.find((n) => n.self)!.record!
                    .links!;
                expect(selfLinks.pending).toHaveLength(1);
                expect(selfLinks.pending[0]!.waitingFor).toEqual([idC]);
            },
        });

        // C is back up: with NO client call, A applies the pending change automatically!
        await A.gym.waitUntil(async () => {
            const list = await meshNodes(A.gym);
            const self = list.nodes.find((n) => n.self)!;
            const cNode = list.nodes.find((n) => n.nodeId === idC);
            const aOnC = cNode?.record?.links?.peers.find((p) => p.nodeId === idA);
            return self.record?.links?.pending.length === 0 && aOnC?.peerControlsThis === false
                ? true
                : undefined;
        }, "pending change to apply automatically once C reconnects");

        // Verify C itself persisted peerControlsThis: false for A.
        expect((await meshNodes(C.gym)).nodes.find((n) => n.nodeId === idA)?.peerControlsThis).toBe(
            false,
        );

        // C restores A's control so A has reach over both B and C, then A links (B, C) remotely!
        expect(
            await putLinks(C.gym, { a: idC, b: idA, want: "both", idempotencyKey: "k-c-restore" }),
        ).toEqual({ a: "done", b: "done", failed: null });
        await A.gym.waitUntil(async () => {
            const cNode = (await meshNodes(A.gym)).nodes.find((n) => n.nodeId === idC);
            const aOnC = cNode?.record?.links?.peers.find((p) => p.nodeId === idA);
            return aOnC?.peerControlsThis === true ? true : undefined;
        }, "A to see C restored control");

        // A pairs (B, C) remotely directly as one-way B -> C so C never briefly gets control over B!
        expect(
            await putLinks(A.gym, {
                a: idB,
                b: idC,
                want: "aControlsB",
                idempotencyKey: "k-link-bc",
            }),
        ).toEqual({ a: "done", b: "done", failed: null });
        await B.gym.waitUntil(async () => {
            const p = (await meshNodes(B.gym)).nodes.find((n) => n.nodeId === idC);
            return p?.online ? p : undefined;
        }, "B to see C online");
        await C.gym.waitUntil(async () => {
            const p = (await meshNodes(C.gym)).nodes.find((n) => n.nodeId === idB);
            const entry = p?.record?.links?.peers.find((peer) => peer.nodeId === idC);
            return p?.online && entry?.peerControlsThis === false ? p : undefined;
        }, "C to see B online with one-way B -> C control");
        expect((await meshNodes(B.gym)).nodes.find((n) => n.nodeId === idC)?.peerControlsThis).toBe(
            false,
        );
        expect((await meshNodes(C.gym)).nodes.find((n) => n.nodeId === idB)?.peerControlsThis).toBe(
            true,
        );
        expect(await runTool(C, "list_node_agents", { node_id: idB })).toContain(
            "Studio PC does not let this computer use it. Change it in Settings › Devices.",
        );

        // Unlink (B, C) from A via want: "none" — both B and C remove each other.
        expect(
            await putLinks(A.gym, { a: idB, b: idC, want: "none", idempotencyKey: "k-unlink-bc" }),
        ).toEqual({ a: "done", b: "done", failed: null });
        await B.gym.waitUntil(async () => {
            const p = (await meshNodes(B.gym)).nodes.find((n) => n.nodeId === idC);
            return p === undefined ? true : undefined;
        }, "B to remove C");
        await C.gym.waitUntil(async () => {
            const p = (await meshNodes(C.gym)).nodes.find((n) => n.nodeId === idB);
            return p === undefined ? true : undefined;
        }, "C to remove B");

        // Unlink direct pair (A, B) via want: "none" — both A and B remove each other.
        expect(
            await putLinks(A.gym, { a: idA, b: idB, want: "none", idempotencyKey: "k-unlink-ab" }),
        ).toEqual({ a: "done", b: "done", failed: null });
        expect((await meshNodes(A.gym)).nodes.find((n) => n.nodeId === idB)).toBeUndefined();
        await B.gym.waitUntil(async () => {
            const p = (await meshNodes(B.gym)).nodes.find((n) => n.nodeId === idA);
            return p === undefined ? true : undefined;
        }, "B to forget A");
    }, 60_000);

    it("stores phone reports in links.phones, propagates them to peers, and lets phones revoke only their own device", async () => {
        const A = await startDaemon({ name: "MacBook", withPublicMobile: true });
        const B = await startDaemon({ name: "Studio PC", withPublicMobile: true });
        const { inviterId: idA, joinerId: idB } = await pairCode(A.gym, B.gym);

        const phone1 = await pairPhone(A.gym, A.publicPort!, "Owner iPhone");
        const phone2 = await pairPhone(A.gym, A.publicPort!, "Owner iPad");
        const phone1OnB = await pairPhone(B.gym, B.publicPort!, "Owner iPhone");

        // Desktop credentials cannot call PUT /v0/mesh/phone.
        const desktopAttempt = await A.gym.raw.put("/v0/mesh/phone", {
            phoneId: "p-desktop",
            name: "Desktop",
            platform: "darwin",
            computers: [],
        });
        expect(desktopAttempt.status).toBe(403);

        // Phone 1 reports itself and all its computers (including an unlinked third computer).
        const reportBody = {
            phoneId: "phone-stable-uuid-1",
            name: "Owner iPhone",
            platform: "ios",
            computers: [
                { nodeId: idA, deviceId: phone1.deviceId, name: "MacBook", platform: "darwin" },
                {
                    nodeId: idB,
                    deviceId: phone1OnB.deviceId,
                    name: "Studio PC",
                    platform: "darwin",
                },
                {
                    nodeId: "unlinked-pc",
                    deviceId: "dv-unlinked",
                    name: "Home PC",
                    platform: "win32",
                },
            ],
        };
        const reported = await phoneHttp(
            A.publicPort!,
            "PUT",
            "/v0/mesh/phone",
            phone1.deviceToken,
            reportBody,
        );
        expect(reported.status).toBe(200);
        expect(Value.Check(meshPhoneReportResponseSchema, reported.body)).toBe(true);
        expect(reported.body as MeshPhoneReportResponse).toEqual({
            deviceId: phone1.deviceId,
            ...reportBody,
        });

        // Report appears in A's `links.phones` (phone 2 stays with phoneId: null).
        const aPhones = (await meshNodes(A.gym)).nodes.find((n) => n.self)!.record!.links!.phones;
        expect(aPhones).toEqual([
            { deviceId: phone1.deviceId, ...reportBody },
            {
                deviceId: phone2.deviceId,
                phoneId: null,
                name: "Owner iPad",
                platform: "ios",
                computers: [],
            },
        ]);

        // Report propagates to peer B's copy of A's record.
        await B.gym.waitUntil(async () => {
            const aOnB = (await meshNodes(B.gym)).nodes.find((n) => n.nodeId === idA);
            const p = aOnB?.record?.links?.phones.find((x) => x.deviceId === phone1.deviceId);
            return p?.phoneId === "phone-stable-uuid-1" && p.computers.length === 3 ? p : undefined;
        }, "B to receive A's updated phone report");

        // A paired phone can also call PUT /v0/mesh/links on a computer it is paired with.
        const phoneSetLinks = await phoneHttp(
            A.publicPort!,
            "PUT",
            "/v0/mesh/links",
            phone1.deviceToken,
            { a: idA, b: idB, want: "aControlsB", idempotencyKey: "k-phone-links" },
        );
        expect(phoneSetLinks.status).toBe(200);
        expect(phoneSetLinks.body).toEqual({ a: "done", b: "done", failed: null });
        expect((await meshNodes(A.gym)).nodes.find((n) => n.nodeId === idB)?.peerControlsThis).toBe(
            false,
        );

        // Phone 1 cannot access GET /v0/mobile-connector or DELETE another phone's device.
        expect(
            (await phoneHttp(A.publicPort!, "GET", "/v0/mobile-connector", phone1.deviceToken))
                .status,
        ).toBe(403);
        expect(
            (
                await phoneHttp(
                    A.publicPort!,
                    "DELETE",
                    `/v0/mobile-connector/devices/${phone2.deviceId}`,
                    phone1.deviceToken,
                )
            ).status,
        ).toBe(403);

        // Phone 1 CAN revoke its OWN device!
        const revoked = await phoneHttp(
            A.publicPort!,
            "DELETE",
            `/v0/mobile-connector/devices/${phone1.deviceId}`,
            phone1.deviceToken,
        );
        expect(revoked.status).toBe(200);

        // Phone 1's token is rejected immediately afterwards.
        expect(
            (await phoneHttp(A.publicPort!, "GET", "/v0/mesh/nodes", phone1.deviceToken)).status,
        ).toBe(401);

        // Phone 1 is gone from A's `links.phones` and from B's copy of A's record, while phone 2 stays.
        await B.gym.waitUntil(async () => {
            const aOnB = (await meshNodes(B.gym)).nodes.find((n) => n.nodeId === idA);
            const phones = aOnB?.record?.links?.phones;
            return phones?.length === 1 && phones[0]!.deviceId === phone2.deviceId
                ? phones
                : undefined;
        }, "B to see phone 1 removed from A's record");
    }, 60_000);

    it("allows one-way A -> B file pushes and ComfyUI input_files while refusing other paths and finished transfer IDs", async () => {
        const peerPortA = await freePort();
        const token = "m".repeat(43);
        const comfyB = await startComfyuiStub();
        const A = await startDaemon({
            name: "Studio Mac",
            peerPort: peerPortA,
            extraConfig: [
                `[peer_messaging]`,
                `enabled = true`,
                `node_id = "node-a"`,
                `listen = true`,
                `host = "127.0.0.1"`,
                `port = ${String(peerPortA)}`,
                `[peer_messaging.peers.node-b]`,
                `role = "accept"`,
                `token = "${token}"`,
            ].join("\n"),
        });
        const B = await startDaemon({
            name: "Render PC",
            comfyuiUrl: comfyB.url,
            extraConfig: [
                `[peer_messaging]`,
                `enabled = true`,
                `node_id = "node-b"`,
                `listen = false`,
                `[peer_messaging.peers.node-a]`,
                `role = "connect"`,
                `url = "ws://127.0.0.1:${String(peerPortA)}"`,
                `token = "${token}"`,
            ].join("\n"),
        });

        await A.gym.waitUntil(async () => {
            const p = (await meshNodes(A.gym)).nodes.find((n) => n.nodeId === "node-b");
            return p?.online && p.record?.services && "comfyui" in p.record.services
                ? p
                : undefined;
        }, "A to see B online with ComfyUI");
        await B.gym.waitUntil(async () => {
            const p = (await meshNodes(B.gym)).nodes.find((n) => n.nodeId === "node-a");
            return p?.online && p.record?.links !== undefined ? p : undefined;
        }, "B to see A online");

        // Configure one-way A -> B.
        expect(
            await putLinks(A.gym, {
                a: "node-a",
                b: "node-b",
                want: "aControlsB",
                idempotencyKey: "k-oneway-push",
            }),
        ).toEqual({ a: "done", b: "done", failed: null });
        await B.gym.waitUntil(async () => {
            const p = (await meshNodes(B.gym)).nodes.find((n) => n.nodeId === "node-a");
            const entry = p?.record?.links?.peers.find((peer) => peer.nodeId === "node-b");
            return entry?.peerControlsThis === false ? entry : undefined;
        }, "B to observe A -> B one-way control");

        const pushedFile = join(A.gym.workspacePath, "pushed-from-a.txt");
        const secretFile = join(A.gym.workspacePath, "secret-on-a.txt");
        const pushedContent = "pushed-under-one-way-control\n";
        await writeFile(pushedFile, pushedContent);
        await writeFile(secretFile, "must-remain-forbidden\n");
        const pushedStat = await stat(pushedFile);
        const secretStat = await stat(secretFile);
        const pushedMtimeMs = Math.trunc(pushedStat.mtimeMs);
        const secretMtimeMs = Math.trunc(secretStat.mtimeMs);

        // 1. A -> B only: A's send_to_node to B succeeds.
        const aSend = JSON.parse(
            await runTool(A, "send_to_node", {
                node_id: "node-b",
                path: pushedFile,
                wait_seconds: 30,
            }),
        ) as { transfer: { id: string; state: string; destination: string | null } };
        expect(aSend.transfer.state).toBe("completed");
        expect(aSend.transfer.destination).toBeTruthy();
        expect(await readFile(aSend.transfer.destination!, "utf8")).toBe(pushedContent);
        const finishedTransferId = aSend.transfer.id;

        // 2. A -> B only: ComfyUI job on B carrying input_files from A succeeds.
        const picture = readFileSync(join(COMFYUI_FIXTURES, "output-96x64.png"));
        const artDir = join(A.gym.workspacePath, "art");
        await mkdir(artDir, { recursive: true });
        const inputImage = join(artDir, "input.png");
        await writeFile(inputImage, picture);
        const comfyResult = await runTool(A, "comfyui_workflow", {
            node_id: "node-b",
            workflow: {
                "1": { class_type: "LoadImage", inputs: { image: "" } },
                "2": {
                    class_type: "SaveImage",
                    inputs: { images: ["1", 0], filename_prefix: "oneway/result" },
                },
            },
            input_files: [{ node_id: "1", input: "image", path: inputImage }],
            output_dir: join(artDir, "out"),
            file_name: "from_b",
            wait_seconds: 30,
        });
        expect(comfyResult).toContain("ComfyUI on node node-b finished: 1 file(s)");
        expect(sha256(await readFile(join(artDir, "out", "from_b.png")))).toBe(sha256(picture));

        // 3. B cannot read any other path on A (tool refuses early).
        const bFetchOther = await runTool(B, "fetch_from_node", {
            node_id: "node-a",
            path: secretFile,
        });
        expect(bFetchOther).toContain(
            "Studio Mac does not let this computer use it. Change it in Settings › Devices.",
        );

        // 4. Wire-level callee enforcement on A: B cannot read any other path on A and cannot
        //    reuse the finished transfer's ID for manifest, read, or hash.
        await B.gym.restart({
            whileStopped: async () => {
                await A.gym.waitUntil(async () => {
                    const p = (await meshNodes(A.gym)).nodes.find((n) => n.nodeId === "node-b");
                    return p?.online === false ? p : undefined;
                }, "A to see B offline before raw peer connects");

                const ws = new WebSocket(`ws://127.0.0.1:${String(peerPortA)}/p2p/v1/session`, {
                    headers: {
                        Authorization: `Bearer ${token}`,
                        "X-Happy-Peer": "node-b",
                        "X-Happy-Peer-Features": "mesh",
                    },
                    maxPayload: 128 * 1024,
                    perMessageDeflate: false,
                });
                const frames: Array<Record<string, any>> = [];
                ws.on("error", () => undefined);
                ws.on("message", (data) => {
                    const frame = JSON.parse(data.toString());
                    frames.push(frame);
                    if (frame.type === "hello") {
                        ws.send(
                            JSON.stringify({
                                type: "ready",
                                version: 1,
                                nodeId: "node-b",
                                sessionId: frame.sessionId,
                            }),
                        );
                    }
                });
                try {
                    await A.gym.waitUntil(
                        () => frames.find((frame) => frame.type === "ready"),
                        "raw peer node-b to authenticate with A",
                    );
                    let seq = 0;
                    const callA = async (
                        label: string,
                        method: string,
                        params: Record<string, unknown>,
                    ) => {
                        const requestId = `c${String(++seq).padStart(23, "0")}`;
                        ws.send(
                            JSON.stringify({
                                type: "request",
                                requestId,
                                method,
                                params,
                                timeoutMs: 5000,
                            }),
                        );
                        return await A.gym.waitUntil(
                            () =>
                                frames.find(
                                    (frame) =>
                                        frame.type === "response" && frame.requestId === requestId,
                                ),
                            `response for ${label}`,
                        );
                    };

                    // Reusing the finished transfer ID is forbidden on manifest, read, and hash.
                    expect(
                        await callA("req-finished-manifest", "transfer.manifest", {
                            transferId: finishedTransferId,
                            path: pushedFile,
                        }),
                    ).toMatchObject({ ok: false, error: { code: "forbidden" } });
                    expect(
                        await callA("req-finished-read", "transfer.read", {
                            transferId: finishedTransferId,
                            path: pushedFile,
                            file: "pushed-from-a.txt",
                            offset: 0,
                            length: 5,
                            size: pushedStat.size,
                            mtimeMs: pushedMtimeMs,
                        }),
                    ).toMatchObject({ ok: false, error: { code: "forbidden" } });
                    expect(
                        await callA("req-finished-hash", "transfer.hash", {
                            transferId: finishedTransferId,
                            path: pushedFile,
                            file: "pushed-from-a.txt",
                            size: pushedStat.size,
                            mtimeMs: pushedMtimeMs,
                            waitMs: 1000,
                        }),
                    ).toMatchObject({ ok: false, error: { code: "forbidden" } });

                    // Any other path on A is forbidden on manifest, read, and hash.
                    const freshId = "c12345678901234567890123";
                    expect(
                        await callA("req-other-manifest", "transfer.manifest", {
                            transferId: freshId,
                            path: secretFile,
                        }),
                    ).toMatchObject({ ok: false, error: { code: "forbidden" } });
                    expect(
                        await callA("req-other-read", "transfer.read", {
                            transferId: freshId,
                            path: secretFile,
                            file: "secret-on-a.txt",
                            offset: 0,
                            length: 5,
                            size: secretStat.size,
                            mtimeMs: secretMtimeMs,
                        }),
                    ).toMatchObject({ ok: false, error: { code: "forbidden" } });
                    expect(
                        await callA("req-other-hash", "transfer.hash", {
                            transferId: freshId,
                            path: secretFile,
                            file: "secret-on-a.txt",
                            size: secretStat.size,
                            mtimeMs: secretMtimeMs,
                            waitMs: 1000,
                        }),
                    ).toMatchObject({ ok: false, error: { code: "forbidden" } });

                    // Other transfer.* procedures remain forbidden.
                    expect(
                        await callA("req-offer", "transfer.offer", {
                            transferId: freshId,
                            path: "/tmp/anything",
                        }),
                    ).toMatchObject({ ok: false, error: { code: "forbidden" } });
                    expect(
                        await callA("req-status", "transfer.status", {
                            transferId: finishedTransferId,
                        }),
                    ).toMatchObject({ ok: false, error: { code: "forbidden" } });
                } finally {
                    ws.terminate();
                }
            },
        });
    }, 60_000);
});
