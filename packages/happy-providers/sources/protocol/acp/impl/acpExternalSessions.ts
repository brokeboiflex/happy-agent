import { statSync } from "node:fs";

import type * as acp from "@agentclientprotocol/sdk";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";

import type {
    ExternalSessionListOptions,
    ExternalSessionListResult,
    ExternalSessionSummary,
    ExternalSessionTranscript,
    ExternalSessionsPort,
} from "@/core/HarnessPorts.js";
import { SessionAssistantMessageAccumulator } from "@/core/SessionAssistantMessageAccumulator.js";
import type { SessionInputBlock, SessionMessage } from "@/core/SessionContext.js";
import type { AcpConnection } from "@/protocol/acp/AcpConnection.js";
import type { AcpProviderOptions } from "@/protocol/acp/AcpProvider.js";
import { acpConnectionSpawn } from "@/protocol/acp/impl/acpConnectionSpawn.js";
import { AcpResponseEvents } from "@/protocol/acp/impl/acpResponseEvents.js";

const EXTERNAL_SESSIONS_TIMEOUT_MS = 30_000;
const TERMINATE_GRACE_MS = 5_000;
const MAX_LIST_LOOKUP_PAGES = 10;

const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_RESOURCE_NOT_FOUND = -32002;

const jsonRpcErrorSchema = Type.Object({
    code: Type.Number(),
});

const createdAtMetaSchema = Type.Object({
    createdAt: Type.Union([Type.String(), Type.Number()]),
});

/** Internal control error indicating timeout, cancellation, or unexpected driver exit. */
class ThrowawayConnectionControlError extends Error {}

/**
 * Collects ACP `session/load` replay notifications into canonical Happy `SessionMessage[]`
 * together with any `session_info_update` metadata emitted during replay.
 */
export class AcpReplayTranscriptCollector {
    readonly #sessionId: string;
    readonly #messages: SessionMessage[] = [];
    readonly #closedCalls = new Set<string>();
    #userBlocks: SessionInputBlock[] = [];
    #userMessageId: string | undefined;
    #assistantEvents: AcpResponseEvents | undefined;
    #assistantAccumulator: SessionAssistantMessageAccumulator | undefined;
    #assistantMessageId: string | undefined;
    #title: string | null | undefined;
    #updatedAt: number | null | undefined;

    constructor(sessionId: string) {
        this.#sessionId = sessionId;
    }

    get title(): string | null | undefined {
        return this.#title;
    }

    get updatedAt(): number | null | undefined {
        return this.#updatedAt;
    }

    handleNotification(params: acp.SessionNotification): void {
        if (params.sessionId !== this.#sessionId) return;
        const { update } = params;
        switch (update.sessionUpdate) {
            case "user_message_chunk": {
                this.#flushAssistant();
                const messageId = update.messageId ?? undefined;
                if (
                    this.#userBlocks.length > 0 &&
                    messageId !== undefined &&
                    this.#userMessageId !== undefined &&
                    messageId !== this.#userMessageId
                ) {
                    this.#flushUser();
                }
                if (messageId !== undefined) this.#userMessageId = messageId;
                this.#appendUserContent(update.content);
                return;
            }
            case "agent_message_chunk":
            case "agent_thought_chunk": {
                this.#flushUser();
                const messageId = update.messageId ?? undefined;
                if (
                    this.#assistantEvents !== undefined &&
                    messageId !== undefined &&
                    this.#assistantMessageId !== undefined &&
                    messageId !== this.#assistantMessageId
                ) {
                    this.#flushAssistant();
                }
                if (messageId !== undefined) this.#assistantMessageId = messageId;
                this.#pushAssistantUpdate(update);
                return;
            }
            case "tool_call":
            case "tool_call_update": {
                this.#flushUser();
                this.#pushAssistantUpdate(update);
                return;
            }
            case "session_info_update": {
                if (update.title !== undefined) {
                    this.#title = update.title;
                }
                if (update.updatedAt !== undefined) {
                    this.#updatedAt =
                        update.updatedAt === null ? null : parseTimestampMs(update.updatedAt);
                }
                return;
            }
            default:
                return;
        }
    }

    finish(): readonly SessionMessage[] {
        this.#flushUser();
        this.#flushAssistant();
        return [...this.#messages];
    }

    #appendUserContent(content: acp.ContentBlock): void {
        if (content.type === "text") {
            const last = this.#userBlocks[this.#userBlocks.length - 1];
            if (last?.type === "text") {
                this.#userBlocks[this.#userBlocks.length - 1] = {
                    type: "text",
                    text: last.text + content.text,
                };
            } else {
                this.#userBlocks.push({ type: "text", text: content.text });
            }
            return;
        }
        if (content.type === "image") {
            this.#userBlocks.push({
                type: "image",
                data: content.data,
                mimeType: content.mimeType,
            });
            return;
        }
        if (content.type === "resource" && "text" in content.resource) {
            this.#appendUserContent({ type: "text", text: content.resource.text });
            return;
        }
        if (content.type === "resource_link") {
            const label =
                content.name.length > 0 ? `[${content.name}](${content.uri})` : content.uri;
            this.#appendUserContent({ type: "text", text: label });
        }
    }

    #pushAssistantUpdate(update: acp.SessionUpdate): void {
        if (this.#assistantEvents === undefined || this.#assistantAccumulator === undefined) {
            this.#assistantEvents = new AcpResponseEvents(this.#closedCalls);
            this.#assistantAccumulator = new SessionAssistantMessageAccumulator();
            this.#assistantAccumulator.add({ type: "block_start" });
        }
        for (const event of this.#assistantEvents.update(update)) {
            this.#assistantAccumulator.add(event);
        }
    }

    #flushUser(): void {
        if (this.#userBlocks.length === 0) {
            this.#userMessageId = undefined;
            return;
        }
        this.#messages.push({
            role: "user",
            content: this.#userBlocks,
        });
        this.#userBlocks = [];
        this.#userMessageId = undefined;
    }

    #flushAssistant(): void {
        const events = this.#assistantEvents;
        const accumulator = this.#assistantAccumulator;
        this.#assistantEvents = undefined;
        this.#assistantAccumulator = undefined;
        this.#assistantMessageId = undefined;
        if (events === undefined || accumulator === undefined) return;
        for (const event of events.close()) accumulator.add(event);
        for (const event of events.settleAll()) accumulator.add(event);
        accumulator.add({ type: "block_stop" });
        const message = accumulator.message();
        if (message !== undefined) {
            this.#messages.push(message);
        }
    }
}

/**
 * Provider-level `ExternalSessionsPort` backed by dynamic ACP capability probing.
 *
 * Each operation opens a throwaway ACP connection, inspects the negotiated `agentCapabilities`,
 * performs `session/list` or `session/load` when supported (returning an empty list or `undefined`
 * cleanly when unsupported), and always terminates the connection before returning.
 */
export function createAcpExternalSessionsPort(options: AcpProviderOptions): ExternalSessionsPort {
    return {
        async list(
            ctx: Context,
            listOptions?: ExternalSessionListOptions,
        ): Promise<ExternalSessionListResult> {
            const signal = ctx.lifetime;
            if (signal?.aborted) return { sessions: [] };
            const envCwd = tryEnvironmentCwd(options, ctx);
            const spawnCwd = resolveSpawnCwd(listOptions?.cwd, envCwd);
            const client: acp.Client = {
                requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
                sessionUpdate: async () => undefined,
            };
            return await withThrowawayConnection(
                options,
                spawnCwd,
                client,
                signal,
                async (connection, race) => {
                    if (
                        connection.init.agentCapabilities?.sessionCapabilities?.list == null ||
                        connection.conn.listSessions === undefined
                    ) {
                        return { sessions: [] };
                    }
                    const params: acp.ListSessionsRequest = {
                        ...(listOptions?.cwd === undefined ? {} : { cwd: listOptions.cwd }),
                        ...(listOptions?.cursor === undefined
                            ? {}
                            : { cursor: listOptions.cursor }),
                    };
                    let response: acp.ListSessionsResponse;
                    try {
                        response = await race(connection.conn.listSessions(params));
                    } catch (error) {
                        if (isJsonRpcCode(error, JSON_RPC_METHOD_NOT_FOUND)) {
                            return { sessions: [] };
                        }
                        throw error;
                    }
                    const mapped = response.sessions.map(toExternalSessionSummary);
                    const truncatedLocally =
                        listOptions?.limit !== undefined &&
                        mapped.length > Math.max(0, listOptions.limit);
                    const sessions = truncatedLocally
                        ? mapped.slice(0, Math.max(0, listOptions.limit))
                        : mapped;
                    return {
                        sessions,
                        ...(!truncatedLocally &&
                        response.nextCursor != null &&
                        response.nextCursor.length > 0
                            ? { nextCursor: response.nextCursor }
                            : {}),
                    };
                },
            );
        },

        async read(
            ctx: Context,
            externalSessionId: string,
            readOptions?: { readonly cwd?: string },
        ): Promise<ExternalSessionTranscript | undefined> {
            const signal = ctx.lifetime;
            if (signal?.aborted) return undefined;
            const envCwd = tryEnvironmentCwd(options, ctx);
            const spawnCwd = resolveSpawnCwd(readOptions?.cwd, envCwd);
            const collector = new AcpReplayTranscriptCollector(externalSessionId);
            const client: acp.Client = {
                requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
                sessionUpdate: async (params) => {
                    collector.handleNotification(params);
                },
            };
            return await withThrowawayConnection(
                options,
                spawnCwd,
                client,
                signal,
                async (connection, race) => {
                    if (connection.init.agentCapabilities?.loadSession !== true) {
                        return undefined;
                    }
                    const matched = await findSessionInfo(
                        connection,
                        externalSessionId,
                        readOptions?.cwd,
                        signal,
                        race,
                    );
                    const matchedCwd =
                        matched?.cwd !== undefined && matched.cwd.length > 0
                            ? matched.cwd
                            : undefined;
                    const requestedCwd =
                        readOptions?.cwd !== undefined && readOptions.cwd.length > 0
                            ? readOptions.cwd
                            : undefined;
                    const loadCwd = requestedCwd ?? matchedCwd ?? envCwd ?? spawnCwd;
                    try {
                        await race(
                            connection.conn.loadSession({
                                sessionId: externalSessionId,
                                cwd: loadCwd,
                                mcpServers: [],
                            }),
                        );
                    } catch (error) {
                        if (
                            isJsonRpcCode(error, JSON_RPC_RESOURCE_NOT_FOUND) ||
                            isJsonRpcCode(error, JSON_RPC_METHOD_NOT_FOUND)
                        ) {
                            return undefined;
                        }
                        throw error;
                    }
                    const messages = collector.finish();
                    const base =
                        matched === undefined ? undefined : toExternalSessionSummary(matched);
                    const summary: ExternalSessionSummary = {
                        id: externalSessionId,
                        cwd: base?.cwd ?? (loadCwd.length > 0 ? loadCwd : null),
                        title:
                            collector.title !== undefined ? collector.title : (base?.title ?? null),
                        updatedAt:
                            collector.updatedAt !== undefined
                                ? collector.updatedAt
                                : (base?.updatedAt ?? null),
                        createdAt: base?.createdAt ?? null,
                        messageCount: messages.length,
                    };
                    return { summary, messages };
                },
            );
        },
    };
}

function tryEnvironmentCwd(options: AcpProviderOptions, ctx: Context): string | undefined {
    try {
        const cwd = options.environment(ctx).cwd;
        return typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
    } catch {
        return undefined;
    }
}

function isExistingDirectory(path: string | undefined): path is string {
    if (path === undefined || path.length === 0) return false;
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

function resolveSpawnCwd(requestedCwd: string | undefined, envCwd: string | undefined): string {
    if (isExistingDirectory(requestedCwd)) {
        return requestedCwd;
    }
    if (isExistingDirectory(envCwd)) {
        return envCwd;
    }
    return process.cwd();
}

async function findSessionInfo(
    connection: AcpConnection,
    sessionId: string,
    cwd: string | undefined,
    signal: AbortSignal | undefined,
    race: <T>(promise: Promise<T>) => Promise<T>,
): Promise<acp.SessionInfo | undefined> {
    if (
        connection.init.agentCapabilities?.sessionCapabilities?.list == null ||
        connection.conn.listSessions === undefined
    ) {
        return undefined;
    }
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_LOOKUP_PAGES; page++) {
        let response: acp.ListSessionsResponse;
        try {
            response = await race(
                connection.conn.listSessions({
                    ...(cwd === undefined ? {} : { cwd }),
                    ...(cursor === undefined ? {} : { cursor }),
                }),
            );
        } catch (error) {
            if (signal?.aborted || error instanceof ThrowawayConnectionControlError) {
                throw error;
            }
            return undefined;
        }
        const found = response.sessions.find((candidate) => candidate.sessionId === sessionId);
        if (found !== undefined) return found;
        if (response.nextCursor == null || response.nextCursor.length === 0) break;
        cursor = response.nextCursor;
    }
    return undefined;
}

async function withThrowawayConnection<T>(
    options: AcpProviderOptions,
    cwd: string,
    client: acp.Client,
    signal: AbortSignal | undefined,
    body: (connection: AcpConnection, race: <R>(promise: Promise<R>) => Promise<R>) => Promise<T>,
): Promise<T> {
    const connection =
        options.connect !== undefined
            ? await options.connect(cwd, client, signal)
            : await acpConnectionSpawn(options.launch!, cwd, client, signal);
    let timeout: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    let closing = false;
    const stopped = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
            connection.terminate();
            reject(
                new ThrowawayConnectionControlError(
                    "The ACP agent did not answer external session request in time.",
                ),
            );
        }, EXTERNAL_SESSIONS_TIMEOUT_MS);
        timeout.unref();
        void connection.exited.then((error) => {
            if (closing) return;
            reject(new ThrowawayConnectionControlError(error.message));
        });
        if (signal === undefined) return;
        onAbort = () => {
            connection.terminate();
            reject(new ThrowawayConnectionControlError("External session request cancelled."));
        };
        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
    });
    stopped.catch(() => undefined);
    const race = <R>(promise: Promise<R>): Promise<R> => Promise.race([promise, stopped]);
    try {
        if (signal?.aborted) {
            throw new ThrowawayConnectionControlError("External session request cancelled.");
        }
        return await body(connection, race);
    } finally {
        closing = true;
        if (timeout !== undefined) clearTimeout(timeout);
        if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
        connection.terminate();
        await settleWithin(connection.exited, TERMINATE_GRACE_MS);
    }
}

function toExternalSessionSummary(info: acp.SessionInfo): ExternalSessionSummary {
    const createdAt =
        info._meta != null && Value.Check(createdAtMetaSchema, info._meta)
            ? parseTimestampMs(info._meta.createdAt)
            : null;
    return {
        id: info.sessionId,
        cwd: info.cwd.length > 0 ? info.cwd : null,
        title: info.title ?? null,
        updatedAt: parseTimestampMs(info.updatedAt),
        createdAt,
    };
}

function parseTimestampMs(value: string | number | null | undefined): number | null {
    if (value == null) return null;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (value.trim().length === 0) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function isJsonRpcCode(error: unknown, expected: number): boolean {
    return Value.Check(jsonRpcErrorSchema, error) && error.code === expected;
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            promise.catch(() => undefined),
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, timeoutMs);
                timer.unref();
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
