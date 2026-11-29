import { request } from "node:http";

const MAX_RESPONSE_BYTES = 4096;

/** What a peer listener said, or `undefined` when nothing usable came back in time. */
export interface MeshPairingAnswer {
    readonly status: number;
    /** The parsed JSON body, or `undefined` when there was none or it was not JSON. */
    readonly body: unknown;
}

/**
 * One `POST` of JSON to a peer listener's pairing route over plain HTTP. It never follows a
 * redirect, reads at most 4 KiB of answer, and gives up at the deadline. A refused connection,
 * a timeout, and an oversized answer are all `undefined`: that address did not answer.
 */
export async function meshPairingPost(input: {
    readonly host: string;
    readonly port: number;
    readonly path: string;
    readonly body: unknown;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
}): Promise<MeshPairingAnswer | undefined> {
    return await new Promise((resolve) => {
        let settled = false;
        const finish = (answer: MeshPairingAnswer | undefined): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            input.signal?.removeEventListener("abort", abandon);
            resolve(answer);
        };
        const abandon = (): void => {
            outgoing.destroy();
            finish(undefined);
        };
        const payload = Buffer.from(JSON.stringify(input.body), "utf8");
        const outgoing = request(
            {
                host: input.host,
                port: input.port,
                path: input.path,
                method: "POST",
                headers: {
                    Connection: "close",
                    "Content-Length": payload.length,
                    "Content-Type": "application/json",
                },
            },
            (response) => {
                const chunks: Buffer[] = [];
                let size = 0;
                response.on("data", (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > MAX_RESPONSE_BYTES) abandon();
                    else chunks.push(chunk);
                });
                response.on("error", () => finish(undefined));
                response.on("end", () => {
                    let body: unknown;
                    try {
                        body =
                            chunks.length === 0
                                ? undefined
                                : (JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
                    } catch {
                        body = undefined;
                    }
                    finish({ status: response.statusCode ?? 0, body });
                });
            },
        );
        const timer = setTimeout(abandon, input.timeoutMs);
        outgoing.on("error", () => finish(undefined));
        if (input.signal?.aborted === true) {
            abandon();
            return;
        }
        input.signal?.addEventListener("abort", abandon, { once: true });
        outgoing.end(payload);
    });
}
