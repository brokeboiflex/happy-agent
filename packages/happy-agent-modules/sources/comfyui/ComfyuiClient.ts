import { createHash } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/** How long one ordinary request may take. ComfyUI answers these from its event loop. */
const REQUEST_TIMEOUT_MS = 15000;
/** Uploads and downloads move a whole file. */
const FILE_TIMEOUT_MS = 120000;
/** The largest answer read into memory. Model lists and history entries are far smaller. */
const MAX_JSON_BYTES = 8 * 1024 * 1024;
/** The largest file one output may be. */
export const MAX_COMFYUI_OUTPUT_BYTES = 512 * 1024 * 1024;

/** ComfyUI did not answer at all: nothing listens there, or it stopped answering in time. */
export class ComfyuiUnreachable extends Error {
    /** True when the connection was refused: nothing listens there, rather than something slow. */
    readonly refused: boolean;
    constructor(message: string, cause: unknown) {
        super(message, { cause });
        this.refused = connectionRefused(cause);
    }
}

/** Node reports a refused connection as the cause's `ECONNREFUSED`, Bun as `ConnectionRefused`. */
function connectionRefused(error: unknown): boolean {
    for (let current = error, depth = 0; depth < 4; depth++) {
        if (typeof current !== "object" || current === null) return false;
        const code = (current as { code?: unknown }).code;
        if (code === "ECONNREFUSED" || code === "ConnectionRefused") return true;
        current = (current as { cause?: unknown }).cause;
    }
    return false;
}
/** Something answered, but not the way ComfyUI does. */
export class ComfyuiProtocolError extends Error {
    readonly status: number | undefined;
    constructor(message: string, status?: number) {
        super(message);
        this.status = status;
    }
}

const nullableNumber = Type.Optional(Type.Union([Type.Number(), Type.Null()]));

/** `GET /system_stats`. Only what the daemon reads is named; ComfyUI sends more. */
export const comfyuiSystemStatsSchema = Type.Object({
    system: Type.Object({
        comfyui_version: Type.String(),
        os: Type.Optional(Type.String()),
        ram_total: nullableNumber,
        ram_free: nullableNumber,
    }),
    devices: Type.Array(
        Type.Object({
            name: Type.String(),
            type: Type.String(),
            vram_total: nullableNumber,
            vram_free: nullableNumber,
        }),
    ),
});
export type ComfyuiSystemStats = Static<typeof comfyuiSystemStatsSchema>;

/**
 * One entry of `GET /queue`: `[number, prompt_id, prompt, extra_data, outputs_to_execute]`.
 * Only the prompt ID is read.
 */
const queueEntrySchema = Type.Array(Type.Unknown(), { minItems: 2 });
const queueSchema = Type.Object({
    queue_running: Type.Array(queueEntrySchema),
    queue_pending: Type.Array(queueEntrySchema),
});
/** The prompt IDs ComfyUI is running and holding, in its own order. */
export interface ComfyuiQueue {
    readonly running: readonly string[];
    readonly pending: readonly string[];
}

/** One problem ComfyUI found with one input of one node while validating a workflow. */
const nodeErrorSchema = Type.Object({
    type: Type.String(),
    message: Type.String(),
    details: Type.Optional(Type.String()),
    extra_info: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});
export const comfyuiNodeErrorsSchema = Type.Record(
    Type.String(),
    Type.Object({
        errors: Type.Array(nodeErrorSchema),
        class_type: Type.Optional(Type.String()),
        dependent_outputs: Type.Optional(Type.Array(Type.String())),
    }),
);
export type ComfyuiNodeErrors = Static<typeof comfyuiNodeErrorsSchema>;
const submitAcceptedSchema = Type.Object({
    prompt_id: Type.String(),
    number: Type.Optional(Type.Number()),
});
const submitRejectedSchema = Type.Object({
    error: Type.Union([
        Type.Object({
            type: Type.String(),
            message: Type.String(),
            details: Type.Optional(Type.String()),
        }),
        // Older servers answered with a bare sentence.
        Type.String(),
    ]),
    node_errors: Type.Optional(Type.Unknown()),
});
/** ComfyUI refused a workflow before running anything. */
export interface ComfyuiRejection {
    readonly type: string;
    readonly message: string;
    readonly details: string;
    readonly nodeErrors: ComfyuiNodeErrors;
}
export type ComfyuiSubmit =
    | { readonly ok: true; readonly promptId: string }
    | { readonly ok: false; readonly rejection: ComfyuiRejection };

/** One `[event, data]` pair of a history entry's `status.messages`. */
const statusMessageSchema = Type.Tuple([Type.String(), Type.Record(Type.String(), Type.Unknown())]);
export const comfyuiHistoryEntrySchema = Type.Object({
    outputs: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    status: Type.Optional(
        Type.Object({
            status_str: Type.String(),
            completed: Type.Boolean(),
            messages: Type.Optional(Type.Array(Type.Unknown())),
        }),
    ),
});
/** A finished prompt as `GET /history/{prompt_id}` reports it. */
export interface ComfyuiHistoryEntry {
    /** `success` or `error`; an interrupted prompt is an `error` too. */
    readonly status: string;
    readonly completed: boolean;
    /** The events of the run, oldest first: `execution_error`, `execution_interrupted`, and so on. */
    readonly messages: ReadonlyArray<readonly [string, Record<string, unknown>]>;
    /** What each output node produced, by node ID. */
    readonly outputs: Readonly<Record<string, unknown>>;
}

const uploadedSchema = Type.Object({
    name: Type.String({ minLength: 1 }),
    subfolder: Type.Optional(Type.String()),
    type: Type.Optional(Type.String()),
});
/** Where ComfyUI stored an uploaded file, under the name it chose. */
export interface ComfyuiUploaded {
    readonly name: string;
    readonly subfolder: string;
}

/** One file an output node wrote, as history names it. */
export interface ComfyuiFile {
    readonly filename: string;
    readonly subfolder: string;
    /** `output`, `temp`, or `input`. */
    readonly type: string;
}

type Fetch = typeof globalThis.fetch;

/**
 * The HTTP API of one ComfyUI server. It has no authentication. Requests carry neither an
 * `Origin` nor a `Sec-Fetch-Site` header, because a loopback ComfyUI answers 403 to a request
 * whose origin differs from its own host.
 */
export class ComfyuiClient {
    readonly baseUrl: string;
    readonly #fetch: Fetch;

    constructor(baseUrl: string, fetchImplementation: Fetch = globalThis.fetch) {
        this.baseUrl = baseUrl.replace(/\/+$/u, "");
        this.#fetch = fetchImplementation;
    }

    /** Version and devices. This is also how a ComfyUI is told from anything else on a port. */
    async systemStats(
        signal?: AbortSignal,
        timeoutMs = REQUEST_TIMEOUT_MS,
    ): Promise<ComfyuiSystemStats> {
        return await this.#json("GET", "/system_stats", comfyuiSystemStatsSchema, {
            signal,
            timeoutMs,
        });
    }

    /** The names of ComfyUI's model folders: `checkpoints`, `loras`, and so on. */
    async modelFolders(signal?: AbortSignal): Promise<string[]> {
        return await this.#json("GET", "/models", Type.Array(Type.String()), { signal });
    }

    /** The files of one model folder, as ComfyUI names them. An unknown folder has none. */
    async models(folder: string, signal?: AbortSignal): Promise<string[]> {
        try {
            return await this.#json(
                "GET",
                `/models/${encodeURIComponent(folder)}`,
                Type.Array(Type.String()),
                { signal },
            );
        } catch (error) {
            if (error instanceof ComfyuiProtocolError && error.status === 404) return [];
            throw error;
        }
    }

    async queue(signal?: AbortSignal): Promise<ComfyuiQueue> {
        const queue = await this.#json("GET", "/queue", queueSchema, { signal });
        const ids = (entries: unknown[][]): string[] =>
            entries.flatMap((entry) => (typeof entry[1] === "string" ? [entry[1]] : []));
        return { running: ids(queue.queue_running), pending: ids(queue.queue_pending) };
    }

    /**
     * Queue a workflow under a prompt ID of the caller's choosing. ComfyUI does not refuse an ID
     * it has seen: queueing twice runs twice, so a caller looks the ID up before it asks again.
     */
    async submit(
        workflow: Record<string, unknown>,
        options: { readonly promptId: string; readonly clientId?: string },
        signal?: AbortSignal,
    ): Promise<ComfyuiSubmit> {
        const response = await this.#request("POST", "/prompt", {
            signal,
            body: JSON.stringify({
                prompt: workflow,
                prompt_id: options.promptId,
                ...(options.clientId === undefined ? {} : { client_id: options.clientId }),
            }),
            headers: { "content-type": "application/json" },
        });
        const body = await readJson(response);
        if (response.ok) {
            if (!Value.Check(submitAcceptedSchema, body))
                throw new ComfyuiProtocolError("ComfyUI accepted a workflow without naming it.");
            return { ok: true, promptId: body.prompt_id };
        }
        if (response.status !== 400 || !Value.Check(submitRejectedSchema, body))
            throw new ComfyuiProtocolError(
                `ComfyUI answered ${String(response.status)} to a workflow.`,
                response.status,
            );
        const error =
            typeof body.error === "string"
                ? { type: "error", message: body.error, details: "" }
                : body.error;
        return {
            ok: false,
            rejection: {
                type: error.type,
                message: error.message,
                details: error.details ?? "",
                nodeErrors: Value.Check(comfyuiNodeErrorsSchema, body.node_errors)
                    ? body.node_errors
                    : {},
            },
        };
    }

    /** A prompt that has ended, or `undefined` while ComfyUI still holds or runs it, or never had it. */
    async history(
        promptId: string,
        signal?: AbortSignal,
    ): Promise<ComfyuiHistoryEntry | undefined> {
        const history = await this.#json(
            "GET",
            `/history/${encodeURIComponent(promptId)}`,
            Type.Record(Type.String(), Type.Unknown()),
            { signal },
        );
        const entry = history[promptId];
        if (!Value.Check(comfyuiHistoryEntrySchema, entry) || entry.status === undefined)
            return undefined;
        return {
            status: entry.status.status_str,
            completed: entry.status.completed,
            messages: (entry.status.messages ?? []).flatMap((message) =>
                Value.Check(statusMessageSchema, message) ? [message] : [],
            ),
            outputs: entry.outputs ?? {},
        };
    }

    /**
     * Download one file ComfyUI wrote into `path`, and return its size and SHA-256. A file
     * larger than `MAX_COMFYUI_OUTPUT_BYTES` is refused and nothing is left behind.
     */
    async download(
        file: ComfyuiFile,
        path: string,
        signal?: AbortSignal,
    ): Promise<{ readonly size: number; readonly sha256: string }> {
        const query = new URLSearchParams({
            filename: file.filename,
            subfolder: file.subfolder,
            type: file.type,
        });
        const response = await this.#request("GET", `/view?${query.toString()}`, {
            signal,
            timeoutMs: FILE_TIMEOUT_MS,
        });
        if (!response.ok || response.body === null) {
            await response.body?.cancel().catch(() => undefined);
            throw new ComfyuiProtocolError(
                `ComfyUI answered ${String(response.status)} for its output ${file.filename}.`,
                response.status,
            );
        }
        const hash = createHash("sha256");
        // Opened before the first byte is read, so a file that cannot be created says so itself.
        const target = await open(path, "wx");
        let size = 0;
        let written = true;
        try {
            for await (const chunk of response.body) {
                size += chunk.byteLength;
                if (size > MAX_COMFYUI_OUTPUT_BYTES)
                    throw new ComfyuiProtocolError(
                        `ComfyUI's output ${file.filename} is larger than this daemon accepts.`,
                    );
                hash.update(chunk);
                written = false;
                await target.write(chunk);
                written = true;
            }
            await target.close();
        } catch (error) {
            await target.close().catch(() => undefined);
            await unlink(path).catch(() => undefined);
            // A failed write is this machine's disk, not ComfyUI going away.
            if (!written || error instanceof ComfyuiProtocolError) throw error;
            throw unreachable(error, this.baseUrl);
        }
        return { size, sha256: hash.digest("hex") };
    }

    /**
     * Put a file into ComfyUI's input folder, replacing one of the same name there. The answer
     * says what a loader node must be given: `subfolder/name`, or the name alone.
     */
    async upload(
        bytes: Uint8Array,
        name: string,
        subfolder: string,
        signal?: AbortSignal,
    ): Promise<ComfyuiUploaded> {
        const form = new FormData();
        form.append("image", new Blob([bytes]), name);
        form.append("type", "input");
        form.append("subfolder", subfolder);
        form.append("overwrite", "true");
        const response = await this.#request("POST", "/upload/image", {
            signal,
            body: form,
            timeoutMs: FILE_TIMEOUT_MS,
        });
        const body = await readJson(response);
        if (!response.ok || !Value.Check(uploadedSchema, body))
            throw new ComfyuiProtocolError(
                `ComfyUI answered ${String(response.status)} to the upload of ${name}.`,
                response.status,
            );
        return { name: body.name, subfolder: body.subfolder ?? "" };
    }

    /**
     * Stop one prompt: take it out of the queue if it waits there, and interrupt it if it runs.
     * Naming the prompt keeps another client's running work untouched.
     */
    async cancel(promptId: string, signal?: AbortSignal): Promise<void> {
        const headers = { "content-type": "application/json" };
        await this.#request("POST", "/queue", {
            signal,
            headers,
            body: JSON.stringify({ delete: [promptId] }),
        }).then(drain);
        await this.#request("POST", "/interrupt", {
            signal,
            headers,
            body: JSON.stringify({ prompt_id: promptId }),
        }).then(drain);
    }

    /** The WebSocket address ComfyUI reports progress on for one client ID. */
    socketUrl(clientId: string): string {
        const url = new URL(`${this.baseUrl}/ws`);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        url.searchParams.set("clientId", clientId);
        return url.toString();
    }

    async #json<Schema extends TSchema>(
        method: string,
        path: string,
        schema: Schema,
        options: { signal?: AbortSignal | undefined; timeoutMs?: number },
    ): Promise<Static<Schema>> {
        const response = await this.#request(method, path, options);
        if (!response.ok) {
            await drain(response);
            throw new ComfyuiProtocolError(
                `ComfyUI answered ${String(response.status)} to ${method} ${path}.`,
                response.status,
            );
        }
        const body = await readJson(response);
        if (!Value.Check(schema, body))
            throw new ComfyuiProtocolError(
                `The answer to ${method} ${path} is not what ComfyUI sends.`,
            );
        return body;
    }

    async #request(
        method: string,
        path: string,
        options: {
            signal?: AbortSignal | undefined;
            timeoutMs?: number;
            body?: string | FormData;
            headers?: Record<string, string>;
        },
    ): Promise<Response> {
        const deadline = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
        try {
            return await this.#fetch(`${this.baseUrl}${path}`, {
                method,
                redirect: "error",
                signal:
                    options.signal === undefined
                        ? deadline
                        : AbortSignal.any([options.signal, deadline]),
                ...(options.body === undefined ? {} : { body: options.body }),
                ...(options.headers === undefined ? {} : { headers: options.headers }),
            });
        } catch (error) {
            throw unreachable(error, this.baseUrl);
        }
    }
}

function unreachable(error: unknown, baseUrl: string): ComfyuiUnreachable {
    return new ComfyuiUnreachable(
        `ComfyUI at ${baseUrl} did not answer${error instanceof Error && error.name === "TimeoutError" ? " in time" : ""}.`,
        error,
    );
}

async function drain(response: Response): Promise<void> {
    await response.body?.cancel().catch(() => undefined);
}

/** The JSON body of an answer, or `undefined` when it is not JSON or is implausibly large. */
async function readJson(response: Response): Promise<unknown> {
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) {
        await drain(response);
        return undefined;
    }
    let text: string;
    try {
        text = await response.text();
    } catch {
        return undefined;
    }
    if (text.length > MAX_JSON_BYTES) return undefined;
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return undefined;
    }
}
