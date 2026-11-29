import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";
// The pairing contract is newer than the published client the gym is pinned to. These scenarios
// call the routes directly and hold every answer to this repository's client schemas.
import { healthResponseSchema } from "../../happy-agent-client/sources/protocol/daemon.js";
import {
    meshInvitationCancelResponseSchema,
    meshInvitationCreateResponseSchema,
    meshInvitationListResponseSchema,
    meshNodeListResponseSchema,
    meshNodeRemoveResponseSchema,
    meshPairingAcceptResponseSchema,
    type MeshInvitationCreateResponse,
    type MeshInvitationListResponse,
    type MeshNode,
    type MeshNodeListResponse,
    type MeshNodeRemoveResponse,
    type MeshPairingAcceptResponse,
} from "../../happy-agent-client/sources/protocol/mesh.js";

const running: AgentGym[] = [];
afterEach(async () => {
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
/**
 * All a daemon here is told about peers: where its listener may bind. There is no node ID, no
 * peer, and no token. The address is loopback because this machine's firewall is on; it is the
 * same `host` setting a person uses to keep the listener off a network.
 */
const listenerOnLoopback = (port: number) =>
    `[peer_messaging]\nhost="127.0.0.1"\nport=${String(port)}\n`;

async function fixture(port: number) {
    const commands: Command[] = [];
    const gym = await createAgentGym({
        config: listenerOnLoopback(port),
        permissionMode: "full_access",
        inference: (request) => {
            if (request.sessionId.startsWith("naming:"))
                return { content: [{ type: "text", text: "Pairing verification" }] };
            const command = commands.shift();
            return command === undefined
                ? { content: [{ type: "text", text: "Observed the pairing." }] }
                : { content: [{ type: "tool_call", ...command }] };
        },
    });
    running.push(gym);
    const chief = (await gym.client.listBots()).bots.find(
        (bot) => bot.isAdmin && bot.status === "active",
    )!;
    // The person's own settings file, as it is before anything is paired.
    const settingsPath = join(
        gym.publicHomePath,
        process.platform === "darwin" ? "Config" : "config",
        "happy.toml",
    );
    const settings = await readFile(settingsPath, "utf8");
    expect(settings).toContain('host="127.0.0.1"');
    return { gym, commands, settingsPath, settings, chiefId: chief.agent.id };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Run one tool as `actingId`, the admin bot unless said, and return what the model was shown. */
async function tool(
    f: Fixture,
    name: string,
    args: Record<string, unknown>,
    actingId = f.chiefId,
): Promise<string> {
    f.commands.push({ name, arguments: args });
    await f.gym.send(`Use ${name} for this authorized pairing verification.`, {
        sessionId: actingId,
        permissionMode: "full_access",
    });
    return f.gym.inference.toolResults().at(-1)!.text;
}
async function nodes(gym: AgentGym): Promise<MeshNodeListResponse> {
    const list = await gym.raw.ok<MeshNodeListResponse>("GET", "/v0/mesh/nodes");
    expect(Value.Check(meshNodeListResponseSchema, list)).toBe(true);
    return list;
}
async function invitations(gym: AgentGym): Promise<MeshInvitationListResponse> {
    const list = await gym.raw.ok<MeshInvitationListResponse>(
        "GET",
        "/v0/mesh/pairing/invitations",
    );
    expect(Value.Check(meshInvitationListResponseSchema, list)).toBe(true);
    return list;
}
async function invite(gym: AgentGym): Promise<MeshInvitationCreateResponse> {
    const answer = await gym.raw.post<MeshInvitationCreateResponse>(
        "/v0/mesh/pairing/invitations",
        {},
    );
    expect(answer.status).toBe(201);
    expect(Value.Check(meshInvitationCreateResponseSchema, answer.body)).toBe(true);
    return answer.body;
}
/** `POST /v0/mesh/pairing/accept`, whole: the status, and the body that names a refusal. */
async function accept(gym: AgentGym, code: string) {
    return await gym.raw.post<MeshPairingAcceptResponse & { code?: string; reason?: string }>(
        "/v0/mesh/pairing/accept",
        { code },
    );
}
async function waitForPeer(
    gym: AgentGym,
    nodeId: string,
    ready: (entry: MeshNode) => boolean,
    description: string,
): Promise<MeshNode> {
    return await gym.waitUntil(
        async () => {
            const entry = (await nodes(gym)).nodes.find((node) => node.nodeId === nodeId);
            return entry !== undefined && ready(entry) ? entry : undefined;
        },
        description,
        30000,
    );
}
async function waitForNoPeers(gym: AgentGym, description: string): Promise<void> {
    await gym.waitUntil(
        async () => ((await nodes(gym)).nodes.length === 1 ? true : undefined),
        description,
        30000,
    );
}
const described = (entry: MeshNode) => entry.online && entry.record !== null;
const runtimeSettings = async (gym: AgentGym) =>
    await readFile(join(gym.happyHome, "agent", "runtime.toml"), "utf8").catch(() => "");

/**
 * A pairing code rewritten from the format in API_P2P.md, without the daemon's own codec: the
 * same code with another expiry or another secret, and a checksum that is right for it.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function rewriteCode(code: string, change: (body: Buffer) => void): string {
    expect(code.startsWith("HPAIR1")).toBe(true);
    let bits = "";
    for (const character of code.slice(6))
        bits += ALPHABET.indexOf(character).toString(2).padStart(5, "0");
    const bytes = Buffer.from(
        (bits.slice(0, bits.length - (bits.length % 8)).match(/.{8}/g) ?? []).map((byte) =>
            parseInt(byte, 2),
        ),
    );
    const body = Buffer.from(bytes.subarray(0, bytes.length - 4));
    // The code as issued carries the checksum the specification describes.
    expect(checksum(body).equals(bytes.subarray(bytes.length - 4))).toBe(true);
    change(body);
    let out = "";
    for (const byte of Buffer.concat([body, checksum(body)]))
        out += byte.toString(2).padStart(8, "0");
    out = out.padEnd(Math.ceil(out.length / 5) * 5, "0");
    return `HPAIR1${(out.match(/.{5}/g) ?? []).map((group) => ALPHABET.charAt(parseInt(group, 2))).join("")}`;
}
function checksum(body: Buffer): Buffer {
    return createHash("sha256")
        .update("happy-mesh-pair-v1/code")
        .update("1")
        .update(body)
        .digest()
        .subarray(0, 4);
}

describe("two daemons that start with no peer configured", () => {
    it("are joined by one code, exchange records and messages, stay joined across restarts, and part on both sides", async () => {
        const port = await freePort();
        const mac = await fixture(port);
        const pc = await fixture(await freePort());
        const nas = await fixture(await freePort());

        // Nobody has a peer, a node ID, or an open invitation, and all can pair.
        for (const f of [mac, pc]) {
            const alone = await nodes(f.gym);
            expect(alone.nodes).toHaveLength(1);
            expect(alone.nodes[0]).toMatchObject({ nodeId: null, self: true });
            expect(alone.nodes[0]).not.toHaveProperty("source");
            const health = await f.gym.raw.ok<{ capabilities: Record<string, unknown> }>(
                "GET",
                "/v0/health",
            );
            expect(Value.Check(healthResponseSchema, health)).toBe(true);
            expect(health.capabilities).toMatchObject({ mesh: true, meshPairing: true });
            expect((await invitations(f.gym)).invitations).toEqual([]);
        }
        // Before any invitation the listener is not even running, so nothing answers its port.
        await expect(
            fetch(`http://127.0.0.1:${String(port)}/p2p/v1/pairing/start`, { method: "POST" }),
        ).rejects.toThrow();

        // The Mac invites.
        const created = await invite(mac.gym);
        const macId = created.invitation.nodeId;
        expect(created.code).toMatch(/^HPAIR1[0-9A-HJKMNP-TV-Z]+$/);
        expect(created.invitation).toMatchObject({
            addresses: [`127.0.0.1:${String(port)}`],
            loopbackOnly: true,
        });
        expect(created.invitation.expiresAt - created.invitation.createdAt).toBeGreaterThan(
            9 * 60_000,
        );
        expect(created.invitation.expiresAt - created.invitation.createdAt).toBeLessThanOrEqual(
            10 * 60_000,
        );
        const listed = await invitations(mac.gym);
        expect(listed.invitations).toEqual([created.invitation]);
        expect(JSON.stringify(listed)).not.toContain(created.code);
        expect((await nodes(mac.gym)).nodes[0]).toMatchObject({ nodeId: macId, self: true });

        // Codes that should not work are refused, each for its own reason, and pair nothing.
        const refusals: Array<[string, string, number, string, string]> = [
            ["text that is not a code", "let me in", 400, "invalid_invitation", "invalid_code"],
            [
                "a code cut short",
                created.code.slice(0, -4),
                400,
                "invalid_invitation",
                "invalid_code",
            ],
            [
                "a code from a later format",
                `HPAIR2${created.code.slice(6)}`,
                400,
                "invalid_invitation",
                "unsupported_code",
            ],
            [
                "a code whose expiry has passed",
                rewriteCode(created.code, (body) =>
                    body.writeUInt32BE(Math.floor(Date.now() / 1000) - 60, 0),
                ),
                400,
                "invalid_invitation",
                "expired",
            ],
            [
                "a code with a secret the inviter never issued",
                rewriteCode(created.code, (body) => body.set(randomBytes(32), 4)),
                409,
                "invalid_invitation",
                "closed",
            ],
        ];
        for (const [what, code, status, errorCode, reason] of refusals) {
            const refused = await accept(pc.gym, code);
            expect([what, refused.status, refused.body.code, refused.body.reason]).toEqual([
                what,
                status,
                errorCode,
                reason,
            ]);
        }
        const own = await accept(mac.gym, created.code);
        expect([own.status, own.body.code, own.body.reason]).toEqual([
            409,
            "conflict",
            "same_node",
        ]);
        expect((await nodes(pc.gym)).nodes).toHaveLength(1);
        expect(await runtimeSettings(pc.gym)).not.toContain("peer_messaging");

        // A cancelled invitation stops working at once; the first one is untouched by all this.
        const cancelled = await invite(mac.gym);
        const cancellation = await mac.gym.raw.delete(
            `/v0/mesh/pairing/invitations/${cancelled.invitation.invitationId}`,
        );
        expect(cancellation.status).toBe(200);
        expect(Value.Check(meshInvitationCancelResponseSchema, cancellation.body)).toBe(true);
        expect(
            (
                await mac.gym.raw.delete(
                    `/v0/mesh/pairing/invitations/${cancelled.invitation.invitationId}`,
                )
            ).status,
        ).toBe(404);
        expect((await accept(pc.gym, cancelled.code)).body.reason).toBe("closed");
        expect((await invitations(mac.gym)).invitations).toEqual([created.invitation]);

        // The PC accepts the code, pasted the way a chat leaves it.
        const pasted = `  ${created.code.toLowerCase().replace(/(.{20})/g, "$1\n")}  `;
        const accepted = await accept(pc.gym, pasted);
        expect(accepted.status).toBe(200);
        expect(Value.Check(meshPairingAcceptResponseSchema, accepted.body)).toBe(true);
        expect(accepted.body).toMatchObject({
            nodeId: macId,
            name: created.invitation.name,
            address: `127.0.0.1:${String(port)}`,
        });
        const pcId = (await nodes(pc.gym)).nodes[0]!.nodeId!;
        expect(pcId).not.toBe(macId);

        // Both list each other online, described, joined by pairing, and removable.
        const pcSeenByMac = await waitForPeer(mac.gym, pcId, described, "the Mac sees the PC");
        const macSeenByPc = await waitForPeer(pc.gym, macId, described, "the PC sees the Mac");
        for (const entry of [pcSeenByMac, macSeenByPc]) {
            expect(entry).toMatchObject({ self: false, source: "pairing", removable: true });
            expect(entry.record).toMatchObject({ platform: process.platform, arch: process.arch });
        }
        expect(macSeenByPc.record!.name).toBe(created.invitation.name);
        expect((await nodes(mac.gym)).nodes).toHaveLength(2);

        // The code is spent: its invitation is gone, and it joins nobody else.
        expect((await invitations(mac.gym)).invitations).toEqual([]);
        const reused = await accept(nas.gym, created.code);
        expect([reused.status, reused.body.code, reused.body.reason]).toEqual([
            409,
            "invalid_invitation",
            "closed",
        ]);
        expect((await nodes(nas.gym)).nodes).toHaveLength(1);
        // Nor can the PC, already joined, be joined a second time over its live link.
        const again = await invite(mac.gym);
        expect((await accept(pc.gym, again.code)).body.reason).toBe("connected");
        await mac.gym.raw.delete(`/v0/mesh/pairing/invitations/${again.invitation.invitationId}`);

        // What was stored is the daemon's own, and identical on both sides without ever
        // having been written by a person or sent between them.
        const macSettings = await runtimeSettings(mac.gym);
        const pcSettings = await runtimeSettings(pc.gym);
        expect(macSettings).toContain(`[peer_messaging.peers.${pcId}]`);
        expect(pcSettings).toContain(`[peer_messaging.peers.${macId}]`);
        expect(pcSettings).toContain(`url = "ws://127.0.0.1:${String(port)}"`);
        const token = /token = "([A-Za-z0-9_-]{43})"/.exec(macSettings)?.[1];
        expect(token).toBeDefined();
        expect(pcSettings).toContain(`token = "${token!}"`);
        expect(created.code).not.toContain(token!);
        for (const f of [mac, pc]) expect(await readFile(f.settingsPath, "utf8")).toBe(f.settings);

        // An agent on the PC messages an agent on the Mac over the new link, and is answered.
        await mac.gym.send("Prepare the receiving agent for the pairing round trip.", {
            permissionMode: "full_access",
        });
        mac.commands.push({
            name: "send_peer_agent_message",
            arguments: {
                node_id: pcId,
                to_agent_id: pc.gym.defaultSessionId,
                text: "Mac-to-PC reply over the paired link.",
            },
        });
        expect(
            JSON.parse(
                await tool(
                    pc,
                    "send_peer_agent_message",
                    {
                        node_id: macId,
                        to_agent_id: mac.gym.defaultSessionId,
                        text: "PC-to-Mac probe over the paired link.",
                    },
                    pc.gym.defaultSessionId,
                ),
            ),
        ).toMatchObject({ accepted: true });
        await pc.gym.waitUntil(
            async () =>
                JSON.stringify(await pc.gym.history()).includes(
                    "Mac-to-PC reply over the paired link.",
                )
                    ? true
                    : undefined,
            "the Mac's agent replies over the paired link",
            30000,
        );
        expect(
            mac.gym.inference.requests
                .flatMap((request) => request.messages)
                .find((message) => JSON.stringify(message).includes("PC-to-Mac probe")),
        ).toMatchObject({ role: "agent", author: { id: `${pcId}/${pc.gym.defaultSessionId}` } });

        // Both daemons restart, the inviter first, and are still paired without anyone acting.
        await mac.gym.restart();
        await pc.gym.restart();
        expect((await nodes(mac.gym)).nodes[0]).toMatchObject({ nodeId: macId, self: true });
        expect((await nodes(pc.gym)).nodes[0]).toMatchObject({ nodeId: pcId, self: true });
        expect(
            await waitForPeer(mac.gym, pcId, described, "the Mac sees the PC after restarting"),
        ).toMatchObject({ source: "pairing", removable: true });
        expect(
            await waitForPeer(pc.gym, macId, described, "the PC sees the Mac after restarting"),
        ).toMatchObject({ source: "pairing", removable: true });
        expect((await invitations(mac.gym)).invitations).toEqual([]);

        // Removing the device on the PC removes the pair on both.
        const removal = await pc.gym.raw.delete<MeshNodeRemoveResponse>(`/v0/mesh/nodes/${macId}`);
        expect(removal.status).toBe(200);
        expect(Value.Check(meshNodeRemoveResponseSchema, removal.body)).toBe(true);
        expect(removal.body).toMatchObject({
            nodeId: macId,
            removed: true,
            peerForgot: true,
            peerOutcome: "forgot",
        });
        await waitForNoPeers(pc.gym, "the PC no longer lists the Mac");
        await waitForNoPeers(mac.gym, "the Mac no longer lists the PC");
        await mac.gym.waitUntil(
            async () => ((await runtimeSettings(mac.gym)).includes("peers") ? undefined : true),
            "the Mac's settings forget the PC",
        );
        expect(await runtimeSettings(pc.gym)).not.toContain("peers");
        expect((await pc.gym.raw.delete(`/v0/mesh/nodes/${macId}`)).status).toBe(404);
        expect((await mac.gym.raw.delete(`/v0/mesh/nodes/${pcId}`)).status).toBe(404);

        for (const f of [mac, pc, nas]) expect(f.gym.errors).toEqual([]);
    }, 180_000);

    it("are joined and parted by their admin bots in chat, and by no other agent", async () => {
        const port = await freePort();
        const mac = await fixture(port);
        const pc = await fixture(await freePort());

        const created = JSON.parse(
            await tool(mac, "create_node_invitation", {}),
        ) as MeshInvitationCreateResponse;
        expect(Value.Check(meshInvitationCreateResponseSchema, created)).toBe(true);
        expect((await invitations(mac.gym)).invitations).toEqual([created.invitation]);
        const macId = created.invitation.nodeId;

        // An agent that is not the admin bot cannot pair, with or without the code.
        const denied = await tool(
            pc,
            "accept_node_invitation",
            { code: created.code },
            pc.gym.defaultSessionId,
        );
        expect(denied).toContain("is not available");
        expect(denied).not.toContain(macId);
        expect((await nodes(pc.gym)).nodes).toHaveLength(1);

        const accepted = JSON.parse(
            await tool(pc, "accept_node_invitation", { code: created.code }),
        ) as MeshPairingAcceptResponse;
        expect(Value.Check(meshPairingAcceptResponseSchema, accepted)).toBe(true);
        expect(accepted).toMatchObject({ nodeId: macId, address: `127.0.0.1:${String(port)}` });
        const pcId = (await nodes(pc.gym)).nodes[0]!.nodeId!;
        await waitForPeer(mac.gym, pcId, described, "the Mac sees the PC its bot invited");
        await waitForPeer(pc.gym, macId, described, "the PC sees the Mac its bot joined");

        // Nor can another agent remove the device.
        const refused = await tool(mac, "remove_node", { node_id: pcId }, mac.gym.defaultSessionId);
        expect(refused).toContain("is not available");
        expect((await nodes(mac.gym)).nodes).toHaveLength(2);

        const removed = JSON.parse(
            await tool(mac, "remove_node", { node_id: pcId }),
        ) as MeshNodeRemoveResponse;
        expect(Value.Check(meshNodeRemoveResponseSchema, removed)).toBe(true);
        expect(removed).toMatchObject({ nodeId: pcId, removed: true, peerForgot: true });
        await waitForNoPeers(mac.gym, "the Mac no longer lists the PC");
        await waitForNoPeers(pc.gym, "the PC no longer lists the Mac");
        for (const f of [mac, pc]) expect(f.gym.errors).toEqual([]);
    }, 120_000);
});
