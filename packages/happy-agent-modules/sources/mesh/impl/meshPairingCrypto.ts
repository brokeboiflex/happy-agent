import {
    createHash,
    createHmac,
    createPrivateKey,
    createPublicKey,
    diffieHellman,
    generateKeyPairSync,
    hkdfSync,
    timingSafeEqual,
    type KeyObject,
} from "node:crypto";

/**
 * The key agreement of mesh pairing v1, as the "Pairing" section of `API_P2P.md` specifies it.
 * It is the construction the mobile connector pairs phones with, on the same Node primitives,
 * under its own labels and with both node IDs in the transcript instead of an address:
 *
 * ```text
 * ID  = SHA256("happy-mesh-pair-v1/invitation" ‖ s)[0..16]
 * C   = SHA256("happy-mesh-pair-v1/commit" ‖ J ‖ Nj)
 * TH  = SHA256("happy-mesh-pair-v1" ‖ lp(s) ‖ lp(C) ‖ lp(J) ‖ lp(I) ‖ lp(Nj) ‖ lp(Ni)
 *              ‖ lp(utf8(inviterNodeId)) ‖ lp(utf8(joinerNodeId)))
 * PRK = HKDF-Extract(salt = TH, ikm = X25519(own private key, peer public key))
 * confirmKey, pairToken = HKDF-Expand(PRK, "happy-mesh-pair-v1 <purpose>", 32)
 * MAC(role) = HMAC-SHA256(confirmKey, role ‖ TH)
 * ```
 *
 * `s` is the invitation's 32-byte secret, `J`/`Nj` the joiner's ephemeral public key and nonce,
 * `I`/`Ni` the inviter's, and `lp(x)` a 4-byte big-endian length then `x`. The secret is only
 * ever hashed into the transcript: an observer of the exchange sees neither it nor the X25519
 * result, so they can derive neither MAC nor the pair token.
 */
const LABEL = "happy-mesh-pair-v1";
const PKCS8_X25519_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

export type MeshPairingRole = "joiner" | "inviter";

export interface MeshPairingKey {
    readonly privateKey: KeyObject;
    readonly publicKey: Buffer;
}

export interface MeshPairingTranscript {
    readonly secret: Buffer;
    readonly commitment: Buffer;
    readonly joinerPublicKey: Buffer;
    readonly inviterPublicKey: Buffer;
    readonly joinerNonce: Buffer;
    readonly inviterNonce: Buffer;
    readonly inviterNodeId: string;
    readonly joinerNodeId: string;
}

export interface MeshPairingSecrets {
    readonly transcriptHash: Buffer;
    readonly confirmKey: Buffer;
    /** The long-lived pair token: base64url of 32 bytes, the form `[peer_messaging]` stores. */
    readonly pairToken: string;
}

/** A fresh X25519 key, or the one with this private scalar for fixed test vectors. */
export function createMeshPairingKey(privateScalar?: Buffer): MeshPairingKey {
    const privateKey =
        privateScalar === undefined
            ? generateKeyPairSync("x25519").privateKey
            : createPrivateKey({
                  key: Buffer.concat([PKCS8_X25519_PREFIX, exact(privateScalar, "private key")]),
                  format: "der",
                  type: "pkcs8",
              });
    const jwk = createPublicKey(privateKey).export({ format: "jwk" });
    if (typeof jwk.x !== "string") throw new Error("Node returned no X25519 public key.");
    return { privateKey, publicKey: exact(Buffer.from(jwk.x, "base64url"), "public key") };
}

/**
 * The public name of an invitation: what a joiner sends so the inviter can find the secret
 * without the secret crossing the wire. It reveals nothing that helps guess the secret.
 */
export function meshPairingInvitationId(secret: Buffer): string {
    return createHash("sha256")
        .update(`${LABEL}/invitation`, "utf8")
        .update(exact(secret, "secret"))
        .digest()
        .subarray(0, 16)
        .toString("base64url");
}

export function meshPairingCommitment(joinerPublicKey: Buffer, joinerNonce: Buffer): Buffer {
    return createHash("sha256")
        .update(`${LABEL}/commit`, "utf8")
        .update(exact(joinerPublicKey, "public key"))
        .update(exact(joinerNonce, "nonce"))
        .digest();
}

/**
 * The shared secret, refusing every low-order key. Clamping makes each of them produce zero,
 * which OpenSSL refuses outright; the explicit check keeps that guarantee on any build.
 */
export function meshPairingSharedSecret(own: KeyObject, peerPublicKey: Buffer): Buffer {
    let shared: Buffer;
    try {
        const publicKey = createPublicKey({
            key: {
                kty: "OKP",
                crv: "X25519",
                x: exact(peerPublicKey, "public key").toString("base64url"),
            },
            format: "jwk",
        });
        shared = diffieHellman({ privateKey: own, publicKey });
    } catch {
        throw new Error("The other installation's public key is not usable for pairing.");
    }
    if (shared.length !== 32 || shared.every((byte) => byte === 0)) {
        throw new Error("The other installation's public key is not usable for pairing.");
    }
    return shared;
}

export function meshPairingTranscriptHash(transcript: MeshPairingTranscript): Buffer {
    const hash = createHash("sha256").update(LABEL, "utf8");
    for (const part of [
        exact(transcript.secret, "secret"),
        exact(transcript.commitment, "commitment"),
        exact(transcript.joinerPublicKey, "public key"),
        exact(transcript.inviterPublicKey, "public key"),
        exact(transcript.joinerNonce, "nonce"),
        exact(transcript.inviterNonce, "nonce"),
        Buffer.from(transcript.inviterNodeId, "utf8"),
        Buffer.from(transcript.joinerNodeId, "utf8"),
    ]) {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(part.length);
        hash.update(length).update(part);
    }
    return hash.digest();
}

export function deriveMeshPairingSecrets(
    shared: Buffer,
    transcriptHash: Buffer,
): MeshPairingSecrets {
    const expand = (purpose: string) =>
        Buffer.from(hkdfSync("sha256", shared, transcriptHash, `${LABEL} ${purpose}`, 32));
    return {
        transcriptHash,
        confirmKey: expand("confirm"),
        pairToken: expand("pair-token").toString("base64url"),
    };
}

export function meshPairingMac(
    confirmKey: Buffer,
    transcriptHash: Buffer,
    role: MeshPairingRole,
): Buffer {
    return createHmac("sha256", confirmKey).update(role, "utf8").update(transcriptHash).digest();
}

export function meshPairingBytesEqual(left: Buffer, right: Buffer): boolean {
    return left.length === right.length && timingSafeEqual(left, right);
}

function exact(value: Buffer, name: string): Buffer {
    if (value.length !== 32) throw new Error(`The pairing ${name} must be 32 bytes.`);
    return value;
}
