import { describe, expect, it } from "vitest";
import {
    MESH_PAIRING_FAILURE_WINDOW_MS,
    MESH_PAIRING_MAX_FAILURES,
    MeshPairingAttempts,
} from "../../sources/mesh/impl/meshPairingAttempts.js";

describe("the bound on refused pairing requests", () => {
    it("lets requests through until the window holds the limit, then turns every one away", () => {
        const attempts = new MeshPairingAttempts();
        for (let index = 0; index < MESH_PAIRING_MAX_FAILURES; index++) {
            expect(attempts.allowed(1000 + index)).toBe(true);
            attempts.failed(1000 + index);
        }
        expect(attempts.allowed(1000 + MESH_PAIRING_MAX_FAILURES)).toBe(false);
        // Being turned away is not itself counted, so the block does not extend itself.
        expect(attempts.allowed(1000 + MESH_PAIRING_FAILURE_WINDOW_MS - 1)).toBe(false);
    });

    it("opens again as the oldest refusal leaves the window", () => {
        const attempts = new MeshPairingAttempts(3, 1000);
        attempts.failed(0);
        attempts.failed(400);
        attempts.failed(800);
        expect(attempts.allowed(999)).toBe(false);
        expect(attempts.allowed(1000)).toBe(true);
        attempts.failed(1000);
        expect(attempts.allowed(1399)).toBe(false);
        expect(attempts.allowed(1400)).toBe(true);
        expect(attempts.allowed(60_000)).toBe(true);
    });

    it("never counts a request that was not refused", () => {
        const attempts = new MeshPairingAttempts(2, 1000);
        for (let index = 0; index < 100; index++) expect(attempts.allowed(index)).toBe(true);
        attempts.failed(100);
        expect(attempts.allowed(101)).toBe(true);
    });

    it("keeps no more history than the limit, however many refusals arrive", () => {
        const attempts = new MeshPairingAttempts(2, 1000);
        for (let index = 0; index < 10_000; index++) attempts.failed(index);
        // Only the two newest matter, at 9,998 and 9,999: it opens when the older one leaves.
        expect(attempts.allowed(10_997)).toBe(false);
        expect(attempts.allowed(10_998)).toBe(true);
    });
});
