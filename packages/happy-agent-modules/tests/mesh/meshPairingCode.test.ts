import { describe, expect, it } from "vitest";
import {
    decodeMeshPairingCode,
    encodeMeshPairingCode,
    meshPairingCodeExpired,
    meshPairingCodeName,
    type MeshPairingCode,
} from "../../sources/mesh/impl/meshPairingCode.js";

const EXPIRES_AT = 1_764_400_600_000;
const code: MeshPairingCode = {
    nodeId: "steves-mac-k3f9x2",
    name: "Steve's Mac",
    hosts: ["100.72.10.5", "192.168.1.20"],
    port: 24780,
    secret: Buffer.from("03".repeat(32), "hex"),
    expiresAt: EXPIRES_AT,
};
function read(text: string): MeshPairingCode {
    const reading = decodeMeshPairingCode(text);
    if (!reading.ok) throw new Error(`The code did not read: ${reading.reason}`);
    return reading.code;
}
/** The same code with one character of its body replaced by another of the alphabet. */
function withCharacter(text: string, index: number): string {
    const replacement = text.charAt(index) === "7" ? "8" : "7";
    return text.slice(0, index) + replacement + text.slice(index + 1);
}

describe("the pairing code", () => {
    it("carries the node, its name, its addresses in order, the port, the secret, and the expiry", () => {
        const text = encodeMeshPairingCode(code);
        const back = read(text);
        expect({ ...back, secret: Buffer.from(back.secret).toString("hex") }).toEqual({
            ...code,
            secret: "03".repeat(32),
        });
        // Encoding is a function of the contents: the same invitation is the same code.
        expect(encodeMeshPairingCode(back)).toBe(text);
    });

    it("is one short run of capital letters and digits that starts with its version", () => {
        const text = encodeMeshPairingCode(code);
        expect(text).toMatch(/^HPAIR1[0-9A-HJKMNP-TV-Z]+$/);
        // Two addresses and ordinary names stay well inside one QR code and one chat line.
        expect(text.length).toBeLessThan(160);
    });

    it("carries host names, IPv6 literals, and names in any script", () => {
        const wide: MeshPairingCode = {
            ...code,
            nodeId: "A".repeat(64),
            name: "書斎のパソコン 🖥️",
            hosts: [
                "gaming-pc.tail1234.ts.net",
                "fd7a:115c:a1e0::1",
                "10.0.0.7",
                "255.255.255.255",
                "0.0.0.1",
            ],
            port: 65535,
        };
        const back = read(encodeMeshPairingCode(wide));
        expect(back.hosts).toEqual(wide.hosts);
        expect(back.name).toBe(wide.name);
        expect(back.nodeId).toBe(wide.nodeId);
        expect(back.port).toBe(65535);
    });

    it("reads a code that was lower-cased, wrapped, quoted, or grouped on the way", () => {
        const text = encodeMeshPairingCode(code);
        const mangled = `  "${text
            .toLowerCase()
            .replace(/(.{8})/g, "$1-")
            .replace(/(.{40})/g, "$1\n")}"\n`;
        expect(read(mangled)).toEqual(read(text));
    });

    it("refuses a code from a later format version without guessing at it", () => {
        const text = encodeMeshPairingCode(code);
        expect(decodeMeshPairingCode(`HPAIR2${text.slice(6)}`)).toEqual({
            ok: false,
            reason: "unsupported_version",
        });
    });

    it("refuses text that was never a code", () => {
        for (const text of ["", "hello", "HPAIR", "pairing is fun", "HPAI R"])
            expect(decodeMeshPairingCode(text)).toEqual({ ok: false, reason: "not_a_code" });
    });

    it("refuses a code with any character changed, cut short, or extended", () => {
        const text = encodeMeshPairingCode(code);
        for (let index = 6; index < text.length - 1; index++)
            expect(decodeMeshPairingCode(withCharacter(text, index)), `index ${index}`).toEqual({
                ok: false,
                reason: "corrupt",
            });
        for (const damaged of [
            text.slice(0, -1),
            text.slice(0, 40),
            "HPAIR1",
            `${text}00`,
            `${text}I`,
        ])
            expect(decodeMeshPairingCode(damaged), damaged).toEqual({
                ok: false,
                reason: "corrupt",
            });
    });

    it("says a code has expired from its own expiry and the reader's clock", () => {
        const back = read(encodeMeshPairingCode(code));
        expect(meshPairingCodeExpired(back, EXPIRES_AT - 1)).toBe(false);
        expect(meshPairingCodeExpired(back, EXPIRES_AT)).toBe(true);
        expect(meshPairingCodeExpired(back, EXPIRES_AT + 60_000)).toBe(true);
    });

    it("refuses to write contents the format cannot carry", () => {
        const bad: Array<Partial<MeshPairingCode>> = [
            { hosts: [] },
            { hosts: Array.from({ length: 9 }, (_, index) => `10.0.0.${index}`) },
            { hosts: ["has space"] },
            { hosts: ["ws://10.0.0.1"] },
            { port: 0 },
            { secret: Buffer.alloc(31) },
            { expiresAt: EXPIRES_AT + 1 },
            { nodeId: "-leading" },
            // 64 characters, far more than 64 bytes.
            { name: "書".repeat(64) },
        ];
        for (const change of bad)
            expect(
                () => encodeMeshPairingCode({ ...code, ...change }),
                JSON.stringify(change),
            ).toThrow();
    });

    it("fits a long display name on a character boundary", () => {
        expect(meshPairingCodeName("Steve's Mac")).toBe("Steve's Mac");
        const fitted = meshPairingCodeName("書".repeat(64));
        expect(fitted).toBe("書".repeat(21));
        expect(Buffer.byteLength(fitted, "utf8")).toBeLessThanOrEqual(64);
        // A surrogate pair is never split.
        expect(meshPairingCodeName("🖥️".repeat(40)).endsWith("\ud83d")).toBe(false);
        expect(read(encodeMeshPairingCode({ ...code, name: fitted })).name).toBe(fitted);
    });
});
