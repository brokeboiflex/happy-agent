/** Refused requests the pairing routes tolerate inside one window before answering nobody. */
export const MESH_PAIRING_MAX_FAILURES = 10;
export const MESH_PAIRING_FAILURE_WINDOW_MS = 60_000;
/** Handshakes one invitation may begin. One more revokes it, used or not. */
export const MESH_PAIRING_MAX_STARTS = 5;

/**
 * Counts the pairing requests that were refused, across every invitation, in a sliding window.
 * Once the window holds `limit` of them, every request is turned away until the oldest leaves
 * it. The secret is 256 random bits, so the bound is not what keeps a guess from succeeding; it
 * keeps the routes from being a free oracle and from costing a key agreement per packet.
 */
export class MeshPairingAttempts {
    readonly #limit: number;
    readonly #windowMs: number;
    #failures: number[] = [];

    constructor(
        limit: number = MESH_PAIRING_MAX_FAILURES,
        windowMs: number = MESH_PAIRING_FAILURE_WINDOW_MS,
    ) {
        this.#limit = limit;
        this.#windowMs = windowMs;
    }

    /** Whether a request arriving at `now` may be examined at all. */
    allowed(now: number): boolean {
        this.#failures = this.#failures.filter((at) => now - at < this.#windowMs);
        return this.#failures.length < this.#limit;
    }

    /** Record one refused request. */
    failed(now: number): void {
        this.#failures.push(now);
        // Only the newest `limit` can still matter; the list never grows with the traffic.
        if (this.#failures.length > this.#limit)
            this.#failures = this.#failures.slice(-this.#limit);
    }
}
