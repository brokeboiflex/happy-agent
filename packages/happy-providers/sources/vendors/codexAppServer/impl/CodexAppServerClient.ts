import { createInterface, type Interface } from "node:readline";

import { Value } from "@sinclair/typebox/value";
import type { Static, TSchema } from "@sinclair/typebox";

import { prepareCliLaunch } from "@/core/cliExecutables.js";
import { spawnHidden } from "@/core/hiddenChildProcess.js";
import { processTreeGroups, terminateProcessTree } from "@/harness/ProcessTreeSupervisor.js";
import type { AcpAgentLaunch } from "@/protocol/acp/AcpProvider.js";
import {
    codexItemNotificationSchema,
    codexSkillsListResponseSchema,
    codexThreadForkResponseSchema,
    codexThreadIdParamsSchema,
    codexThreadItemsListResponseSchema,
    codexThreadListResponseSchema,
    codexThreadReadResponseSchema,
    codexThreadResumeResponseSchema,
    codexThreadRevertResponseSchema,
    codexThreadStartResponseSchema,
    codexThreadStartedNotificationSchema,
    codexThreadTurnsListResponseSchema,
    codexTurnStartResponseSchema,
    codexTurnSteerResponseSchema,
    jsonRpcMessageSchema,
    type CodexErrorInfo,
    type CodexSkillsListResponse,
    type CodexThreadForkResponse,
    type CodexThreadItemsListResponse,
    type CodexThreadListResponse,
    type CodexThreadReadResponse,
    type CodexThreadResumeResponse,
    type CodexThreadRevertResponse,
    type CodexThreadStartResponse,
    type CodexThreadTurnsListResponse,
    type CodexTurnErrorPayload,
    type CodexTurnStartResponse,
    type CodexTurnSteerResponse,
    type CodexUserInput,
    type JsonRpcId,
} from "@/vendors/codexAppServer/impl/codexProtocolSchemas.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const STDERR_RING_LIMIT = 4_000;

/**
 * The most subagent threads remembered per connection. Codex leaves a finished subagent open for
 * more work, so the oldest entries are evicted; an ask from one evicted routes to the sole running
 * session when unambiguous.
 */
export const MAX_SUBAGENT_THREADS = 1_000;

/** Notifications after which a Codex thread never runs again. */
export const THREAD_ENDS: ReadonlySet<string> = new Set([
    "thread/closed",
    "thread/deleted",
    "thread/archived",
]);

/** Structured JSON-RPC error returned by `codex app-server`. */
export class CodexRpcError extends Error {
    readonly code: number | undefined;
    readonly data: unknown;

    constructor(message: string, code?: number, data?: unknown) {
        super(message);
        this.name = "CodexRpcError";
        this.code = code;
        this.data = data;
    }
}

/** Structured turn failure preserving `codexErrorInfo` and `additionalDetails` for retry policy. */
export class CodexTurnError extends Error {
    readonly codexErrorInfo: CodexErrorInfo | null | undefined;
    readonly additionalDetails: string | null | undefined;
    readonly status: number | undefined;
    readonly data: { readonly details: string } | undefined;

    constructor(payload: CodexTurnErrorPayload | null | undefined) {
        super(payload?.message ?? "The Codex turn failed.");
        this.name = "CodexTurnError";
        this.codexErrorInfo = payload?.codexErrorInfo;
        this.additionalDetails = payload?.additionalDetails;
        if (
            typeof payload?.additionalDetails === "string" &&
            payload.additionalDetails.length > 0
        ) {
            this.data = { details: payload.additionalDetails };
        }
        this.status = extractHttpStatusFromCodexErrorInfo(payload?.codexErrorInfo);
    }
}

function extractHttpStatusFromCodexErrorInfo(
    info: CodexErrorInfo | null | undefined,
): number | undefined {
    if (info === null || info === undefined || typeof info !== "object") return undefined;
    for (const value of Object.values(info)) {
        if (typeof value === "object" && value !== null && "httpStatusCode" in value) {
            const code = (value as { httpStatusCode?: unknown }).httpStatusCode;
            if (typeof code === "number" && Number.isInteger(code)) return code;
        }
    }
    return undefined;
}

export type CodexNotificationHandler = (method: string, params: unknown) => void | Promise<void>;

export type CodexServerRequestResult =
    | { readonly ok: true; readonly result: unknown }
    | { readonly ok: false; readonly code: number; readonly message: string };

export type CodexServerRequestHandler = (
    method: string,
    params: unknown,
    id: JsonRpcId,
) => Promise<CodexServerRequestResult>;

export interface CodexAppServerClientOptions {
    readonly launch: AcpAgentLaunch;
    readonly cwd: string;
    readonly onNotification?: CodexNotificationHandler;
    readonly onServerRequest?: CodexServerRequestHandler;
    readonly requestTimeoutMs?: number;
}

interface PendingRpc {
    resolve(value: unknown): void;
    reject(error: Error): void;
}

/**
 * Low-level JSON-RPC client owning one `codex app-server` subprocess over stdio.
 *
 * Keeps framing, typed request multiplexing, ordered notification dispatch, server-request
 * handling, subagent parent tracking, stderr capture, and process-tree hooks in one file.
 */
export class CodexAppServerClient {
    readonly #child;
    readonly #stdoutLines: Interface;
    readonly #pending = new Map<number, PendingRpc>();
    readonly #parents = new Map<string, string>();
    readonly #onNotification: CodexNotificationHandler | undefined;
    readonly #onServerRequest: CodexServerRequestHandler | undefined;
    readonly #requestTimeoutMs: number;
    #nextId = 1;
    #notifications: Promise<void> = Promise.resolve();
    #stderr = "";
    #settledExit = false;
    readonly exited: Promise<Error>;

    constructor(options: CodexAppServerClientOptions) {
        this.#onNotification = options.onNotification;
        this.#onServerRequest = options.onServerRequest;
        this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

        const env = { ...process.env, ...options.launch.env };
        const prepared = prepareCliLaunch(options.launch.command, options.launch.args ?? [], env);
        this.#child = spawnHidden(prepared.command, [...prepared.args], {
            cwd: options.cwd,
            // Give Codex its own POSIX process group so terminating it reaches spawned commands.
            detached: process.platform !== "win32",
            env,
            ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
            stdio: ["pipe", "pipe", "pipe"],
        });

        this.#child.stdin.on("error", () => undefined);
        this.#child.stderr.on("data", (chunk: Buffer) => {
            this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-STDERR_RING_LIMIT);
        });

        this.#stdoutLines = createInterface({ input: this.#child.stdout });
        this.#stdoutLines.on("line", (line) => this.#receive(line));

        this.exited = new Promise<Error>((resolve) => {
            const finish = (error: Error): void => {
                if (this.#settledExit) return;
                this.#settledExit = true;
                this.#stdoutLines.close();
                for (const pending of this.#pending.values()) pending.reject(error);
                this.#pending.clear();
                resolve(error);
            };
            this.#child.once("error", finish);
            this.#child.once("exit", (code, signal) =>
                finish(new Error(`Codex exited (${signal ?? `code ${code ?? "unknown"}`}).`)),
            );
        });
    }

    /** OS PID of the spawned `codex app-server` child process. */
    get pid(): number | undefined {
        return this.#child.pid;
    }

    /** Trailing stderr output collected from the subprocess (capped at 4 KiB). */
    stderr(): string {
        return this.#stderr;
    }

    /** Live POSIX process groups rooted at this child process. */
    processGroups(): number[] {
        return processTreeGroups(this.#child.pid);
    }

    /** Terminate the child process and any captured process groups. */
    terminate(groups: readonly number[] = []): void {
        terminateProcessTree(this.#child, groups);
    }

    /**
     * Perform the `initialize` / `initialized` JSON-RPC handshake.
     * Opts into `experimentalApi: true` so `item/tool/requestUserInput` and v2 APIs work cleanly.
     */
    async initialize(signal?: AbortSignal): Promise<void> {
        if (signal?.aborted) {
            this.terminate();
            throw new Error("Codex connection cancelled.");
        }
        let onAbort: (() => void) | undefined;
        try {
            const abortRace =
                signal === undefined
                    ? []
                    : [
                          new Promise<never>((_, reject) => {
                              onAbort = () => {
                                  this.terminate();
                                  reject(new Error("Codex connection cancelled."));
                              };
                              if (signal.aborted) {
                                  onAbort();
                                  return;
                              }
                              signal.addEventListener("abort", onAbort, { once: true });
                          }),
                      ];
            await Promise.race([
                this.request("initialize", {
                    clientInfo: { name: "happy", title: "Happy", version: "1" },
                    capabilities: { experimentalApi: true },
                }),
                ...abortRace,
            ]);
            this.#send({ method: "initialized" });
        } catch (error) {
            this.terminate();
            throw error;
        } finally {
            if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
        }
    }

    /**
     * Resolve which top-level thread owns `threadId`, walking remembered subagent parentage up to
     * 16 hops and falling back to a sole active thread when unambiguous.
     */
    resolveOwnerThread(
        threadId: string,
        knownThreads: ReadonlySet<string>,
        runningThreads: readonly string[],
    ): string {
        let current = threadId;
        for (let depth = 0; depth < 16 && !knownThreads.has(current); depth++) {
            const parent = this.#parents.get(current);
            if (parent === undefined) break;
            current = parent;
        }
        if (knownThreads.has(current)) return current;
        return runningThreads.length === 1 ? runningThreads[0]! : threadId;
    }

    /** Send a raw JSON-RPC request and await its result. */
    async request(method: string, params: unknown): Promise<unknown> {
        if (this.#settledExit) {
            throw new CodexRpcError(`Codex exited before answering ${method}.`);
        }
        const id = this.#nextId++;
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                reject(new CodexRpcError(`Codex did not answer ${method}.`));
            }, this.#requestTimeoutMs);
            timer.unref();
            this.#pending.set(id, {
                resolve: (value) => {
                    clearTimeout(timer);
                    resolve(value);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            this.#send({ id, method, params });
        });
    }

    async threadStart(params: Record<string, unknown>): Promise<CodexThreadStartResponse> {
        return await this.#typedRequest("thread/start", params, codexThreadStartResponseSchema);
    }

    async threadResume(params: Record<string, unknown>): Promise<CodexThreadResumeResponse> {
        return await this.#typedRequest("thread/resume", params, codexThreadResumeResponseSchema);
    }

    async threadRevert(params: {
        readonly threadId: string;
        readonly beforeTurnId: string;
    }): Promise<CodexThreadRevertResponse> {
        return await this.#typedRequest("thread/revert", params, codexThreadRevertResponseSchema);
    }

    async threadFork(params: {
        readonly threadId: string;
        readonly lastTurnId?: string;
        readonly excludeTurns?: boolean;
        readonly cwd?: string;
        readonly approvalPolicy?: unknown;
        readonly config?: Record<string, unknown>;
    }): Promise<CodexThreadForkResponse> {
        return await this.#typedRequest("thread/fork", params, codexThreadForkResponseSchema);
    }

    async threadCompactStart(params: { readonly threadId: string }): Promise<void> {
        await this.request("thread/compact/start", params);
    }

    async threadList(params: {
        readonly cwd?: string;
        readonly cursor?: string;
        readonly limit?: number;
    }): Promise<CodexThreadListResponse> {
        return await this.#typedRequest("thread/list", params, codexThreadListResponseSchema);
    }

    async threadRead(params: {
        readonly threadId: string;
        readonly includeTurns?: boolean;
    }): Promise<CodexThreadReadResponse> {
        return await this.#typedRequest("thread/read", params, codexThreadReadResponseSchema);
    }

    async threadTurnsList(params: {
        readonly threadId: string;
        readonly cursor?: string;
        readonly limit?: number;
        readonly itemsView?: "notLoaded" | "summary" | "full";
        readonly sortDirection?: "asc" | "desc";
    }): Promise<CodexThreadTurnsListResponse> {
        return await this.#typedRequest(
            "thread/turns/list",
            params,
            codexThreadTurnsListResponseSchema,
        );
    }

    async threadItemsList(params: {
        readonly threadId: string;
        readonly turnId?: string;
        readonly cursor?: string;
        readonly limit?: number;
        readonly sortDirection?: "asc" | "desc";
    }): Promise<CodexThreadItemsListResponse> {
        return await this.#typedRequest(
            "thread/items/list",
            params,
            codexThreadItemsListResponseSchema,
        );
    }

    async turnStart(params: {
        readonly threadId: string;
        readonly input: readonly CodexUserInput[];
        readonly model?: string;
        readonly effort?: string;
        readonly serviceTier?: string;
        readonly outputSchema?: unknown;
        readonly approvalPolicy?: unknown;
        readonly approvalsReviewer?: string;
        readonly sandboxPolicy?: unknown;
        readonly cwd?: string;
    }): Promise<CodexTurnStartResponse> {
        return await this.#typedRequest("turn/start", params, codexTurnStartResponseSchema);
    }

    async turnSteer(params: {
        readonly threadId: string;
        readonly input: readonly CodexUserInput[];
        readonly expectedTurnId: string;
    }): Promise<CodexTurnSteerResponse> {
        return await this.#typedRequest("turn/steer", params, codexTurnSteerResponseSchema);
    }

    async turnInterrupt(params: {
        readonly threadId: string;
        readonly turnId: string;
    }): Promise<void> {
        await this.request("turn/interrupt", params);
    }

    async skillsList(params: {
        readonly cwds?: readonly string[];
        readonly forceReload?: boolean;
    }): Promise<CodexSkillsListResponse> {
        return await this.#typedRequest("skills/list", params, codexSkillsListResponseSchema);
    }

    async #typedRequest<T extends TSchema>(
        method: string,
        params: unknown,
        schema: T,
    ): Promise<Static<T>> {
        const result = await this.request(method, params);
        if (!Value.Check(schema, result)) {
            throw new CodexRpcError(`Codex returned an unexpected ${method} response.`);
        }
        return result;
    }

    #receive(line: string): void {
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            return;
        }
        if (!Value.Check(jsonRpcMessageSchema, parsed)) return;

        if (parsed.method === undefined) {
            if (parsed.id === undefined) return;
            const numericId = Number(parsed.id);
            const pending = this.#pending.get(numericId);
            this.#pending.delete(numericId);
            if (pending === undefined) return;
            if (parsed.error !== undefined) {
                pending.reject(
                    new CodexRpcError(
                        parsed.error.message ?? "Codex refused the request.",
                        parsed.error.code,
                        parsed.error.data,
                    ),
                );
            } else {
                pending.resolve(parsed.result);
            }
            return;
        }

        if (parsed.id !== undefined) {
            void this.#dispatchServerRequest(parsed.id, parsed.method, parsed.params);
            return;
        }

        // Track subagent parentage synchronously on arrival before queueing notifications,
        // because a subagent may raise an approval or input ask ahead of queued updates.
        this.#noteSubagent(parsed.method, parsed.params);
        if (THREAD_ENDS.has(parsed.method)) {
            this.#forgetSubagents(parsed.params);
        }

        const method = parsed.method;
        const params = parsed.params;
        this.#notifications = this.#notifications
            .then(() => this.#onNotification?.(method, params))
            .catch(() => undefined);
    }

    async #dispatchServerRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
        if (this.#onServerRequest === undefined) {
            this.#send({
                id,
                error: { code: -32601, message: `Happy does not handle ${method}.` },
            });
            return;
        }
        try {
            const outcome = await this.#onServerRequest(method, params, id);
            if (outcome.ok) {
                this.#send({ id, result: outcome.result });
            } else {
                this.#send({ id, error: { code: outcome.code, message: outcome.message } });
            }
        } catch (error) {
            this.#send({
                id,
                error: {
                    code: -32000,
                    message: error instanceof Error ? error.message : String(error),
                },
            });
        }
    }

    #noteSubagent(method: string, params: unknown): void {
        if (Value.Check(codexItemNotificationSchema, params)) {
            const { threadId, item } = params;
            if (item.type === "subAgentActivity" && typeof item.agentThreadId === "string") {
                this.#recordParent(item.agentThreadId, threadId);
            }
            return;
        }
        if (
            method === "thread/started" &&
            Value.Check(codexThreadStartedNotificationSchema, params) &&
            typeof params.thread.parentThreadId === "string"
        ) {
            this.#recordParent(params.thread.id, params.thread.parentThreadId);
        }
    }

    #recordParent(childThreadId: string, parentThreadId: string): void {
        this.#parents.delete(childThreadId);
        this.#parents.set(childThreadId, parentThreadId);
        if (this.#parents.size > MAX_SUBAGENT_THREADS) {
            const oldest = this.#parents.keys().next().value;
            if (oldest !== undefined) this.#parents.delete(oldest);
        }
    }

    #forgetSubagents(params: unknown): void {
        if (!Value.Check(codexThreadIdParamsSchema, params)) return;
        const ended = [params.threadId];
        for (let index = 0; index < ended.length; index++) {
            const parent = ended[index]!;
            this.#parents.delete(parent);
            for (const [child, of] of this.#parents) {
                if (of === parent) ended.push(child);
            }
        }
    }

    #send(message: Record<string, unknown>): void {
        if (!this.#settledExit && this.#child.stdin.writable && !this.#child.stdin.destroyed) {
            this.#child.stdin.write(`${JSON.stringify(message)}\n`);
        }
    }
}
