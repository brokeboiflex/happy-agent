import type { ListSessionsOptions } from "@anthropic-ai/claude-agent-sdk";
import type { Context } from "@steve.kite/stdlib";

import { BaseProvider } from "@/core/BaseProvider.js";
import type {
    ExternalSessionListOptions,
    ExternalSessionListResult,
    ExternalSessionsPort,
    ExternalSessionTranscript,
} from "@/core/HarnessPorts.js";
import type { ProviderModality } from "@/core/ProviderModality.js";
import type { ProviderUsage } from "@/core/ProviderUsage.js";
import type { SessionOptions } from "@/core/SessionOptions.js";
import type { ProcessTreeSnapshot } from "@/harness/index.js";
import {
    ClaudeAgentSession,
    defaultClaudeAgentSdkRuntime,
    type ClaudeAgentPermissionMode,
    type ClaudeAgentSdkRuntime,
    type ClaudeTurnEnvironment,
} from "@/vendors/claudeAgent/ClaudeAgentSession.js";
import {
    convertClaudeSessionMessages,
    toExternalSessionSummary,
} from "@/vendors/claudeAgent/impl/claudeAgentHelpers.js";

/** Configuration for constructing a first-class `ClaudeAgentProvider`. */
export interface ClaudeAgentProviderOptions {
    /** Extra environment variables passed to Claude Code (merged with `process.env` and privacy defaults). */
    readonly env?: NodeJS.ProcessEnv;
    /** Private state directory owned by this provider for persistent per-turn session ledgers. */
    readonly stateDirectory: string;
    /** Resolves per-turn working directory, permission mode, and outbound callbacks from context. */
    readonly environment: (ctx: Context) => ClaudeTurnEnvironment;
    /** Receives account rate-limit windows emitted by Claude Code during inference. */
    readonly onAccountUsage?: (usage: ProviderUsage) => void;
    /** Optional explicit path to the Claude Code binary; defaults to the bundled SDK executable. */
    readonly pathToClaudeCodeExecutable?: string;
    /** Optional Claude Agent SDK runtime overrides for deterministic testing. */
    readonly sdk?: Partial<ClaudeAgentSdkRuntime>;
    /** Optional warm-stop grace duration in milliseconds. */
    readonly stopGraceMs?: number;
    /** Optional test seam overriding OS process-tree inspection during warm stop. */
    readonly inspectProcessTree?: (rootPid: number | undefined) => ProcessTreeSnapshot;
    /** Optional test seam overriding POSIX process-group liveness checks during warm stop. */
    readonly isGroupAlive?: (group: number) => boolean;
    /** Optional test seam overriding transient 429 retry backoff delays. */
    readonly rateLimitRetryDelaysMs?: readonly number[];
}

/**
 * First-class Claude Code provider backed directly by `@anthropic-ai/claude-agent-sdk`.
 *
 * Exposes `externalSessions` (`listSessions`, `getSessionInfo`, `getSessionMessages`) and creates
 * `ClaudeAgentSession` instances with segregated native capability ports.
 */
export class ClaudeAgentProvider extends BaseProvider {
    static override readonly name = "claude-code";
    static override readonly inputTypes: readonly ProviderModality[] = ["text", "image"];
    static override readonly outputTypes: readonly ProviderModality[] = ["text"];

    readonly #options: ClaudeAgentProviderOptions;
    readonly #sdk: ClaudeAgentSdkRuntime;
    readonly #externalSessions: ExternalSessionsPort;

    constructor(options: ClaudeAgentProviderOptions) {
        super();
        this.#options = options;
        this.#sdk = {
            ...defaultClaudeAgentSdkRuntime,
            ...options.sdk,
        };
        this.#externalSessions = {
            list: (ctx, listOptions) => this.#listExternalSessions(ctx, listOptions),
            read: (ctx, externalSessionId, readOptions) =>
                this.#readExternalSession(ctx, externalSessionId, readOptions),
        };
    }

    override get externalSessions(): ExternalSessionsPort {
        return this.#externalSessions;
    }

    override async session(id: string, options: SessionOptions): Promise<ClaudeAgentSession> {
        return new ClaudeAgentSession(id, {
            instructions: options.instructions,
            tools: options.tools ?? [],
            env: this.#options.env ?? {},
            stateDirectory: this.#options.stateDirectory,
            environment: this.#options.environment,
            sdk: this.#sdk,
            ...(this.#options.onAccountUsage === undefined
                ? {}
                : { onAccountUsage: this.#options.onAccountUsage }),
            ...(this.#options.pathToClaudeCodeExecutable === undefined
                ? {}
                : { pathToClaudeCodeExecutable: this.#options.pathToClaudeCodeExecutable }),
            ...(this.#options.stopGraceMs === undefined
                ? {}
                : { stopGraceMs: this.#options.stopGraceMs }),
            ...(this.#options.inspectProcessTree === undefined
                ? {}
                : { inspectProcessTree: this.#options.inspectProcessTree }),
            ...(this.#options.isGroupAlive === undefined
                ? {}
                : { isGroupAlive: this.#options.isGroupAlive }),
            ...(this.#options.rateLimitRetryDelaysMs === undefined
                ? {}
                : { rateLimitRetryDelaysMs: this.#options.rateLimitRetryDelaysMs }),
        });
    }

    async #listExternalSessions(
        ctx: Context,
        options?: ExternalSessionListOptions,
    ): Promise<ExternalSessionListResult> {
        if (ctx.lifetime?.aborted) {
            throw new Error("Listing external Claude sessions was cancelled.");
        }
        const offset = parseOffsetCursor(options?.cursor);
        const listOptions: ListSessionsOptions = {
            ...(options?.cwd === undefined ? {} : { dir: options.cwd }),
            ...(options?.limit === undefined ? {} : { limit: options.limit }),
            ...(offset === undefined ? {} : { offset }),
        };
        const entries = await this.#sdk.listSessions(listOptions);
        const sessions = entries.map((entry) => toExternalSessionSummary(entry));
        const hasMore =
            options?.limit !== undefined && options.limit > 0 && entries.length >= options.limit;
        return {
            sessions,
            nextCursor: hasMore ? String((offset ?? 0) + entries.length) : null,
        };
    }

    async #readExternalSession(
        ctx: Context,
        externalSessionId: string,
        options?: { readonly cwd?: string },
    ): Promise<ExternalSessionTranscript | undefined> {
        if (ctx.lifetime?.aborted) {
            throw new Error("Reading external Claude session was cancelled.");
        }
        const dirOption = options?.cwd === undefined ? undefined : { dir: options.cwd };
        const info = await this.#sdk.getSessionInfo(externalSessionId, dirOption);
        if (info === undefined) return undefined;
        const rawMessages = await this.#sdk.getSessionMessages(externalSessionId, dirOption);
        const messages = convertClaudeSessionMessages(rawMessages);
        return {
            summary: toExternalSessionSummary(info, messages.length),
            messages,
        };
    }
}

function parseOffsetCursor(cursor: string | undefined): number | undefined {
    if (cursor === undefined) return undefined;
    const trimmed = cursor.trim();
    if (!/^\d+$/.test(trimmed)) {
        throw new RangeError(`Invalid external session pagination cursor "${cursor}".`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new RangeError(`Invalid external session pagination cursor "${cursor}".`);
    }
    return parsed;
}

export type { ClaudeAgentPermissionMode, ClaudeAgentSdkRuntime, ClaudeTurnEnvironment };
