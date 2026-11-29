import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { WebSocket, type RawData } from "ws";

/** How far the node that is running has come, as ComfyUI counts it. */
export interface ComfyuiProgress {
    readonly nodeId: string;
    /** `null` when ComfyUI says only which node runs. */
    readonly value: number | null;
    readonly max: number | null;
}

const text = Type.String();
const amount = Type.Number();
/** `executing`: which node a prompt has reached; `node` is `null` when it has ended. */
const executingSchema = Type.Object({
    type: Type.Literal("executing"),
    data: Type.Object({ prompt_id: text, node: Type.Union([text, Type.Null()]) }),
});
/** `progress`: a sampler's step counter. */
const progressSchema = Type.Object({
    type: Type.Literal("progress"),
    data: Type.Object({ prompt_id: text, node: Type.Optional(text), value: amount, max: amount }),
});
/** `progress_state`, sent by newer servers: every node's counter and state at once. */
const progressStateSchema = Type.Object({
    type: Type.Literal("progress_state"),
    data: Type.Object({
        prompt_id: text,
        nodes: Type.Record(
            text,
            Type.Object({ state: text, value: Type.Optional(amount), max: Type.Optional(amount) }),
        ),
    }),
});

/**
 * What one frame of ComfyUI's WebSocket says about the progress of a prompt, or `undefined`
 * for the frames that say nothing about it. Binary frames are previews and are not read.
 */
export function readComfyuiProgress(
    frame: unknown,
): { readonly promptId: string; readonly progress: ComfyuiProgress } | undefined {
    if (Value.Check(progressSchema, frame))
        return {
            promptId: frame.data.prompt_id,
            progress: {
                nodeId: frame.data.node ?? "",
                value: frame.data.value,
                max: frame.data.max,
            },
        };
    if (Value.Check(progressStateSchema, frame)) {
        const running = Object.entries(frame.data.nodes).findLast(
            ([, node]) => node.state === "running",
        );
        if (running === undefined) return undefined;
        const [nodeId, node] = running;
        // A node that counts to one only says that it runs.
        const counted = node.max !== undefined && node.max > 1 && node.value !== undefined;
        return {
            promptId: frame.data.prompt_id,
            progress: {
                nodeId,
                value: counted ? (node.value ?? null) : null,
                max: counted ? (node.max ?? null) : null,
            },
        };
    }
    if (Value.Check(executingSchema, frame) && frame.data.node !== null)
        return {
            promptId: frame.data.prompt_id,
            progress: { nodeId: frame.data.node, value: null, max: null },
        };
    return undefined;
}

/**
 * Listens to one ComfyUI's WebSocket for the progress of the prompts queued under its client
 * ID. It is a convenience and nothing depends on it: whether a prompt has ended is read from
 * ComfyUI's history, so a socket that never opens or closes early only means no step counts.
 */
export class ComfyuiProgressFeed {
    readonly #url: string;
    readonly #onProgress: (promptId: string, progress: ComfyuiProgress) => void;
    #socket: WebSocket | undefined;
    #closed = false;

    constructor(url: string, onProgress: (promptId: string, progress: ComfyuiProgress) => void) {
        this.#url = url;
        this.#onProgress = onProgress;
    }

    /** Open the socket if it is not open. Safe to call before every prompt. */
    open(): void {
        if (this.#closed || this.#socket !== undefined) return;
        let socket: WebSocket;
        try {
            // No Origin header: a loopback ComfyUI refuses a client whose origin is not its own.
            socket = new WebSocket(this.#url, {
                handshakeTimeout: 5000,
                maxPayload: 16 * 1024 * 1024,
            });
        } catch {
            return;
        }
        this.#socket = socket;
        const forget = (): void => {
            if (this.#socket === socket) this.#socket = undefined;
        };
        socket.on("message", (data: RawData, binary: boolean) => {
            if (binary) return;
            let frame: unknown;
            try {
                frame = JSON.parse(rawText(data));
            } catch {
                return;
            }
            const read = readComfyuiProgress(frame);
            if (read !== undefined) this.#onProgress(read.promptId, read.progress);
        });
        socket.on("close", forget);
        socket.on("error", () => {
            forget();
            socket.terminate();
        });
    }

    close(): void {
        this.#closed = true;
        this.#socket?.terminate();
        this.#socket = undefined;
    }
}

function rawText(data: RawData): string {
    if (Buffer.isBuffer(data)) return data.toString("utf8");
    if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
    return Buffer.from(data).toString("utf8");
}
