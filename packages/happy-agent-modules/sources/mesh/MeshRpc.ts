import { createId } from "@paralleldrive/cuid2";
import { withAgentDatabase } from "@slopus/happy-agent-base";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { detach, withLifetime, type Context } from "@steve.kite/stdlib";
import {
    peerMeshMethodSchema,
    PEER_MESH_MAX_TIMEOUT,
    type PeerMeshFrame,
    type PeerMeshWrite,
} from "../peerMessaging/index.js";

export const MESH_RPC_DEFAULT_TIMEOUT = 10000;
const MAX_PENDING_PER_NODE = 32;
const MAX_INBOUND_PER_NODE = 32;

/** Access class for a mesh procedure. Omitting it defaults to `"control"` (fail closed). */
export type MeshRpcAccess = "link" | "control";

/**
 * One named procedure a node answers for its peers. Both ends share the definition: the node
 * that answers registers a handler for it, and the node that asks passes it to `request`.
 * Parameters and results are checked against these schemas on both ends, after dropping the
 * properties an end does not know, so a newer node may add optional ones.
 */
export interface MeshRpcMethod<Params extends TSchema = TSchema, Result extends TSchema = TSchema> {
    /** Dotted lower-case, such as `wake.send`. The first segment names the owning feature. */
    readonly name: string;
    /** Whether any linked peer may call it (`link`) or only one that controls this node (`control`). */
    readonly access?: MeshRpcAccess;
    readonly params: Params;
    readonly result: Result;
}

export function defineMeshRpcMethod<Params extends TSchema, Result extends TSchema>(
    method: MeshRpcMethod<Params, Result>,
): MeshRpcMethod<Params, Result> {
    if (!Value.Check(peerMeshMethodSchema, method.name))
        throw new Error(`The mesh method name "${method.name}" is invalid.`);
    return method;
}

/** Who is asking. The peer session authenticated this node ID; a handler decides what it may do. */
export interface MeshRpcCaller {
    readonly nodeId: string;
}

/**
 * Answers one request. The context's lifetime aborts when the caller's deadline passes or its
 * session closes. A throw reaches the caller only as `handler_error` without its message, so a
 * failure the caller should understand belongs in the result schema.
 */
export type MeshRpcHandler<Params extends TSchema, Result extends TSchema> = (
    ctx: Context,
    params: Static<Params>,
    caller: MeshRpcCaller,
) => Promise<Static<Result>>;

export interface MeshRpcHandlerOptions<Params extends TSchema = TSchema> {
    /**
     * Narrow callee-side exception for a `control` procedure when `peerControlsThis` is `false`.
     * Evaluated against the session-proven caller ID and validated `params` before the handler
     * runs; returning `false` refuses with `forbidden`.
     */
    readonly allowWithoutControl?: (caller: MeshRpcCaller, params: Static<Params>) => boolean;
}

export const meshRpcErrorCodeSchema = Type.Union([
    /** No ready session to that node, or it closed before the answer. */
    Type.Literal("peer_offline"),
    /** The node is connected but did not advertise mesh frames. */
    Type.Literal("unsupported"),
    /** The node has no handler for the method. */
    Type.Literal("unknown_method"),
    /** The parameters do not fit the method's schema, here or on the node. */
    Type.Literal("invalid_params"),
    /** The node's handler threw or returned something outside its schema. */
    Type.Literal("handler_error"),
    /** The node answered with a result this build cannot read. */
    Type.Literal("invalid_result"),
    Type.Literal("timeout"),
    /** The caller's own context ended first. */
    Type.Literal("cancelled"),
    /** The request or its result does not fit one 128 KiB frame. */
    Type.Literal("frame_too_large"),
    /** Too many requests are outstanding with that node, or its session is saturated. */
    Type.Literal("busy"),
    /** The callee does not let this node control it (`peerControlsThis: false`). */
    Type.Literal("forbidden"),
]);
export type MeshRpcErrorCode = Static<typeof meshRpcErrorCodeSchema>;
export interface MeshRpcError {
    readonly code: MeshRpcErrorCode;
    readonly message: string;
}
export type MeshRpcResult<Result> =
    | { readonly ok: true; readonly result: Result }
    | { readonly ok: false; readonly error: MeshRpcError };
export interface MeshRpcRequestOptions {
    /** How long to wait for the answer. Default ten seconds, at most ten minutes. */
    readonly timeoutMs?: number;
}

/** The codes a node may put in an error response; any other arrives as `handler_error`. */
const remoteErrorCodeSchema = Type.Union([
    Type.Literal("unknown_method"),
    Type.Literal("invalid_params"),
    Type.Literal("handler_error"),
    Type.Literal("frame_too_large"),
    Type.Literal("busy"),
    Type.Literal("forbidden"),
]);

type RequestFrame = Extract<PeerMeshFrame, { type: "request" }>;
type ResponseFrame = Extract<PeerMeshFrame, { type: "response" }>;
type Answer =
    | { ok: true; result: unknown }
    | { ok: false; error: { code: Static<typeof remoteErrorCodeSchema>; message: string } };
interface Pending {
    readonly nodeId: string;
    readonly respond: (frame: ResponseFrame) => void;
    readonly fail: (code: MeshRpcErrorCode, message: string) => void;
}
interface Registration {
    readonly method: MeshRpcMethod;
    readonly handler: MeshRpcHandler<TSchema, TSchema>;
    readonly allowWithoutControl?: (caller: MeshRpcCaller, params: unknown) => boolean;
}

function failure(code: MeshRpcErrorCode, message: string): { ok: false; error: MeshRpcError } {
    return { ok: false, error: { code, message } };
}

/**
 * Request and response over the mesh frames of the peer sessions. Requests are correlated by
 * ID, bounded per node, and never queued or replayed; every failure is a typed result.
 */
export class MeshRpc {
    readonly #send: (nodeId: string, frame: PeerMeshFrame) => PeerMeshWrite;
    readonly #canControl: (nodeId: string) => boolean;
    readonly #handlers = new Map<string, Registration>();
    readonly #pending = new Map<string, Pending>();
    readonly #inbound = new Map<string, Set<AbortController>>();
    #closed = false;

    constructor(
        send: (nodeId: string, frame: PeerMeshFrame) => PeerMeshWrite,
        canControl: (nodeId: string) => boolean = () => false,
    ) {
        this.#send = send;
        this.#canControl = canControl;
    }

    register<Params extends TSchema, Result extends TSchema>(
        method: MeshRpcMethod<Params, Result>,
        handler: MeshRpcHandler<Params, Result>,
        options?: MeshRpcHandlerOptions<Params>,
    ): void {
        if (!Value.Check(peerMeshMethodSchema, method.name))
            throw new Error(`The mesh method name "${method.name}" is invalid.`);
        if (this.#handlers.has(method.name))
            throw new Error(`The mesh method ${method.name} already has a handler.`);
        this.#handlers.set(method.name, {
            method,
            handler: handler as unknown as MeshRpcHandler<TSchema, TSchema>,
            ...(options?.allowWithoutControl === undefined
                ? {}
                : {
                      allowWithoutControl: options.allowWithoutControl as unknown as (
                          caller: MeshRpcCaller,
                          params: unknown,
                      ) => boolean,
                  }),
        });
    }

    async request<Params extends TSchema, Result extends TSchema>(
        ctx: Context,
        nodeId: string,
        method: MeshRpcMethod<Params, Result>,
        params: Static<Params>,
        options: MeshRpcRequestOptions = {},
    ): Promise<MeshRpcResult<Static<Result>>> {
        const requested = options.timeoutMs ?? MESH_RPC_DEFAULT_TIMEOUT;
        const timeoutMs = Number.isFinite(requested)
            ? Math.min(Math.max(Math.trunc(requested), 1), PEER_MESH_MAX_TIMEOUT)
            : MESH_RPC_DEFAULT_TIMEOUT;
        if (this.#closed) return failure("peer_offline", "The mesh is shutting down.");
        if (ctx.lifetime?.aborted)
            return failure("cancelled", "The request was cancelled before it was sent.");
        // A frame is JSON, which has no form for `undefined`: the field would simply be missing.
        if (params === undefined || !Value.Check(method.params, params))
            return failure(
                "invalid_params",
                `The parameters for ${method.name} do not fit its schema.`,
            );
        let outstanding = 0;
        for (const pending of this.#pending.values()) if (pending.nodeId === nodeId) outstanding++;
        if (outstanding >= MAX_PENDING_PER_NODE)
            return failure("busy", `Too many requests are waiting on node ${nodeId}.`);
        const requestId = createId();
        return await new Promise((resolve) => {
            let timer: NodeJS.Timeout | undefined;
            // Whichever comes first settles the request once: an answer, the deadline, a closed
            // session, or the caller's own cancellation.
            const finish = (result: MeshRpcResult<Static<Result>>): void => {
                if (!this.#pending.delete(requestId)) return;
                clearTimeout(timer);
                ctx.lifetime?.removeEventListener("abort", cancel);
                resolve(result);
            };
            const fail = (code: MeshRpcErrorCode, message: string): void =>
                finish(failure(code, message));
            const cancel = (): void =>
                fail("cancelled", "The request was cancelled before the node answered.");
            this.#pending.set(requestId, {
                nodeId,
                fail,
                respond: (frame) => finish(readResponse(method, frame)),
            });
            timer = setTimeout(
                () =>
                    fail(
                        "timeout",
                        `Node ${nodeId} did not answer ${method.name} within ${String(timeoutMs)} ms.`,
                    ),
                timeoutMs,
            );
            timer.unref();
            ctx.lifetime?.addEventListener("abort", cancel, { once: true });
            const written = this.#send(nodeId, {
                type: "request",
                requestId,
                method: method.name,
                params,
                timeoutMs,
            });
            if (written === "offline") fail("peer_offline", `Node ${nodeId} is not connected.`);
            else if (written === "unsupported")
                fail(
                    "unsupported",
                    `Node ${nodeId} is connected but does not speak the mesh protocol.`,
                );
            else if (written === "too_large")
                fail("frame_too_large", `The request for ${method.name} exceeds one frame.`);
            else if (written === "saturated")
                fail("busy", `The session to node ${nodeId} is saturated.`);
            else if (written === "invalid")
                fail("invalid_params", `The parameters for ${method.name} are not JSON.`);
        });
    }

    /** One request or response frame from `nodeId`'s session. */
    receive(root: Context, nodeId: string, frame: RequestFrame | ResponseFrame): void {
        if (this.#closed) return;
        if (frame.type === "request") {
            this.#serve(root, nodeId, frame);
            return;
        }
        const pending = this.#pending.get(frame.requestId);
        // Only the node that was asked may answer. A late or stray response is ignored.
        if (pending !== undefined && pending.nodeId === nodeId) pending.respond(frame);
    }

    /** The session to `nodeId` closed: nothing sent on it will be answered. */
    disconnect(nodeId: string): void {
        for (const pending of this.#pending.values())
            if (pending.nodeId === nodeId)
                pending.fail(
                    "peer_offline",
                    `The session to node ${nodeId} closed before it answered.`,
                );
        for (const abort of this.#inbound.get(nodeId) ?? []) abort.abort();
    }

    close(): void {
        this.#closed = true;
        for (const pending of this.#pending.values())
            pending.fail("peer_offline", "The mesh is shutting down.");
        for (const running of this.#inbound.values()) for (const abort of running) abort.abort();
    }

    #serve(root: Context, nodeId: string, frame: RequestFrame): void {
        const answer = (response: Answer): PeerMeshWrite =>
            this.#send(nodeId, { type: "response", requestId: frame.requestId, ...response });
        const refuse = (code: Static<typeof remoteErrorCodeSchema>, message: string): void => {
            answer({ ok: false, error: { code, message } });
        };
        const registration = this.#handlers.get(frame.method);
        if (registration === undefined) {
            refuse("unknown_method", `This node has no handler for ${frame.method}.`);
            return;
        }
        // Fail closed: undeclared procedures require control, checked against the session-proven caller.
        const access = registration.method.access ?? "control";
        const controls = access === "link" || this.#canControl(nodeId);
        if (!controls && registration.allowWithoutControl === undefined) {
            refuse("forbidden", "This node does not let that peer control it.");
            return;
        }
        const running = this.#inbound.get(nodeId) ?? new Set<AbortController>();
        if (running.size >= MAX_INBOUND_PER_NODE) {
            refuse("busy", "This node is already answering as many requests as it accepts.");
            return;
        }
        const params: unknown = Value.Clean(registration.method.params, Value.Clone(frame.params));
        if (!Value.Check(registration.method.params, params)) {
            if (!controls) {
                refuse("forbidden", "This node does not let that peer control it.");
                return;
            }
            refuse("invalid_params", `The parameters for ${frame.method} do not fit its schema.`);
            return;
        }
        if (!controls) {
            let allowed = false;
            try {
                allowed = registration.allowWithoutControl?.({ nodeId }, params) === true;
            } catch {
                allowed = false;
            }
            if (!allowed) {
                refuse("forbidden", "This node does not let that peer control it.");
                return;
            }
        }
        const abort = new AbortController();
        running.add(abort);
        this.#inbound.set(nodeId, running);
        // Past the caller's deadline nobody is waiting, so the handler is told to stop.
        const deadline = setTimeout(() => abort.abort(), frame.timeoutMs);
        deadline.unref();
        const ctx = withLifetime(
            withAgentDatabase(detach(root).named("mesh-rpc-request"), root.db),
            root.lifetime === undefined
                ? abort.signal
                : AbortSignal.any([abort.signal, root.lifetime]),
        );
        void (async () => {
            try {
                const result: unknown = await registration.handler(ctx, params, { nodeId });
                if (abort.signal.aborted) return;
                if (result === undefined || !Value.Check(registration.method.result, result))
                    throw new Error("The handler returned a result outside its schema.");
                const written = answer({ ok: true, result });
                if (written === "too_large")
                    refuse("frame_too_large", `The result of ${frame.method} exceeds one frame.`);
                if (written === "invalid")
                    throw new Error("The handler returned a result that is not JSON.");
            } catch (error) {
                // A handler stopped by its deadline or a closed session has nobody to answer.
                if (abort.signal.aborted) return;
                root.log.warn(
                    `mesh:rpc:handler-failed method=${frame.method} node=${nodeId} error=${
                        error instanceof Error ? error.message : "unknown"
                    }`,
                );
                // The local message may name paths or state the peer has no business reading.
                refuse("handler_error", `The handler for ${frame.method} failed on that node.`);
            } finally {
                clearTimeout(deadline);
                running.delete(abort);
                if (running.size === 0 && this.#inbound.get(nodeId) === running)
                    this.#inbound.delete(nodeId);
            }
        })();
    }
}

function readResponse<Result extends TSchema>(
    method: MeshRpcMethod<TSchema, Result>,
    frame: ResponseFrame,
): MeshRpcResult<Static<Result>> {
    if (!frame.ok) {
        const code = Value.Check(remoteErrorCodeSchema, frame.error.code)
            ? frame.error.code
            : "handler_error";
        return failure(code, frame.error.message);
    }
    const result: unknown = Value.Clean(method.result, Value.Clone(frame.result));
    return Value.Check(method.result, result)
        ? { ok: true, result }
        : failure(
              "invalid_result",
              `Node answered ${method.name} with a result this build cannot read.`,
          );
}
