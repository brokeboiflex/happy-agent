import { Type, type Static } from "@sinclair/typebox";
import { peerNodeIdSchema } from "../config/index.js";

const timestampSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
/** Base64url of exactly 32 bytes: a key, a nonce, a commitment, or a MAC. */
const bytes32Schema = Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" });
/** Base64url of the 16 bytes that name an invitation without revealing its secret. */
export const meshInvitationIdSchema = Type.String({ pattern: "^[A-Za-z0-9_-]{22}$" });

/**
 * The bodies of the two pairing routes of the peer listener, under "Pairing" in `API_P2P.md`.
 * Unknown properties are ignored, so a newer installation may add optional ones.
 */
export const meshPairingStartRequestSchema = Type.Object({
    version: Type.Literal(1),
    invitationId: meshInvitationIdSchema,
    /** `C`, the joiner's commitment to the key and nonce it reveals in `finish`. */
    commitment: bytes32Schema,
    /** The joining installation's node ID, the one the inviter will know it by. */
    nodeId: peerNodeIdSchema,
});
export const meshPairingStartResponseSchema = Type.Object({
    /** `I`, the inviter's ephemeral public key. */
    publicKey: bytes32Schema,
    /** `Ni`. */
    nonce: bytes32Schema,
});
export const meshPairingFinishRequestSchema = Type.Object({
    version: Type.Literal(1),
    invitationId: meshInvitationIdSchema,
    /** `J`, the key the joiner committed to. */
    publicKey: bytes32Schema,
    /** `Nj`. */
    nonce: bytes32Schema,
    /** `MAC("joiner")`: proof that the joiner holds the invitation's secret. */
    mac: bytes32Schema,
});
export const meshPairingFinishResponseSchema = Type.Object({
    /** `MAC("inviter")`: proof that the answer comes from the installation that invited. */
    mac: bytes32Schema,
});
/** Every refusal of a pairing route. `code` is stable; `error` is for a person to read. */
export const meshPairingRefusalSchema = Type.Object({
    error: Type.String({ maxLength: 512 }),
    code: Type.String({ maxLength: 64 }),
});

/** One open invitation as clients see it. The code itself is returned only when it is created. */
export const meshInvitationSchema = Type.Object({
    invitationId: meshInvitationIdSchema,
    /** The inviting installation: this node. */
    nodeId: peerNodeIdSchema,
    name: Type.String(),
    createdAt: timestampSchema,
    expiresAt: timestampSchema,
    /** `host:port` of every address the code offers, in the order a joiner tries them. */
    addresses: Type.Array(Type.String()),
    /** True when every address names this machine alone, so no other machine can use the code. */
    loopbackOnly: Type.Boolean(),
});
export type MeshInvitation = Static<typeof meshInvitationSchema>;

export const meshInvitationCreatedSchema = Type.Object({
    invitation: meshInvitationSchema,
    /** The pairing code to paste or scan on the other installation. A one-time secret. */
    code: Type.String(),
});
export type MeshInvitationCreated = Static<typeof meshInvitationCreatedSchema>;

export const meshInvitationListSchema = Type.Object({
    invitations: Type.Array(meshInvitationSchema),
});
export type MeshInvitationList = Static<typeof meshInvitationListSchema>;

/** What accepting a code joined. */
export const meshPairingAcceptedSchema = Type.Object({
    /** The node this installation is now paired with. */
    nodeId: peerNodeIdSchema,
    name: Type.String(),
    /** The `host:port` that answered, which this installation dials from now on. */
    address: Type.String(),
    /** Whether the link was already up when this answer was written. */
    online: Type.Boolean(),
});
export type MeshPairingAccepted = Static<typeof meshPairingAcceptedSchema>;

export const meshNodeRemovalSchema = Type.Object({
    nodeId: peerNodeIdSchema,
    /** The peer is gone from this installation. */
    removed: Type.Literal(true),
    /** Whether the other installation also forgot this one. */
    peerForgot: Type.Boolean(),
    /**
     * `forgot`; `unreachable` when it could not be asked, because it is offline or runs a daemon
     * that cannot be asked; or `kept` when it answered that its own settings name this node.
     */
    peerOutcome: Type.Union([
        Type.Literal("forgot"),
        Type.Literal("unreachable"),
        Type.Literal("kept"),
    ]),
    /** One human-readable sentence saying what happened. */
    message: Type.String({ maxLength: 1024 }),
});
export type MeshNodeRemoval = Static<typeof meshNodeRemovalSchema>;

/**
 * Why a pairing operation did not happen. Stable names: the API reports them as `reason`
 * beside its error code, and tools return them to the model.
 */
export type MeshPairingFailure =
    /** The text is not a pairing code, or is damaged. */
    | "invalid_code"
    /** The code was written by a newer daemon than this one understands. */
    | "unsupported_code"
    | "expired"
    /** The inviter has no open invitation for the code: used, cancelled, expired, or too old. */
    | "closed"
    /** One side could not prove it holds the invitation's secret. */
    | "refused"
    /** None of the code's addresses answered. */
    | "unreachable"
    | "rate_limited"
    /** The code was created on this very installation, or both use the same node ID. */
    | "same_node"
    /** The node is set up in `happy.toml`, which the daemon does not rewrite. */
    | "configured"
    /** A device with that node ID is connected right now. */
    | "connected"
    | "too_many_invitations"
    /** The peer listener is not serving, for example because its port is taken. */
    | "listener_unavailable"
    /** This machine has no address another machine could dial. */
    | "no_address"
    | "not_found"
    /** The settings could not be saved or applied. */
    | "failed";

/** A pairing operation that did not happen, with a sentence a person can read. */
export class MeshPairingError extends Error {
    readonly reason: MeshPairingFailure;

    constructor(reason: MeshPairingFailure, message: string) {
        super(message);
        this.name = "MeshPairingError";
        this.reason = reason;
    }
}
