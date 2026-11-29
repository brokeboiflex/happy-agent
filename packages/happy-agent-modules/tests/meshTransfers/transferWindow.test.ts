import { describe, expect, it } from "vitest";
import { PEER_MAX_FRAME } from "../../sources/peerMessaging/index.js";
import {
    MESH_TRANSFER_CHUNK_BYTES,
    MESH_TRANSFER_WINDOW,
    TransferPermits,
    transferResumeOffset,
    TransferWindow,
} from "../../sources/meshTransfers/impl/transferWindow.js";

const bytes = (length: number, fill: number): Uint8Array => new Uint8Array(length).fill(fill);

describe("the size of one read", () => {
    it("fits a mesh frame with its envelope, even when every byte is the worst case for base64", () => {
        const frame = JSON.stringify({
            type: "response",
            requestId: "q".repeat(32),
            ok: true,
            result: {
                ok: true,
                data: Buffer.alloc(MESH_TRANSFER_CHUNK_BYTES, 0xff).toString("base64"),
                sha256: "f".repeat(64),
            },
        });
        expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(PEER_MAX_FRAME);
        // A window of answers leaves at least half of a session's 1 MiB buffer for everything else.
        expect(Buffer.byteLength(frame) * MESH_TRANSFER_WINDOW).toBeLessThanOrEqual(512 * 1024);
    });
});

describe("the reads of one file", () => {
    it("asks for at most a window of ranges and hands bytes back in order", () => {
        const window = new TransferWindow(25, 0, 10, 2);
        expect(window.take()).toEqual({ offset: 0, length: 10 });
        expect(window.take()).toEqual({ offset: 10, length: 10 });
        // The window is full until an answer is written.
        expect(window.take()).toBeUndefined();
        expect(window.outstanding).toBe(2);

        // The later range arrives first and is held, so nothing can be written yet.
        expect(window.deliver(10, bytes(10, 2))).toEqual([]);
        expect(window.heldBytes).toBe(10);
        expect(window.take()).toBeUndefined();

        // The missing range releases both, in order.
        expect(window.deliver(0, bytes(10, 1))).toEqual([bytes(10, 1), bytes(10, 2)]);
        expect(window.written).toBe(20);
        expect(window.heldBytes).toBe(0);

        // The last range is the remainder of the file.
        expect(window.take()).toEqual({ offset: 20, length: 5 });
        expect(window.take()).toBeUndefined();
        expect(window.done).toBe(false);
        expect(window.deliver(20, bytes(5, 3))).toEqual([bytes(5, 3)]);
        expect(window.done).toBe(true);
        expect(window.take()).toBeUndefined();
    });

    it("never holds more than a window of ranges, whatever the file size", () => {
        const size = 100 * MESH_TRANSFER_CHUNK_BYTES + 7;
        const window = new TransferWindow(size);
        let written = 0;
        while (!window.done) {
            const asked = [];
            for (let chunk = window.take(); chunk !== undefined; chunk = window.take())
                asked.push(chunk);
            expect(asked.length).toBeGreaterThan(0);
            expect(window.outstanding).toBeLessThanOrEqual(MESH_TRANSFER_WINDOW);
            // Answer newest first, the worst order for memory.
            for (const chunk of asked.reverse()) {
                for (const ready of window.deliver(chunk.offset, bytes(chunk.length, 0)))
                    written += ready.byteLength;
                expect(window.heldBytes).toBeLessThanOrEqual(
                    MESH_TRANSFER_WINDOW * MESH_TRANSFER_CHUNK_BYTES,
                );
            }
        }
        expect(written).toBe(size);
    });

    it("asks again for a range that was not answered before asking for a new one", () => {
        const window = new TransferWindow(40, 0, 10, 2);
        window.take();
        window.take();
        window.fail(0);
        expect(window.outstanding).toBe(1);
        expect(window.take()).toEqual({ offset: 0, length: 10 });
        expect(window.take()).toBeUndefined();
        expect(window.deliver(10, bytes(10, 2))).toEqual([]);
        expect(window.deliver(0, bytes(10, 1))).toHaveLength(2);
        expect(window.take()).toEqual({ offset: 20, length: 10 });
    });

    it("starts where a partial file ends", () => {
        const window = new TransferWindow(35, 20, 10, 4);
        expect(window.written).toBe(20);
        expect(window.take()).toEqual({ offset: 20, length: 10 });
        expect(window.take()).toEqual({ offset: 30, length: 5 });
        expect(window.take()).toBeUndefined();
    });

    it("has nothing to ask for an empty file or a complete partial file", () => {
        expect(new TransferWindow(0).done).toBe(true);
        expect(new TransferWindow(0).take()).toBeUndefined();
        expect(new TransferWindow(30, 30, 10).done).toBe(true);
    });

    it("refuses an answer of the wrong length or for a range it did not ask for", () => {
        const window = new TransferWindow(25, 0, 10, 2);
        window.take();
        expect(() => window.deliver(0, bytes(9, 0))).toThrow();
        expect(() => window.deliver(10, bytes(10, 0))).toThrow();
        expect(() => new TransferWindow(10, 11)).toThrow();
    });
});

describe("where a partly received file is taken up again", () => {
    it.each([
        // [bytes in the .part file, file size, where to resume]
        [0, 100, 0],
        [9, 100, 0],
        [10, 100, 10],
        [25, 100, 20],
        [99, 100, 90],
        // A complete partial file needs only its check.
        [100, 100, 100],
        // Longer than the file: not a beginning of it.
        [101, 100, 0],
        [50, 0, 0],
        [Number.NaN, 100, 0],
        [-5, 100, 0],
    ])("%d bytes of a %d byte file resume at %d", (part, size, expected) => {
        expect(transferResumeOffset(part, size, 10)).toBe(expected);
    });

    it("keeps whole chunks of the real chunk size", () => {
        const part = 3 * MESH_TRANSFER_CHUNK_BYTES + 1234;
        expect(transferResumeOffset(part, 10 * MESH_TRANSFER_CHUNK_BYTES)).toBe(
            3 * MESH_TRANSFER_CHUNK_BYTES,
        );
    });
});

describe("the reads one node keeps unanswered with one peer", () => {
    it("are shared by every transfer with that peer and counted per peer", async () => {
        const permits = new TransferPermits(2);
        const first = await permits.acquire("pc");
        const second = await permits.acquire("pc");
        // Another peer has a window of its own.
        const other = await permits.acquire("nas");
        expect(permits.held("pc")).toBe(2);
        expect(permits.held("nas")).toBe(1);

        let third: (() => void) | undefined;
        const waiting = permits.acquire("pc").then((release) => {
            third = release;
        });
        await Promise.resolve();
        expect(third).toBeUndefined();

        first();
        await waiting;
        expect(third).toBeDefined();
        expect(permits.held("pc")).toBe(2);
        // Giving a permit back twice gives back one.
        first();
        expect(permits.held("pc")).toBe(2);
        second();
        third!();
        other();
        expect(permits.held("pc")).toBe(0);
        expect(permits.held("nas")).toBe(0);
    });

    it("stops waiting when the transfer is stopped, without taking a permit", async () => {
        const permits = new TransferPermits(1);
        const held = await permits.acquire("pc");
        const stop = new AbortController();
        const waiting = permits.acquire("pc", stop.signal);
        stop.abort();
        await expect(waiting).rejects.toThrow();
        held();
        expect(permits.held("pc")).toBe(0);
        const next = await permits.acquire("pc");
        expect(permits.held("pc")).toBe(1);
        next();
    });
});
