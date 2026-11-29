/**
 * How many file bytes one `transfer.read` answer carries. Base64 turns three bytes into four
 * characters and a mesh frame holds 128 KiB with its envelope, so 90 KiB of file is 120 KiB of
 * text and leaves room for the rest of the frame.
 */
export const MESH_TRANSFER_CHUNK_BYTES = 90 * 1024;
/**
 * How many reads one node keeps unanswered with one peer, across all its transfers. A session
 * buffers at most 1 MiB of outgoing data and refuses a frame beyond that, so four answers of
 * 120 KiB leave half of it for messages, records, and other procedures.
 */
export const MESH_TRANSFER_WINDOW = 4;

/** One byte range of a file, as a read request names it. */
export interface TransferChunk {
    readonly offset: number;
    readonly length: number;
}

/**
 * Where a file that was partly received is taken up again: the largest whole number of chunks
 * that the `.part` file already holds. A `.part` file longer than the file it is for is not a
 * beginning of it, so nothing of it is kept.
 */
export function transferResumeOffset(
    partBytes: number,
    size: number,
    chunkBytes = MESH_TRANSFER_CHUNK_BYTES,
): number {
    if (!Number.isSafeInteger(partBytes) || partBytes <= 0 || partBytes > size) return 0;
    if (partBytes === size) return size;
    return Math.floor(partBytes / chunkBytes) * chunkBytes;
}

/**
 * The reads of one file: which range to ask for next, and what may be written once an answer
 * arrives. At most `window` ranges are asked for or held at a time, so the memory one file takes
 * is bounded by the window whatever its size, and bytes reach the caller strictly in order, which
 * is what lets a hash be computed while writing.
 */
export class TransferWindow {
    readonly #size: number;
    readonly #chunkBytes: number;
    readonly #window: number;
    /** Ranges that failed and are asked for again before any new one. */
    readonly #retry: number[] = [];
    /** Offsets asked for and not yet answered. */
    readonly #asked = new Set<number>();
    /** Answers that arrived ahead of the range before them. */
    readonly #held = new Map<number, Uint8Array>();
    #next: number;
    #written: number;

    constructor(
        size: number,
        startOffset = 0,
        chunkBytes = MESH_TRANSFER_CHUNK_BYTES,
        window = MESH_TRANSFER_WINDOW,
    ) {
        if (!Number.isSafeInteger(size) || size < 0) throw new Error("The file size is invalid.");
        if (!Number.isSafeInteger(startOffset) || startOffset < 0 || startOffset > size)
            throw new Error("The starting offset is outside the file.");
        if (chunkBytes < 1 || window < 1) throw new Error("The window is invalid.");
        this.#size = size;
        this.#chunkBytes = chunkBytes;
        this.#window = window;
        this.#next = startOffset;
        this.#written = startOffset;
    }

    /** Bytes handed to the caller in order so far, counting the bytes it started with. */
    get written(): number {
        return this.#written;
    }
    get done(): boolean {
        return this.#written === this.#size;
    }
    /** Ranges asked for and not yet answered. */
    get outstanding(): number {
        return this.#asked.size;
    }
    /** Bytes held in memory waiting for an earlier range. */
    get heldBytes(): number {
        let bytes = 0;
        for (const data of this.#held.values()) bytes += data.byteLength;
        return bytes;
    }

    /** The next range to ask for, or `undefined` while the window is full or nothing is left. */
    take(): TransferChunk | undefined {
        if (this.#asked.size + this.#held.size >= this.#window) return undefined;
        const offset = this.#retry.shift() ?? (this.#next < this.#size ? this.#next : undefined);
        if (offset === undefined) return undefined;
        if (offset === this.#next) this.#next = Math.min(this.#size, offset + this.#chunkBytes);
        this.#asked.add(offset);
        return { offset, length: Math.min(this.#chunkBytes, this.#size - offset) };
    }

    /**
     * Take the answer for the range at `offset`. Returns the bytes that can be written now, in
     * order: none while an earlier range is still missing, and several when this answer was the
     * missing one. An answer of the wrong length, or for a range that was not asked for, throws.
     */
    deliver(offset: number, data: Uint8Array): Uint8Array[] {
        if (!this.#asked.delete(offset)) throw new Error("That range was not asked for.");
        if (data.byteLength !== Math.min(this.#chunkBytes, this.#size - offset))
            throw new Error("The answer does not hold the range that was asked for.");
        this.#held.set(offset, data);
        const ready: Uint8Array[] = [];
        for (;;) {
            const next = this.#held.get(this.#written);
            if (next === undefined) break;
            this.#held.delete(this.#written);
            this.#written += next.byteLength;
            ready.push(next);
        }
        return ready;
    }

    /** The range at `offset` was not answered; it is asked for again before any new range. */
    fail(offset: number): void {
        if (this.#asked.delete(offset)) this.#retry.push(offset);
    }
}

/**
 * A counting limit per key, here per peer node: every transfer with that node shares its permits,
 * so several transfers together still keep only one window of reads unanswered.
 */
export class TransferPermits {
    readonly #limit: number;
    readonly #held = new Map<string, number>();
    readonly #waiting = new Map<string, Array<() => void>>();

    constructor(limit = MESH_TRANSFER_WINDOW) {
        this.#limit = limit;
    }

    /** Permits `key` holds now. */
    held(key: string): number {
        return this.#held.get(key) ?? 0;
    }

    /** Wait for a permit. Resolves with the function that gives it back; calling it twice is safe. */
    async acquire(key: string, signal?: AbortSignal): Promise<() => void> {
        signal?.throwIfAborted();
        if (this.held(key) >= this.#limit)
            await new Promise<void>((resolve, reject) => {
                const queue = this.#waiting.get(key) ?? [];
                const granted = (): void => {
                    signal?.removeEventListener("abort", aborted);
                    resolve();
                };
                const aborted = (): void => {
                    const index = queue.indexOf(granted);
                    if (index >= 0) queue.splice(index, 1);
                    reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
                };
                queue.push(granted);
                this.#waiting.set(key, queue);
                signal?.addEventListener("abort", aborted, { once: true });
            });
        else this.#held.set(key, this.held(key) + 1);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const next = this.#waiting.get(key)?.shift();
            // A waiter takes the permit over directly, so the count never dips below the truth.
            if (next !== undefined) next();
            else if (this.held(key) <= 1) this.#held.delete(key);
            else this.#held.set(key, this.held(key) - 1);
        };
    }
}
