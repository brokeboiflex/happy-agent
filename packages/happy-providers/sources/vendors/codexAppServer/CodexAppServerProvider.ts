import { existsSync } from "node:fs";

import type { Context } from "@steve.kite/stdlib";

import { BaseProvider } from "@/core/BaseProvider.js";
import type {
    ExternalSessionListOptions,
    ExternalSessionListResult,
    ExternalSessionSummary,
    ExternalSessionTranscript,
    ExternalSessionsPort,
} from "@/core/HarnessPorts.js";
import type { ProviderModality } from "@/core/ProviderModality.js";
import type { SessionOptions } from "@/core/SessionOptions.js";
import {
    CodexAppServerSession,
    type CodexAppServerProviderOptions,
} from "@/vendors/codexAppServer/CodexAppServerSession.js";
import {
    CodexAppServerClient,
    CodexRpcError,
} from "@/vendors/codexAppServer/impl/CodexAppServerClient.js";
import type {
    CodexThreadItem,
    CodexThreadMetadata,
    CodexTurn,
} from "@/vendors/codexAppServer/impl/codexProtocolSchemas.js";
import { codexTurnsToSessionMessages } from "@/vendors/codexAppServer/impl/codexTranscript.js";

const MAX_PAGINATION_PAGES = 500;

/**
 * First-class Happy provider speaking directly to `codex app-server` v2 over JSON-RPC.
 *
 * Supplies provider-level external session discovery and transcript hydration via
 * `ExternalSessionsPort`, and creates native `CodexAppServerSession` instances with segregated
 * capability ports (`steering`, `rewind`, `fork`, `compaction`, `commands`, `checkpoints`).
 */
export class CodexAppServerProvider extends BaseProvider {
    static override readonly name: string = "codex-cli";
    static override readonly inputTypes: readonly ProviderModality[] = ["text", "image"];
    static override readonly outputTypes: readonly ProviderModality[] = ["text"];

    readonly options: CodexAppServerProviderOptions;
    readonly #externalSessions: ExternalSessionsPort;

    constructor(options: CodexAppServerProviderOptions) {
        super();
        this.options = options;
        this.#externalSessions = {
            list: (ctx, listOptions) => this.#listExternalSessions(ctx, listOptions),
            read: (ctx, externalSessionId, readOptions) =>
                this.#readExternalSession(ctx, externalSessionId, readOptions),
        };
    }

    override get externalSessions(): ExternalSessionsPort {
        return this.#externalSessions;
    }

    override async session(id: string, options: SessionOptions): Promise<CodexAppServerSession> {
        return new CodexAppServerSession(id, {
            ...this.options,
            instructions: options.instructions,
            tools: options.tools ?? [],
            ...(options.inferenceMaxRetries === undefined
                ? {}
                : { inferenceMaxRetries: options.inferenceMaxRetries }),
        });
    }

    async #listExternalSessions(
        ctx: Context,
        options?: ExternalSessionListOptions,
    ): Promise<ExternalSessionListResult> {
        return await this.#withEphemeralClient(ctx, options?.cwd, async (client) => {
            const response = await client.threadList({
                ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
                ...(options?.cursor === undefined ? {} : { cursor: options.cursor }),
                ...(options?.limit === undefined ? {} : { limit: options.limit }),
            });
            return {
                sessions: response.data.map(toExternalSessionSummary),
                nextCursor: response.nextCursor ?? null,
            };
        });
    }

    async #readExternalSession(
        ctx: Context,
        externalSessionId: string,
        options?: { readonly cwd?: string },
    ): Promise<ExternalSessionTranscript | undefined> {
        const signal = ctx.lifetime;
        return await this.#withEphemeralClient(ctx, options?.cwd, async (client) => {
            let thread: CodexThreadMetadata;
            let loadedIntoServer = false;
            try {
                const read = await client.threadRead({
                    threadId: externalSessionId,
                    includeTurns: false,
                });
                thread = read.thread;
            } catch (error) {
                if (signal?.aborted) throw error;
                if (isThreadNotFoundError(error)) return undefined;
                if (!isThreadNotLoadedError(error)) throw error;
                try {
                    const resumed = await client.threadResume({
                        threadId: externalSessionId,
                        ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
                        excludeTurns: true,
                    });
                    thread = resumed.thread;
                    loadedIntoServer = true;
                } catch (resumeError) {
                    if (signal?.aborted) throw resumeError;
                    if (isThreadNotFoundError(resumeError)) return undefined;
                    throw resumeError;
                }
            }

            const turns = await this.#loadThreadTurns(
                client,
                externalSessionId,
                options?.cwd,
                loadedIntoServer,
                signal,
            );
            const hydratedTurns = await this.#hydrateTurnItems(
                client,
                externalSessionId,
                turns,
                signal,
            );
            const messages = codexTurnsToSessionMessages(hydratedTurns);
            const summary: ExternalSessionSummary = {
                ...toExternalSessionSummary(thread),
                messageCount: messages.length,
            };
            return { summary, messages };
        });
    }

    async #withEphemeralClient<T>(
        ctx: Context,
        requestedCwd: string | undefined,
        run: (client: CodexAppServerClient) => Promise<T>,
    ): Promise<T> {
        const signal = ctx.lifetime;
        if (signal?.aborted) {
            throw new Error("Codex external session request cancelled.");
        }
        const client = new CodexAppServerClient({
            launch: this.options.launch,
            cwd: this.#spawnCwd(ctx, requestedCwd),
            ...(this.options.requestTimeoutMs === undefined
                ? {}
                : { requestTimeoutMs: this.options.requestTimeoutMs }),
        });
        let onAbort: (() => void) | undefined;
        try {
            const abortRace =
                signal === undefined
                    ? undefined
                    : new Promise<never>((_, reject) => {
                          onAbort = () => {
                              client.terminate(client.processGroups());
                              reject(new Error("Codex external session request cancelled."));
                          };
                          if (signal.aborted) {
                              onAbort();
                              return;
                          }
                          signal.addEventListener("abort", onAbort, { once: true });
                      });
            const work = (async () => {
                await client.initialize(signal);
                if (signal?.aborted) {
                    throw new Error("Codex external session request cancelled.");
                }
                return await run(client);
            })();
            if (abortRace === undefined) return await work;
            work.catch(() => undefined);
            return await Promise.race([work, abortRace]);
        } finally {
            if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
            client.terminate(client.processGroups());
        }
    }

    async #loadThreadTurns(
        client: CodexAppServerClient,
        threadId: string,
        cwd: string | undefined,
        alreadyLoaded: boolean,
        signal: AbortSignal | undefined,
    ): Promise<CodexTurn[]> {
        try {
            return await paginateTurns(client, threadId, signal);
        } catch (error) {
            if (signal?.aborted) throw error;
            if (isThreadNotLoadedError(error) && !alreadyLoaded) {
                await client.threadResume({
                    threadId,
                    ...(cwd === undefined ? {} : { cwd }),
                    excludeTurns: true,
                });
                try {
                    return await paginateTurns(client, threadId, signal);
                } catch (retryError) {
                    if (signal?.aborted) throw retryError;
                    if (!isUnsupportedMethodError(retryError)) throw retryError;
                }
            } else if (!isUnsupportedMethodError(error)) {
                throw error;
            }
        }

        // Fallback for legacy threads or servers where paginated `thread/turns/list` is unsupported.
        if (signal?.aborted) throw new Error("Codex external session request cancelled.");
        try {
            const read = await client.threadRead({ threadId, includeTurns: true });
            return read.thread.turns ?? [];
        } catch (error) {
            if (signal?.aborted) throw error;
            if (!isUnsupportedMethodError(error)) throw error;
        }
        if (signal?.aborted) throw new Error("Codex external session request cancelled.");
        const resumed = await client.threadResume({
            threadId,
            ...(cwd === undefined ? {} : { cwd }),
            excludeTurns: false,
        });
        return resumed.thread.turns ?? [];
    }

    async #hydrateTurnItems(
        client: CodexAppServerClient,
        threadId: string,
        turns: readonly CodexTurn[],
        signal: AbortSignal | undefined,
    ): Promise<Array<{ readonly items: readonly CodexThreadItem[] }>> {
        let itemsListSupported = true;
        const result: Array<{ readonly items: readonly CodexThreadItem[] }> = [];
        for (const turn of turns) {
            if (signal?.aborted) throw new Error("Codex external session request cancelled.");
            const existing = turn.items ?? [];
            const needsItems =
                turn.itemsView === "notLoaded" ||
                turn.itemsView === "summary" ||
                (existing.length === 0 && turn.itemsView === undefined);
            if (!needsItems || !itemsListSupported) {
                result.push({ items: existing });
                continue;
            }
            try {
                const items = await paginateTurnItems(client, threadId, turn.id, signal);
                result.push({ items: items.length > 0 ? items : existing });
            } catch (error) {
                if (signal?.aborted) throw error;
                if (isUnsupportedMethodError(error)) {
                    itemsListSupported = false;
                    result.push({ items: existing });
                } else {
                    throw error;
                }
            }
        }
        return result;
    }

    #spawnCwd(ctx: Context, requestedCwd?: string): string {
        if (requestedCwd !== undefined && existsSync(requestedCwd)) return requestedCwd;
        const fallback = this.#fallbackCwd(ctx);
        if (existsSync(fallback)) return fallback;
        return process.cwd();
    }

    #fallbackCwd(ctx: Context): string {
        try {
            return this.options.environment(ctx).cwd;
        } catch {
            return process.cwd();
        }
    }
}

async function paginateTurns(
    client: CodexAppServerClient,
    threadId: string,
    signal: AbortSignal | undefined,
): Promise<CodexTurn[]> {
    const turns: CodexTurn[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
        if (signal?.aborted) throw new Error("Codex external session request cancelled.");
        const response = await client.threadTurnsList({
            threadId,
            itemsView: "full",
            sortDirection: "asc",
            ...(cursor === undefined ? {} : { cursor }),
        });
        turns.push(...response.data);
        const next = response.nextCursor;
        if (next == null || next.length === 0 || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
    }
    return turns;
}

async function paginateTurnItems(
    client: CodexAppServerClient,
    threadId: string,
    turnId: string,
    signal: AbortSignal | undefined,
): Promise<CodexThreadItem[]> {
    const items: CodexThreadItem[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
        if (signal?.aborted) throw new Error("Codex external session request cancelled.");
        const response = await client.threadItemsList({
            threadId,
            turnId,
            sortDirection: "asc",
            ...(cursor === undefined ? {} : { cursor }),
        });
        for (const entry of response.data) {
            items.push(entry.item);
        }
        const next = response.nextCursor;
        if (next == null || next.length === 0 || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
    }
    return items;
}

function toExternalSessionSummary(thread: CodexThreadMetadata): ExternalSessionSummary {
    return {
        id: thread.id,
        cwd: nonEmpty(thread.cwd) ?? null,
        title: nonEmpty(thread.name) ?? nonEmpty(thread.preview) ?? null,
        updatedAt: codexSecondsToMs(thread.updatedAt),
        createdAt: codexSecondsToMs(thread.createdAt),
    };
}

function codexSecondsToMs(value: number | null | undefined): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value * 1_000 : null;
}

function nonEmpty(value: string | null | undefined): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function isThreadNotFoundError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /not found|no rollout|invalid (?:thread|session) id/iu.test(message);
}

function isThreadNotLoadedError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /thread not loaded/iu.test(message);
}

function isUnsupportedMethodError(error: unknown): boolean {
    if (error instanceof CodexRpcError && error.code === -32601) return true;
    const message = error instanceof Error ? error.message : String(error);
    return /not supported|method not found/iu.test(message);
}
