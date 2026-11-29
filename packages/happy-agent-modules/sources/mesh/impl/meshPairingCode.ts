import { createHash } from "node:crypto";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { peerNodeIdSchema } from "../../config/index.js";
import { meshIpv4ToNumber, meshNumberToIpv4 } from "./meshInterfaces.js";

/**
 * The pairing code, version 1: everything the joining installation needs, in one string.
 *
 * ```text
 * code     = "HPAIR" version base32(body ‖ checksum)
 * version  = "1"
 * body     = u32be(expiresAt, seconds) ‖ secret[32] ‖ u16be(port)
 *            ‖ lp8(ascii(nodeId)) ‖ lp8(utf8(name)) ‖ u8(count) ‖ host{count}
 * host     = 0x04 ipv4[4]  |  0x00 lp8(ascii(host))
 * checksum = SHA256("happy-mesh-pair-v1/code" ‖ version ‖ body)[0..4]
 * ```
 *
 * `lp8(x)` is one length byte then `x`. The text uses Crockford's base32 alphabet in upper case,
 * so a code is letters and digits only: it survives chat formatting, selects with a double
 * click, and fits a QR code's alphanumeric mode. Reading ignores case and everything that is
 * not a letter or digit. The checksum catches a code that was cut short or mistyped; it is not
 * a signature, because whoever can change a code can also read the secret inside it.
 */
export const MESH_PAIRING_CODE_PREFIX = "HPAIR";
export const MESH_PAIRING_CODE_VERSION = "1";
export const MESH_PAIRING_SECRET_BYTES = 32;
const MAX_NAME_BYTES = 64;
const MAX_HOSTS = 8;
const CHECKSUM_BYTES = 4;
const CHECKSUM_LABEL = "happy-mesh-pair-v1/code";
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A DNS name or an IP address literal, the way it is dialed. No port, scheme, or brackets. */
export const meshPairingHostSchema = Type.String({
    minLength: 1,
    maxLength: 253,
    pattern: "^[A-Za-z0-9.:_-]+$",
});

export const meshPairingCodeSchema = Type.Object(
    {
        /** The inviting installation's node ID. */
        nodeId: peerNodeIdSchema,
        /** Its display name, cut to 64 bytes of UTF-8. */
        name: Type.String({ maxLength: MAX_NAME_BYTES }),
        /** Where its peer listener may be reached, in the order to try. */
        hosts: Type.Array(meshPairingHostSchema, { minItems: 1, maxItems: MAX_HOSTS }),
        port: Type.Integer({ minimum: 1, maximum: 65535 }),
        /** The one-time secret. It is never sent to anyone; both sides only prove they hold it. */
        secret: Type.Uint8Array({
            minByteLength: MESH_PAIRING_SECRET_BYTES,
            maxByteLength: MESH_PAIRING_SECRET_BYTES,
        }),
        /** Epoch milliseconds, a whole second. */
        expiresAt: Type.Integer({ minimum: 0, maximum: 0xffffffff * 1000, multipleOf: 1000 }),
    },
    { additionalProperties: false },
);
export type MeshPairingCode = Static<typeof meshPairingCodeSchema>;

/**
 * Why a text is not a usable code: it is not one at all, it was written by a newer daemon, or
 * it is damaged. Whether it has expired is a separate question, asked of a code that was read.
 */
export type MeshPairingCodeFailure = "not_a_code" | "unsupported_version" | "corrupt";
export type MeshPairingCodeReading =
    | { readonly ok: true; readonly code: MeshPairingCode }
    | { readonly ok: false; readonly reason: MeshPairingCodeFailure };

/** A display name that fits the code: whole characters, at most 64 bytes of UTF-8. */
export function meshPairingCodeName(name: string): string {
    let fitted = "";
    for (const character of name) {
        if (Buffer.byteLength(fitted + character, "utf8") > MAX_NAME_BYTES) break;
        fitted += character;
    }
    return fitted;
}

export function encodeMeshPairingCode(code: MeshPairingCode): string {
    if (!Value.Check(meshPairingCodeSchema, code))
        throw new Error("The pairing code's contents are invalid.");
    const nodeId = Buffer.from(code.nodeId, "ascii");
    const name = Buffer.from(code.name, "utf8");
    // The schema counts characters; the length byte counts bytes.
    if (name.length > MAX_NAME_BYTES)
        throw new Error("The pairing code's display name is too long.");
    const header = Buffer.alloc(4 + MESH_PAIRING_SECRET_BYTES + 2);
    header.writeUInt32BE(code.expiresAt / 1000, 0);
    header.set(code.secret, 4);
    header.writeUInt16BE(code.port, 4 + MESH_PAIRING_SECRET_BYTES);
    const hosts = code.hosts.flatMap((host) => {
        const ipv4 = meshIpv4ToNumber(host);
        if (ipv4 !== undefined) {
            const packed = Buffer.alloc(5);
            packed.writeUInt8(4, 0);
            packed.writeUInt32BE(ipv4, 1);
            return [packed];
        }
        const text = Buffer.from(host, "ascii");
        return [Buffer.from([0, text.length]), text];
    });
    const body = Buffer.concat([
        header,
        Buffer.from([nodeId.length]),
        nodeId,
        Buffer.from([name.length]),
        name,
        Buffer.from([code.hosts.length]),
        ...hosts,
    ]);
    return (
        MESH_PAIRING_CODE_PREFIX +
        MESH_PAIRING_CODE_VERSION +
        base32Encode(Buffer.concat([body, checksum(MESH_PAIRING_CODE_VERSION, body)]))
    );
}

export function decodeMeshPairingCode(text: string): MeshPairingCodeReading {
    const failure = (reason: MeshPairingCodeFailure): MeshPairingCodeReading => ({
        ok: false,
        reason,
    });
    const compact = text.toUpperCase().replace(/[^0-9A-Z]/g, "");
    if (!compact.startsWith(MESH_PAIRING_CODE_PREFIX)) return failure("not_a_code");
    const version = compact.charAt(MESH_PAIRING_CODE_PREFIX.length);
    // A version is one character of the alphabet; anything else was never a code.
    if (version === "" || !ALPHABET.includes(version)) return failure("not_a_code");
    if (version !== MESH_PAIRING_CODE_VERSION) return failure("unsupported_version");
    const bytes = base32Decode(compact.slice(MESH_PAIRING_CODE_PREFIX.length + 1));
    if (bytes === undefined || bytes.length <= CHECKSUM_BYTES) return failure("corrupt");
    const body = bytes.subarray(0, bytes.length - CHECKSUM_BYTES);
    if (!checksum(version, body).equals(bytes.subarray(bytes.length - CHECKSUM_BYTES)))
        return failure("corrupt");
    const code = readBody(body);
    return code !== undefined && Value.Check(meshPairingCodeSchema, code)
        ? { ok: true, code }
        : failure("corrupt");
}

/** Whether a code that was read can no longer be used at `now`, by this machine's clock. */
export function meshPairingCodeExpired(code: MeshPairingCode, now: number): boolean {
    return now >= code.expiresAt;
}

/** The fields of a body, or `undefined` when it ends early or carries anything after its end. */
function readBody(body: Buffer): unknown {
    let offset = 0;
    const take = (length: number): Buffer | undefined => {
        if (offset + length > body.length) return undefined;
        offset += length;
        return body.subarray(offset - length, offset);
    };
    const prefixed = (): Buffer | undefined => {
        const length = take(1);
        return length === undefined ? undefined : take(length.readUInt8(0));
    };
    const header = take(4 + MESH_PAIRING_SECRET_BYTES + 2);
    const nodeId = prefixed();
    const name = prefixed();
    const count = take(1)?.readUInt8(0);
    if (header === undefined || nodeId === undefined || name === undefined || count === undefined)
        return undefined;
    const hosts: string[] = [];
    for (let index = 0; index < count; index++) {
        const kind = take(1)?.readUInt8(0);
        const host = kind === 4 ? take(4) : kind === 0 ? prefixed() : undefined;
        if (host === undefined) return undefined;
        hosts.push(kind === 4 ? meshNumberToIpv4(host.readUInt32BE(0)) : host.toString("ascii"));
    }
    if (offset !== body.length) return undefined;
    const text = name.toString("utf8");
    // Bytes that are not UTF-8 decode to replacement characters and no longer round-trip.
    if (!Buffer.from(text, "utf8").equals(name)) return undefined;
    return {
        nodeId: nodeId.toString("ascii"),
        name: text,
        hosts,
        port: header.readUInt16BE(4 + MESH_PAIRING_SECRET_BYTES),
        secret: Buffer.from(header.subarray(4, 4 + MESH_PAIRING_SECRET_BYTES)),
        expiresAt: header.readUInt32BE(0) * 1000,
    };
}

function checksum(version: string, body: Buffer): Buffer {
    return createHash("sha256")
        .update(CHECKSUM_LABEL, "utf8")
        .update(version, "utf8")
        .update(body)
        .digest()
        .subarray(0, CHECKSUM_BYTES);
}

function base32Encode(bytes: Buffer): string {
    let text = "";
    let buffer = 0;
    let bits = 0;
    for (const byte of bytes) {
        buffer = (buffer << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            bits -= 5;
            text += ALPHABET.charAt((buffer >>> bits) & 31);
        }
        buffer &= (1 << bits) - 1;
    }
    if (bits > 0) text += ALPHABET.charAt((buffer << (5 - bits)) & 31);
    return text;
}

/** The bytes of a base32 text, or `undefined` for a character outside the alphabet. */
function base32Decode(text: string): Buffer | undefined {
    const bytes: number[] = [];
    let buffer = 0;
    let bits = 0;
    for (const character of text) {
        const value = ALPHABET.indexOf(character);
        if (value < 0) return undefined;
        buffer = (buffer << 5) | value;
        bits += 5;
        if (bits >= 8) {
            bits -= 8;
            bytes.push((buffer >>> bits) & 255);
        }
        buffer &= (1 << bits) - 1;
    }
    return Buffer.from(bytes);
}
