import { createHash, createHmac, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
    createMeshPairingKey,
    deriveMeshPairingSecrets,
    meshPairingBytesEqual,
    meshPairingCommitment,
    meshPairingInvitationId,
    meshPairingMac,
    meshPairingSharedSecret,
    meshPairingTranscriptHash,
} from "../../sources/mesh/impl/meshPairingCrypto.js";

const hex = (value: string) => Buffer.from(value, "hex");
const sha256 = (...parts: Array<string | Buffer>) => {
    const hash = createHash("sha256");
    for (const part of parts) hash.update(part);
    return hash.digest();
};
/** `lp(x)`: a 4-byte big-endian length, then `x`. */
const lp = (value: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(value.length);
    return Buffer.concat([length, value]);
};

// The fixed vector of "Pairing" in API_P2P.md: joiner key 01×32, inviter key 02×32, secret
// 03×32, joiner nonce 04×32, inviter nonce 05×32, inviter node "mac", joiner node "pc".
const joiner = createMeshPairingKey(hex("01".repeat(32)));
const inviter = createMeshPairingKey(hex("02".repeat(32)));
const secret = hex("03".repeat(32));
const joinerNonce = hex("04".repeat(32));
const inviterNonce = hex("05".repeat(32));
const transcript = (changes: Partial<Parameters<typeof meshPairingTranscriptHash>[0]> = {}) => ({
    secret,
    commitment: meshPairingCommitment(joiner.publicKey, joinerNonce),
    joinerPublicKey: joiner.publicKey,
    inviterPublicKey: inviter.publicKey,
    joinerNonce,
    inviterNonce,
    inviterNodeId: "mac",
    joinerNodeId: "pc",
    ...changes,
});

describe("the key agreement of mesh pairing", () => {
    it("uses X25519 as RFC 7748 defines it", () => {
        // The public keys and shared secret of these two scalars are facts of the curve, the
        // same ones the mobile connector's vectors in API.md list.
        expect(joiner.publicKey.toString("hex")).toBe(
            "a4e09292b651c278b9772c569f5fa9bb13d906b46ab68c9df9dc2b4409f8a209",
        );
        expect(inviter.publicKey.toString("hex")).toBe(
            "ce8d3ad1ccb633ec7b70c17814a5c76ecd029685050d344745ba05870e587d59",
        );
        const fromJoiner = meshPairingSharedSecret(joiner.privateKey, inviter.publicKey);
        const fromInviter = meshPairingSharedSecret(inviter.privateKey, joiner.publicKey);
        expect(fromJoiner.toString("hex")).toBe(
            "2ed76ab549b1e73c031eb49c9448f0798aea81b698279a0c3dc3e49fbfc4b953",
        );
        expect(fromInviter.equals(fromJoiner)).toBe(true);
    });

    it("derives every value the way the specification writes it", () => {
        // Computed here from the formulas of the specification, not through the code under test.
        const label = "happy-mesh-pair-v1";
        const commitment = sha256(`${label}/commit`, joiner.publicKey, joinerNonce);
        const transcriptHash = sha256(
            label,
            lp(secret),
            lp(commitment),
            lp(joiner.publicKey),
            lp(inviter.publicKey),
            lp(joinerNonce),
            lp(inviterNonce),
            lp(Buffer.from("mac", "utf8")),
            lp(Buffer.from("pc", "utf8")),
        );
        const shared = hex("2ed76ab549b1e73c031eb49c9448f0798aea81b698279a0c3dc3e49fbfc4b953");
        const expand = (purpose: string) =>
            Buffer.from(hkdfSync("sha256", shared, transcriptHash, `${label} ${purpose}`, 32));
        const mac = (role: string) =>
            createHmac("sha256", expand("confirm")).update(role).update(transcriptHash).digest();

        expect(meshPairingInvitationId(secret)).toBe(
            sha256(`${label}/invitation`, secret).subarray(0, 16).toString("base64url"),
        );
        expect(meshPairingCommitment(joiner.publicKey, joinerNonce).equals(commitment)).toBe(true);
        expect(meshPairingTranscriptHash(transcript()).equals(transcriptHash)).toBe(true);
        const secrets = deriveMeshPairingSecrets(shared, meshPairingTranscriptHash(transcript()));
        expect(secrets.confirmKey.equals(expand("confirm"))).toBe(true);
        expect(secrets.pairToken).toBe(expand("pair-token").toString("base64url"));
        for (const role of ["joiner", "inviter"] as const)
            expect(
                meshPairingMac(secrets.confirmKey, secrets.transcriptHash, role).equals(mac(role)),
            ).toBe(true);
    });

    it("matches the fixed vector of the specification", () => {
        const hash = meshPairingTranscriptHash(transcript());
        const secrets = deriveMeshPairingSecrets(
            meshPairingSharedSecret(inviter.privateKey, joiner.publicKey),
            hash,
        );
        expect({
            invitationId: meshPairingInvitationId(secret),
            commitment: meshPairingCommitment(joiner.publicKey, joinerNonce).toString("hex"),
            transcriptHash: hash.toString("hex"),
            confirmKey: secrets.confirmKey.toString("hex"),
            pairToken: secrets.pairToken,
            joinerMac: meshPairingMac(secrets.confirmKey, hash, "joiner").toString("hex"),
            inviterMac: meshPairingMac(secrets.confirmKey, hash, "inviter").toString("hex"),
        }).toEqual(VECTOR);
    });

    it("gives both sides the same pair token, in the form the peer settings store", () => {
        const a = createMeshPairingKey();
        const b = createMeshPairingKey();
        const hash = meshPairingTranscriptHash(
            transcript({
                commitment: meshPairingCommitment(a.publicKey, joinerNonce),
                joinerPublicKey: a.publicKey,
                inviterPublicKey: b.publicKey,
            }),
        );
        const left = deriveMeshPairingSecrets(
            meshPairingSharedSecret(a.privateKey, b.publicKey),
            hash,
        );
        const right = deriveMeshPairingSecrets(
            meshPairingSharedSecret(b.privateKey, a.publicKey),
            hash,
        );
        expect(left.pairToken).toBe(right.pairToken);
        expect(left.pairToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(left.pairToken).not.toBe(VECTOR.pairToken);
    });

    it("changes every derived value when any part of the transcript differs", () => {
        const shared = meshPairingSharedSecret(joiner.privateKey, inviter.publicKey);
        const base = deriveMeshPairingSecrets(shared, meshPairingTranscriptHash(transcript()));
        const baseMac = meshPairingMac(base.confirmKey, base.transcriptHash, "joiner");
        const changes: Array<Partial<Parameters<typeof meshPairingTranscriptHash>[0]>> = [
            // Someone who does not hold the invitation's secret.
            { secret: hex("06".repeat(32)) },
            { commitment: hex("07".repeat(32)) },
            { joinerNonce: hex("08".repeat(32)) },
            { inviterNonce: hex("09".repeat(32)) },
            { inviterNodeId: "nas" },
            { joinerNodeId: "laptop" },
            // The two node IDs are separate fields, not one run of characters.
            { inviterNodeId: "macp", joinerNodeId: "c" },
        ];
        for (const change of changes) {
            const other = deriveMeshPairingSecrets(
                shared,
                meshPairingTranscriptHash(transcript(change)),
            );
            expect(other.pairToken, JSON.stringify(Object.keys(change))).not.toBe(base.pairToken);
            expect(
                meshPairingBytesEqual(
                    meshPairingMac(other.confirmKey, other.transcriptHash, "joiner"),
                    baseMac,
                ),
            ).toBe(false);
        }
    });

    it("gives the two roles different proofs, so one cannot be reflected as the other", () => {
        const secrets = deriveMeshPairingSecrets(
            meshPairingSharedSecret(joiner.privateKey, inviter.publicKey),
            meshPairingTranscriptHash(transcript()),
        );
        expect(
            meshPairingBytesEqual(
                meshPairingMac(secrets.confirmKey, secrets.transcriptHash, "joiner"),
                meshPairingMac(secrets.confirmKey, secrets.transcriptHash, "inviter"),
            ),
        ).toBe(false);
    });

    it("gives a party with other keys a different token even when it knows the secret's transcript", () => {
        const intruder = createMeshPairingKey();
        const hash = meshPairingTranscriptHash(transcript());
        const honest = deriveMeshPairingSecrets(
            meshPairingSharedSecret(joiner.privateKey, inviter.publicKey),
            hash,
        );
        const guessed = deriveMeshPairingSecrets(
            meshPairingSharedSecret(intruder.privateKey, inviter.publicKey),
            hash,
        );
        expect(guessed.pairToken).not.toBe(honest.pairToken);
        expect(guessed.confirmKey.equals(honest.confirmKey)).toBe(false);
    });

    it("refuses a low-order public key and values of the wrong length", () => {
        // The all-zero point and the point of order one both give an all-zero shared secret.
        for (const point of [Buffer.alloc(32), Buffer.concat([Buffer.from([1]), Buffer.alloc(31)])])
            expect(() => meshPairingSharedSecret(joiner.privateKey, point)).toThrow("not usable");
        expect(() => meshPairingSharedSecret(joiner.privateKey, Buffer.alloc(31))).toThrow();
        expect(() => meshPairingCommitment(Buffer.alloc(33), joinerNonce)).toThrow("32 bytes");
        expect(() => meshPairingInvitationId(Buffer.alloc(16))).toThrow("32 bytes");
        expect(() => meshPairingTranscriptHash(transcript({ secret: Buffer.alloc(8) }))).toThrow(
            "32 bytes",
        );
    });

    it("names an invitation without revealing its secret, and differently for each secret", () => {
        const id = meshPairingInvitationId(secret);
        expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
        expect(meshPairingInvitationId(hex("06".repeat(32)))).not.toBe(id);
        expect(secret.toString("base64url")).not.toContain(id);
    });

    it("compares proofs without accepting a different length", () => {
        expect(meshPairingBytesEqual(hex("aa".repeat(32)), hex("aa".repeat(32)))).toBe(true);
        expect(meshPairingBytesEqual(hex("aa".repeat(32)), hex("ab".repeat(32)))).toBe(false);
        expect(meshPairingBytesEqual(hex("aa".repeat(32)), hex("aa".repeat(31)))).toBe(false);
    });
});

// As listed under "Test vector" in API_P2P.md. The test above derives the same values from the
// formulas alone, so this pins the published numbers rather than the code to itself.
const VECTOR = {
    invitationId: "TA2pURd831F31XaEZis-Jw",
    commitment: "6e0c8221ae2fd77d0edff569d0637ddc90fa4d3c0c832175e75d4e72670e6f07",
    transcriptHash: "2d72c4c55f95374fbca5b1c074d0dafe27facc0ba6da1f903fc827c874534dfd",
    confirmKey: "df26f6771d55494de6e73d7fd83a069e650817affa93b24e99757b6e5bc5e422",
    pairToken: "KAbpUK41bynOARwT3N2VVh0KUDVWXhwZcWs8b5zfMIU",
    joinerMac: "22730d95ef497f4508c4f1dd3b60cafbd83539b165cd2c890166797c5a4f3f88",
    inviterMac: "65edcc33a5b85a8a7bb8577518743971783b084e78c3c37078c056d0316c5be4",
};
