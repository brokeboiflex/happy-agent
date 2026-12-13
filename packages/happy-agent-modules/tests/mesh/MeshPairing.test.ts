import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentModuleHooks, AgentSystemRef } from "@slopus/happy-agent-base";
import { Type } from "@sinclair/typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotsModule } from "../../sources/bots/index.js";
import { DurableFunctionsModule } from "../../sources/durableFunctions/index.js";
import {
    defineMeshRpcMethod,
    MESH_INVITATION_TTL_MS,
    MeshModule,
    MeshPairingError,
    type MeshPairingFailure,
} from "../../sources/mesh/index.js";
import type { MeshOsInterfaces } from "../../sources/mesh/impl/meshInterfaces.js";
import {
    decodeMeshPairingCode,
    encodeMeshPairingCode,
} from "../../sources/mesh/impl/meshPairingCode.js";
import {
    createMeshPairingKey,
    deriveMeshPairingSecrets,
    meshPairingCommitment,
    meshPairingInvitationId,
    meshPairingMac,
    meshPairingSharedSecret,
    meshPairingTranscriptHash,
} from "../../sources/mesh/impl/meshPairingCrypto.js";
import type { NodeModule } from "../../sources/node/index.js";
import { PeerMessagingModule } from "../../sources/peerMessaging/index.js";
import type { SurfacesModule } from "../../sources/surfaces/index.js";
import {
    durableFunctionsHarness,
    waitForCondition,
} from "../durableFunctions/support/durableFunctionsHarness.js";
import { testConfigRootedAt } from "../support/configModule.js";
import { moduleDatabase, type ModuleDatabase } from "../support/moduleDatabase.js";

const agents = {} as AgentSystemRef;
const cleanup: Array<() => Promise<void> | void> = [];
const ZERO = "00:00:00:00:00:00";
/** Loopback and a tunnel: nothing in this file can describe, or reach, a real network. */
const tunnelsOnly: MeshOsInterfaces = {
    lo0: [
        {
            address: "127.0.0.1",
            netmask: "255.0.0.0",
            family: "IPv4",
            mac: ZERO,
            internal: true,
            cidr: null,
        },
    ],
    utun4: [
        {
            address: "100.72.10.5",
            netmask: "255.255.255.255",
            family: "IPv4",
            mac: ZERO,
            internal: false,
            cidr: null,
        },
    ],
};

beforeEach(() => {
    vi.spyOn(os, "networkInterfaces").mockImplementation(() => tunnelsOnly);
});
afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
    vi.restoreAllMocks();
});

async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return address.port;
}
/**
 * The only peer setting these installations start with: the listener stays on loopback. The
 * machine's firewall is on, so no test may bind an address another machine could reach.
 */
const loopback = (port: number, more = "") =>
    `[peer_messaging]\nhost="127.0.0.1"\nport=${String(port)}\n${more}`;

interface Installation {
    readonly root: string;
    readonly database: ModuleDatabase;
}
/** The modules of one installation over a database and home that outlive them, like a daemon. */
async function start(installation: Installation | undefined, toml: string, name: string) {
    const root = installation?.root ?? (await mkdtemp(join(tmpdir(), "mesh-pairing-")));
    const config = await testConfigRootedAt(root, toml);
    // A daemon's private folder exists before any module starts: its database lives there.
    await mkdir(config.configuration.paths.agentHome, { recursive: true });
    const durableModule = new DurableFunctionsModule();
    const bots = { forAgent: async () => undefined } as unknown as BotsModule;
    const node = {
        get: async () => ({ name, avatar: null }),
        onUpdated: () => () => undefined,
    } as unknown as NodeModule;
    const surfaces = { hostGpus: async () => [] } as unknown as SurfacesModule;
    const peers = new PeerMessagingModule(config, bots, durableModule);
    const reach = vi.spyOn(peers, "setListenerReach");
    const mesh = new MeshModule(config, node, peers, surfaces, durableModule);
    const database =
        installation?.database ??
        moduleDatabase([...durableModule.migrations, ...mesh.migrations], `pairing-${name}`);
    const durable = await durableFunctionsHarness(`pairing-${name}`, {
        database,
        module: durableModule,
        start: false,
    });
    const ctx = database.context;
    const peerHooks = peers.beforeStart(ctx, agents);
    const meshHooks: AgentModuleHooks = await mesh.beforeStart(ctx);
    await durable.start();
    await peerHooks.afterStart!(ctx, agents);
    await meshHooks.afterStart!(ctx, agents);
    let stopped = false;
    const stop = async (): Promise<void> => {
        if (stopped) return;
        stopped = true;
        await mesh.close();
        await peers.close(ctx);
        durable.close();
    };
    if (installation === undefined) {
        cleanup.push(async () => await rm(root, { recursive: true, force: true }));
        cleanup.push(() => database.close());
    }
    cleanup.push(stop);
    /** The reach the mesh last asked the listener for. */
    const lastReach = () => reach.mock.calls.at(-1)?.[1];
    return { installation: { root, database }, config, peers, mesh, ctx, stop, lastReach };
}
type Started = Awaited<ReturnType<typeof start>>;

async function peer(of: Started, nodeId: string) {
    return (await of.mesh.nodes(of.ctx)).nodes.find((node) => node.nodeId === nodeId);
}
async function online(of: Started, nodeId: string): Promise<void> {
    await waitForCondition(async () => {
        const node = await peer(of, nodeId);
        return node?.online === true && node.record !== null;
    });
}
async function gone(of: Started, nodeId: string): Promise<void> {
    await waitForCondition(async () => (await peer(of, nodeId)) === undefined);
}
/** The reason a pairing operation was refused with. */
async function refused(operation: Promise<unknown>): Promise<MeshPairingFailure> {
    try {
        await operation;
    } catch (error) {
        if (error instanceof MeshPairingError) return error.reason;
        throw error;
    }
    throw new Error("The operation was not refused.");
}
/** One raw request to a pairing route, as any machine that can reach the listener may send. */
async function post(port: number, path: string, body: unknown) {
    const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, body: text === "" ? undefined : JSON.parse(text) };
}
const b64 = (bytes: Buffer) => bytes.toString("base64url");
/** A joiner written from the specification: the first request of a handshake, and its keys. */
function joiner(code: string, nodeId = "raw-joiner") {
    const reading = decodeMeshPairingCode(code);
    if (!reading.ok) throw new Error("The code did not read.");
    const secret = Buffer.from(reading.code.secret);
    const key = createMeshPairingKey();
    const nonce = randomBytes(32);
    const commitment = meshPairingCommitment(key.publicKey, nonce);
    const invitationId = meshPairingInvitationId(secret);
    return {
        invitationId,
        start: { version: 1, invitationId, commitment: b64(commitment), nodeId },
        /** The second request, proving the secret `held`, which is the code's unless said. */
        finish: (answer: { publicKey: string; nonce: string }, held: Buffer = secret) => {
            const inviterPublicKey = Buffer.from(answer.publicKey, "base64url");
            const hash = meshPairingTranscriptHash({
                secret: held,
                commitment,
                joinerPublicKey: key.publicKey,
                inviterPublicKey,
                joinerNonce: nonce,
                inviterNonce: Buffer.from(answer.nonce, "base64url"),
                inviterNodeId: reading.code.nodeId,
                joinerNodeId: nodeId,
            });
            const secrets = deriveMeshPairingSecrets(
                meshPairingSharedSecret(key.privateKey, inviterPublicKey),
                hash,
            );
            return {
                secrets,
                body: {
                    version: 1,
                    invitationId,
                    publicKey: b64(key.publicKey),
                    nonce: b64(nonce),
                    mac: b64(meshPairingMac(secrets.confirmKey, hash, "joiner")),
                },
            };
        },
    };
}

const echo = defineMeshRpcMethod({
    name: "test.echo",
    params: Type.Object({ text: Type.String() }),
    result: Type.Object({ text: Type.String(), from: Type.String() }),
});

/** Two installations with no peer configured, joined by one code. */
async function pair() {
    const port = await freePort();
    const inviter = await start(undefined, loopback(port), "Steve's Mac");
    const joining = await start(undefined, loopback(await freePort()), "Gaming PC");
    const created = await inviter.mesh.createInvitation(inviter.ctx);
    const accepted = await joining.mesh.acceptInvitation(joining.ctx, created.code);
    const inviterId = created.invitation.nodeId;
    const joinerId = joining.peers.nodeId!;
    await online(inviter, joinerId);
    await online(joining, inviterId);
    return { port, inviter, joining, created, accepted, inviterId, joinerId };
}

describe("two installations with no peer configured", () => {
    it("are joined by one code, with the same token on both sides and nothing typed into a file", async () => {
        const { port, inviter, joining, created, accepted, inviterId, joinerId } = await pair();

        // Neither had a node ID: each took its display name and its installation identity.
        expect(inviterId).toMatch(/^steve-s-mac-[a-z0-9]{6}$/);
        expect(joinerId).toMatch(/^gaming-pc-[a-z0-9]{6}$/);
        expect(created.invitation).toMatchObject({
            nodeId: inviterId,
            name: "Steve's Mac",
            addresses: [`127.0.0.1:${String(port)}`],
            loopbackOnly: true,
        });
        expect(created.invitation.expiresAt - created.invitation.createdAt).toBeLessThanOrEqual(
            MESH_INVITATION_TTL_MS,
        );
        expect(created.invitation.expiresAt - created.invitation.createdAt).toBeGreaterThan(
            MESH_INVITATION_TTL_MS - 1000,
        );
        expect(accepted).toEqual({
            nodeId: inviterId,
            name: "Steve's Mac",
            address: `127.0.0.1:${String(port)}`,
            online: true,
        });

        // The inviter is dialed and the joiner dials: one session, as hand-written peers have.
        const invited = inviter.config.peerMessaging.peers?.[joinerId];
        const joined = joining.config.peerMessaging.peers?.[inviterId];
        if (invited?.enabled === false || invited?.role !== "accept") throw new Error("No accept");
        if (joined?.enabled === false || joined?.role !== "connect") throw new Error("No connect");
        expect(joined.url).toBe(`ws://127.0.0.1:${String(port)}`);
        expect(joined.token).toBe(invited.token);
        expect(joined.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        // The pair token is derived, never the invitation's secret and never part of the code.
        const reading = decodeMeshPairingCode(created.code);
        if (!reading.ok) throw new Error("The code did not read.");
        expect(joined.token).not.toBe(Buffer.from(reading.code.secret).toString("base64url"));

        // Both list each other online, described, and as theirs to remove.
        expect(await peer(inviter, joinerId)).toMatchObject({
            online: true,
            source: "pairing",
            removable: true,
            record: { name: "Gaming PC" },
        });
        expect(await peer(joining, inviterId)).toMatchObject({
            online: true,
            source: "pairing",
            removable: true,
            record: { name: "Steve's Mac" },
        });
        // The link is an ordinary mesh link: a procedure round-trips over it both ways.
        inviter.mesh.registerRpcHandler(echo, async (_ctx, params, caller) => ({
            text: params.text,
            from: caller.nodeId,
        }));
        joining.mesh.registerRpcHandler(echo, async (_ctx, params, caller) => ({
            text: params.text,
            from: caller.nodeId,
        }));
        expect(await joining.mesh.request(joining.ctx, inviterId, echo, { text: "hi" })).toEqual({
            ok: true,
            result: { text: "hi", from: joinerId },
        });
        expect(await inviter.mesh.request(inviter.ctx, joinerId, echo, { text: "yo" })).toEqual({
            ok: true,
            result: { text: "yo", from: inviterId },
        });

        // One code joins one device: the invitation is gone and its routes with it.
        expect(inviter.mesh.invitations()).toEqual([]);
        expect(await post(port, "/p2p/v1/pairing/start", joiner(created.code).start)).toEqual({
            status: 404,
            text: "",
            body: undefined,
        });
    });

    it("keep what the person wrote out of the daemon's file, and the daemon's peers out of theirs", async () => {
        const { inviter, joining, inviterId, joinerId } = await pair();
        for (const [installation, other] of [
            [inviter, joinerId],
            [joining, inviterId],
        ] as const) {
            const paths = installation.config.configuration.paths;
            const runtime = await readFile(paths.runtimeConfigPath, "utf8");
            expect(runtime).toContain(`[peer_messaging.peers.${other}]`);
            // The bind address and port stay the person's to change in happy.toml.
            expect(runtime).not.toMatch(/^\s*(host|port)\s*=/m);
            expect(await readFile(paths.globalConfigPath, "utf8")).not.toContain("peers");
            expect(installation.config.userPeerMessaging.peers).toBeUndefined();
        }
        // Only the installation that is dialed was told to listen.
        expect(inviter.config.runtimePeerMessaging.listen).toBe(true);
        expect(joining.config.runtimePeerMessaging.listen).toBeUndefined();
        expect(joining.peers.listener.listening).toBe(false);
    });

    it("stay joined across a restart of both, with the link coming up by itself", async () => {
        const { inviter, joining, inviterId, joinerId } = await pair();
        await joining.stop();
        await inviter.stop();
        const port = inviter.config.peerMessaging.port!;
        const inviterAgain = await start(inviter.installation, loopback(port), "Steve's Mac");
        const joiningAgain = await start(
            joining.installation,
            loopback(await freePort()),
            "Gaming PC",
        );
        expect(inviterAgain.peers.nodeId).toBe(inviterId);
        expect(joiningAgain.peers.nodeId).toBe(joinerId);
        await online(inviterAgain, joinerId);
        await online(joiningAgain, inviterId);
        expect(await peer(inviterAgain, joinerId)).toMatchObject({ source: "pairing" });
        expect(await peer(joiningAgain, inviterId)).toMatchObject({ source: "pairing" });
        // A restarted inviter is dialed again, so its listener must be reachable from the start.
        expect(inviterAgain.lastReach()).toBe("network");
        expect(joiningAgain.lastReach()).toBe("loopback");
    });

    it("ask for a reachable listener only while a code is out or a joined device dials in", async () => {
        const port = await freePort();
        const inviter = await start(undefined, loopback(port), "Steve's Mac");
        expect(inviter.lastReach()).toBe("loopback");
        const created = await inviter.mesh.createInvitation(inviter.ctx);
        expect(inviter.lastReach()).toBe("network");
        // The person's own `host` still decides where it is bound.
        expect(inviter.peers.listener).toMatchObject({ listening: true, host: "127.0.0.1", port });
        expect(
            await inviter.mesh.cancelInvitation(inviter.ctx, created.invitation.invitationId),
        ).toBe(true);
        expect(inviter.lastReach()).toBe("loopback");

        const joining = await start(undefined, loopback(await freePort()), "Gaming PC");
        const again = await inviter.mesh.createInvitation(inviter.ctx);
        await joining.mesh.acceptInvitation(joining.ctx, again.code);
        // The code is spent, and the joined device is why the listener stays reachable.
        expect(inviter.mesh.invitations()).toEqual([]);
        expect(inviter.lastReach()).toBe("network");
        expect(joining.lastReach()).toBe("loopback");
        await online(inviter, joining.peers.nodeId!);
        await inviter.mesh.removeNode(inviter.ctx, joining.peers.nodeId!);
        expect(inviter.lastReach()).toBe("loopback");
    });
});

describe("a pairing code that should not work", () => {
    it("is refused when it was cancelled, used, changed, or never issued, and leaves nothing behind", async () => {
        const port = await freePort();
        const inviter = await start(undefined, loopback(port), "Steve's Mac");
        const joining = await start(undefined, loopback(await freePort()), "Gaming PC");
        const third = await start(undefined, loopback(await freePort()), "Laptop");

        const cancelled = await inviter.mesh.createInvitation(inviter.ctx);
        const kept = await inviter.mesh.createInvitation(inviter.ctx);
        expect(inviter.mesh.invitations().map((entry) => entry.invitationId)).toEqual([
            cancelled.invitation.invitationId,
            kept.invitation.invitationId,
        ]);
        await inviter.mesh.cancelInvitation(inviter.ctx, cancelled.invitation.invitationId);
        expect(await inviter.mesh.cancelInvitation(inviter.ctx, "A".repeat(22))).toBe(false);
        expect(await refused(joining.mesh.acceptInvitation(joining.ctx, cancelled.code))).toBe(
            "closed",
        );

        // A code with another secret names an invitation the inviter never issued.
        const reading = decodeMeshPairingCode(kept.code);
        if (!reading.ok) throw new Error("The code did not read.");
        const forged = encodeMeshPairingCode({ ...reading.code, secret: randomBytes(32) });
        expect(await refused(joining.mesh.acceptInvitation(joining.ctx, forged))).toBe("closed");
        expect(await refused(joining.mesh.acceptInvitation(joining.ctx, "hello there"))).toBe(
            "invalid_code",
        );
        expect(
            await refused(joining.mesh.acceptInvitation(joining.ctx, kept.code.slice(0, -3))),
        ).toBe("invalid_code");
        expect(
            await refused(
                joining.mesh.acceptInvitation(joining.ctx, `HPAIR2${kept.code.slice(6)}`),
            ),
        ).toBe("unsupported_code");
        expect(await refused(inviter.mesh.acceptInvitation(inviter.ctx, kept.code))).toBe(
            "same_node",
        );
        // None of that paired anything, or even turned peer messaging on where it was asked.
        expect(joining.config.peerMessaging.peers ?? {}).toEqual({});
        expect(joining.peers.enabled).toBe(false);
        expect(inviter.config.peerMessaging.peers ?? {}).toEqual({});

        // The untouched code still works once, and then never again.
        await joining.mesh.acceptInvitation(joining.ctx, kept.code);
        expect(await refused(third.mesh.acceptInvitation(third.ctx, kept.code))).toBe("closed");
        expect(third.config.peerMessaging.peers ?? {}).toEqual({});
        expect(Object.keys(inviter.config.peerMessaging.peers ?? {})).toEqual([
            joining.peers.nodeId,
        ]);
    });

    it("is refused once it has expired, by the joiner's clock and by the inviter's", async () => {
        const port = await freePort();
        const inviter = await start(undefined, loopback(port), "Steve's Mac");
        const joining = await start(undefined, loopback(await freePort()), "Gaming PC");
        const created = await inviter.mesh.createInvitation(inviter.ctx);
        const reading = decodeMeshPairingCode(created.code);
        if (!reading.ok) throw new Error("The code did not read.");

        const later = created.invitation.expiresAt + 1000;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
        try {
            // The joiner reads the expiry out of the code and does not dial at all.
            expect(await refused(joining.mesh.acceptInvitation(joining.ctx, created.code))).toBe(
                "expired",
            );
            // A joiner whose clock is behind, or that lies about the expiry, still finds the
            // inviter's routes closed: the invitation ended by the inviter's own clock.
            expect(await post(port, "/p2p/v1/pairing/start", joiner(created.code).start)).toEqual({
                status: 404,
                text: "",
                body: undefined,
            });
            expect(inviter.mesh.invitations()).toEqual([]);
            const postdated = encodeMeshPairingCode({
                ...reading.code,
                expiresAt: reading.code.expiresAt + 3_600_000,
            });
            expect(await refused(joining.mesh.acceptInvitation(joining.ctx, postdated))).toBe(
                "closed",
            );
        } finally {
            clock.mockRestore();
        }
        expect(joining.config.peerMessaging.peers ?? {}).toEqual({});
        // With the last code gone, nothing needs the inviter's listener to be reachable.
        await waitForCondition(() => inviter.lastReach() === "loopback");
    });

    it("cannot be reached when nothing listens at its addresses", async () => {
        const joining = await start(undefined, loopback(await freePort()), "Gaming PC");
        const dead = await freePort();
        const code = encodeMeshPairingCode({
            nodeId: "nobody",
            name: "Nobody",
            hosts: ["127.0.0.1"],
            port: dead,
            secret: randomBytes(32),
            expiresAt: Math.floor(Date.now() / 1000 + 600) * 1000,
        });
        expect(await refused(joining.mesh.acceptInvitation(joining.ctx, code))).toBe("unreachable");
        expect(joining.config.peerMessaging.peers ?? {}).toEqual({});
    });
});

describe("the pairing routes of the peer listener", () => {
    it("do not exist until an invitation is open, like any other path", async () => {
        const port = await freePort();
        const toml = loopback(port, `enabled=true\nnode_id="mac"\nlisten=true\n`);
        const inviter = await start(undefined, toml, "Steve's Mac");
        const anything = await post(port, "/p2p/v1/nothing", {});
        expect(anything).toEqual({ status: 404, text: "", body: undefined });
        for (const path of ["/p2p/v1/pairing/start", "/p2p/v1/pairing/finish"])
            expect(await post(port, path, { version: 1 })).toEqual(anything);

        const created = await inviter.mesh.createInvitation(inviter.ctx);
        expect((await post(port, "/p2p/v1/pairing/start", joiner(created.code).start)).status).toBe(
            200,
        );
        // Only the two routes, only by POST, and only on their exact paths.
        expect(await post(port, "/p2p/v1/pairing/start?x=1", {})).toEqual(anything);
        expect(await post(port, "/p2p/v1/pairing", {})).toEqual(anything);
        expect((await fetch(`http://127.0.0.1:${String(port)}/p2p/v1/pairing/start`)).status).toBe(
            404,
        );
        await inviter.mesh.cancelInvitation(inviter.ctx, created.invitation.invitationId);
        expect(await post(port, "/p2p/v1/pairing/start", joiner(created.code).start)).toEqual(
            anything,
        );
    });

    it("pair a joiner written from the specification, and prove the inviter to it", async () => {
        const port = await freePort();
        const inviter = await start(undefined, loopback(port), "Steve's Mac");
        const created = await inviter.mesh.createInvitation(inviter.ctx);
        const raw = joiner(created.code, "pc");
        const started = await post(port, "/p2p/v1/pairing/start", raw.start);
        expect(started.status).toBe(200);
        const finishing = raw.finish(started.body);
        const finished = await post(port, "/p2p/v1/pairing/finish", finishing.body);
        expect(finished.status).toBe(200);
        expect(finished.body).toEqual({
            mac: b64(
                meshPairingMac(
                    finishing.secrets.confirmKey,
                    finishing.secrets.transcriptHash,
                    "inviter",
                ),
            ),
        });
        // The inviter stored the token the joiner derived, without it crossing the wire.
        expect(inviter.config.peerMessaging.peers?.pc).toEqual({
            role: "accept",
            token: finishing.secrets.pairToken,
        });
        expect(JSON.stringify([started.body, finished.body])).not.toContain(
            finishing.secrets.pairToken,
        );
        await waitForCondition(async () => (await peer(inviter, "pc")) !== undefined);
        expect(await peer(inviter, "pc")).toMatchObject({ online: false, source: "pairing" });
    });

    it("refuse a joiner that knows the invitation's name but not its secret", async () => {
        const port = await freePort();
        const inviter = await start(undefined, loopback(port), "Steve's Mac");
        const created = await inviter.mesh.createInvitation(inviter.ctx);

        // Someone who watched an earlier attempt knows the invitation ID and nothing more.
        const eavesdropper = joiner(created.code, "intruder");
        const started = await post(port, "/p2p/v1/pairing/start", eavesdropper.start);
        const guess = eavesdropper.finish(started.body, randomBytes(32));
        expect(await post(port, "/p2p/v1/pairing/finish", guess.body)).toMatchObject({
            status: 401,
            body: { code: "proof_failed" },
        });
        // A wrong proof spends the handshake: the same keys cannot be tried twice.
        expect(
            await post(port, "/p2p/v1/pairing/finish", eavesdropper.finish(started.body).body),
        ).toMatchObject({ status: 409, body: { code: "not_started" } });
        // A key other than the committed one is refused before any proof is looked at.
        const switched = joiner(created.code, "intruder");
        const again = await post(port, "/p2p/v1/pairing/start", switched.start);
        const other = joiner(created.code, "intruder").finish(again.body);
        expect(await post(port, "/p2p/v1/pairing/finish", other.body)).toMatchObject({
            status: 401,
            body: { code: "proof_failed" },
        });
        expect(inviter.config.peerMessaging.peers ?? {}).toEqual({});

        // The person's own device, holding the code, still pairs afterwards.
        const joining = await start(undefined, loopback(await freePort()), "Gaming PC");
        await joining.mesh.acceptInvitation(joining.ctx, created.code);
        expect(Object.keys(inviter.config.peerMessaging.peers ?? {})).toEqual([
            joining.peers.nodeId,
        ]);
    });

    it("close an invitation that was started too many times", async () => {
        const port = await freePort();
        const inviter = await start(undefined, loopback(port), "Steve's Mac");
        const created = await inviter.mesh.createInvitation(inviter.ctx);
        for (let attempt = 0; attempt < 5; attempt++)
            expect(
                (await post(port, "/p2p/v1/pairing/start", joiner(created.code).start)).status,
            ).toBe(200);
        expect(await post(port, "/p2p/v1/pairing/start", joiner(created.code).start)).toMatchObject(
            { status: 401, body: { code: "unknown_invitation" } },
        );
        expect(inviter.mesh.invitations()).toEqual([]);
        const joining = await start(undefined, loopback(await freePort()), "Gaming PC");
        expect(await refused(joining.mesh.acceptInvitation(joining.ctx, created.code))).toBe(
            "closed",
        );
    });

    it("stop answering anyone after ten refusals in a minute, and answer again when it has passed", async () => {
        const port = await freePort();
        const inviter = await start(undefined, loopback(port), "Steve's Mac");
        const created = await inviter.mesh.createInvitation(inviter.ctx);
        const guess = () => ({
            version: 1,
            invitationId: b64(randomBytes(16)),
            commitment: b64(randomBytes(32)),
            nodeId: "intruder",
        });
        for (let attempt = 0; attempt < 8; attempt++)
            expect(await post(port, "/p2p/v1/pairing/start", guess())).toMatchObject({
                status: 401,
                body: { code: "unknown_invitation" },
            });
        // Requests that are not even well-formed count the same.
        expect(await post(port, "/p2p/v1/pairing/start", "{")).toMatchObject({
            status: 400,
            body: { code: "invalid_request" },
        });
        expect(await post(port, "/p2p/v1/pairing/finish", { big: "x".repeat(8192) })).toMatchObject(
            { status: 400, body: { code: "invalid_request" } },
        );
        const limited = { status: 429, body: { code: "rate_limited" } };
        expect(await post(port, "/p2p/v1/pairing/start", guess())).toMatchObject(limited);
        // The holder of the real code is turned away too, and told why.
        expect(await post(port, "/p2p/v1/pairing/start", joiner(created.code).start)).toMatchObject(
            limited,
        );
        const joining = await start(undefined, loopback(await freePort()), "Gaming PC");
        expect(await refused(joining.mesh.acceptInvitation(joining.ctx, created.code))).toBe(
            "rate_limited",
        );
        expect(inviter.config.peerMessaging.peers ?? {}).toEqual({});

        const later = Date.now() + 61_000;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
        try {
            await joining.mesh.acceptInvitation(joining.ctx, created.code);
        } finally {
            clock.mockRestore();
        }
        expect(Object.keys(inviter.config.peerMessaging.peers ?? {})).toEqual([
            joining.peers.nodeId,
        ]);
    });
});

describe("removing a device", () => {
    it("on one side removes the pair on both, and their settings forget it", async () => {
        const { inviter, joining, inviterId, joinerId } = await pair();
        const removal = await joining.mesh.removeNode(joining.ctx, inviterId);
        expect(removal).toMatchObject({
            nodeId: inviterId,
            removed: true,
            peerForgot: true,
            peerOutcome: "forgot",
        });
        await gone(joining, inviterId);
        await gone(inviter, joinerId);
        expect(joining.config.peerMessaging.peers ?? {}).toEqual({});
        await waitForCondition(
            () => Object.keys(inviter.config.peerMessaging.peers ?? {}).length === 0,
        );
        for (const installation of [inviter, joining])
            expect(
                await readFile(installation.config.configuration.paths.runtimeConfigPath, "utf8"),
            ).not.toContain("peers");
        // Nobody dials the inviter any more, so its listener has no reason to be reachable.
        await waitForCondition(() => inviter.lastReach() === "loopback");
        expect(await refused(joining.mesh.removeNode(joining.ctx, inviterId))).toBe("not_found");

        // They can be paired again afterwards.
        const again = await inviter.mesh.createInvitation(inviter.ctx);
        await joining.mesh.acceptInvitation(joining.ctx, again.code);
        await online(inviter, joinerId);
    });

    it("says so when the other side could not be told, and that side keeps its entry", async () => {
        const { inviter, joining, inviterId, joinerId } = await pair();
        await joining.stop();
        await waitForCondition(async () => (await peer(inviter, joinerId))?.online === false);
        const removal = await inviter.mesh.removeNode(inviter.ctx, joinerId);
        expect(removal).toMatchObject({
            removed: true,
            peerForgot: false,
            peerOutcome: "unreachable",
        });
        expect(removal.message).toContain("could not be told");
        await gone(inviter, joinerId);

        // The joiner still lists the inviter, and its token is no longer accepted there.
        const joiningAgain = await start(
            joining.installation,
            loopback(await freePort()),
            "Gaming PC",
        );
        expect(await peer(joiningAgain, inviterId)).toMatchObject({
            online: false,
            source: "pairing",
            removable: true,
        });
        // It can clean up its own side without the inviter's help.
        expect(await joiningAgain.mesh.removeNode(joiningAgain.ctx, inviterId)).toMatchObject({
            removed: true,
            peerForgot: false,
        });
        await gone(joiningAgain, inviterId);
    });

    it("is refused for a peer the person wrote in happy.toml, which is marked as theirs", async () => {
        const port = await freePort();
        const token = "t".repeat(43);
        const server = await start(
            undefined,
            loopback(
                port,
                `enabled=true\nnode_id="server"\nlisten=true\n[peer_messaging.peers.desktop]\nrole="accept"\ntoken="${token}"\n`,
            ),
            "Server",
        );
        const desktop = await start(
            undefined,
            `[peer_messaging]\nhost="127.0.0.1"\nenabled=true\nnode_id="desktop"\n[peer_messaging.peers.server]\nrole="connect"\nurl="ws://127.0.0.1:${String(port)}"\ntoken="${token}"\n`,
            "Desktop",
        );
        await online(server, "desktop");
        expect(await peer(server, "desktop")).toMatchObject({ source: "config", removable: false });
        expect(await peer(desktop, "server")).toMatchObject({ source: "config", removable: false });
        expect(await refused(server.mesh.removeNode(server.ctx, "desktop"))).toBe("configured");
        expect(await refused(desktop.mesh.removeNode(desktop.ctx, "server"))).toBe("configured");
        expect((await peer(server, "desktop"))?.online).toBe(true);
        // Nor is a hand-written peer replaced by pairing under its node ID.
        const created = await server.mesh.createInvitation(server.ctx);
        expect(await refused(desktop.mesh.acceptInvitation(desktop.ctx, created.code))).toBe(
            "configured",
        );
        const raw = joiner(created.code, "desktop");
        expect(await post(port, "/p2p/v1/pairing/start", raw.start)).toMatchObject({
            status: 409,
            body: { code: "configured" },
        });
        // A hand-written listener with no pairing keeps its loopback default.
        expect(desktop.lastReach()).toBe("loopback");
    });

    it("persists initial peerControlsThis atomically when pairing via invitation options", async () => {
        const port = await freePort();
        const inviter = await start(undefined, loopback(port), "Inviter");
        const joinerNode = await start(undefined, loopback(await freePort()), "Joiner");
        const controlOnly = defineMeshRpcMethod({
            name: "test.control_ping",
            access: "control",
            params: Type.Object({}),
            result: Type.Object({ ok: Type.Literal(true) }),
        });
        inviter.mesh.registerRpcHandler(controlOnly, async () => ({ ok: true as const }));
        joinerNode.mesh.registerRpcHandler(controlOnly, async () => ({ ok: true as const }));

        const created = await inviter.mesh.createInvitation(inviter.ctx, {
            peerControlsThis: false,
        });
        const accepted = await joinerNode.mesh.acceptInvitation(joinerNode.ctx, created.code, {
            peerControlsThis: true,
        });
        const inviterId = created.invitation.nodeId;
        const joinerId = (await joinerNode.mesh.nodes(joinerNode.ctx)).nodes.find(
            (n) => n.self,
        )!.nodeId!;
        expect(accepted.nodeId).toBe(inviterId);

        // Immediately on admission — with no separate setPeerControl call — inviter denies joiner
        // control while joiner allows inviter control.
        expect(inviter.mesh.peerControlsThis(joinerId)).toBe(false);
        expect(joinerNode.mesh.peerControlsThis(inviterId)).toBe(true);
        await online(inviter, joinerId);
        await online(joinerNode, inviterId);
        expect(
            await joinerNode.mesh.request(joinerNode.ctx, inviterId, controlOnly, {}),
        ).toMatchObject({ ok: false, error: { code: "forbidden" } });
        expect(await inviter.mesh.request(inviter.ctx, joinerId, controlOnly, {})).toEqual({
            ok: true,
            result: { ok: true },
        });
    });
});
