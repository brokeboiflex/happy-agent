import type { Context } from "@steve.kite/stdlib";
import { describe, expect, it } from "vitest";

import { BaseProvider } from "@/core/BaseProvider.js";
import { BaseSession } from "@/core/BaseSession.js";
import {
    deriveHarnessCapabilities,
    type CheckpointPort,
    type CompactionPort,
    type ExternalSessionsPort,
    type ForkPort,
    type HarnessCallbacks,
    type HarnessExternalSessionBindOptions,
    type HarnessPlanUpdate,
    type HarnessRewindRequest,
    type HarnessSessionPorts,
    type NativeCommandsPort,
    type RewindPort,
    type SteeringPort,
} from "@/core/HarnessPorts.js";
import type { ProviderModality } from "@/core/ProviderModality.js";
import type { SessionCompaction, SessionCompactionOptions } from "@/core/SessionCompaction.js";
import type { SessionStream } from "@/core/SessionEvent.js";
import type { SessionOptions } from "@/core/SessionOptions.js";
import type { SessionRunRequest } from "@/core/SessionRunRequest.js";

class StubSession extends BaseSession {
    readonly #ports: HarnessSessionPorts | undefined;

    constructor(id: string, ports?: HarnessSessionPorts) {
        super(id);
        this.#ports = ports;
    }

    override get ports(): HarnessSessionPorts | undefined {
        return this.#ports;
    }

    override run(_ctx: Context, _request: SessionRunRequest): SessionStream {
        return {
            async *[Symbol.asyncIterator]() {
                yield { type: "done", state: "normal", tokens: { input: 0, output: 0 } };
            },
        };
    }

    override async compact(
        _ctx: Context,
        options: SessionCompactionOptions,
    ): Promise<SessionCompaction> {
        return { status: "cancelled", context: options.context };
    }

    override destroy(): void {}
}

class DefaultSession extends BaseSession {
    constructor(id: string) {
        super(id);
    }

    override run(_ctx: Context, _request: SessionRunRequest): SessionStream {
        return {
            async *[Symbol.asyncIterator]() {
                yield { type: "done", state: "normal", tokens: { input: 0, output: 0 } };
            },
        };
    }

    override async compact(
        _ctx: Context,
        options: SessionCompactionOptions,
    ): Promise<SessionCompaction> {
        return { status: "cancelled", context: options.context };
    }

    override destroy(): void {}
}

class StubProvider extends BaseProvider {
    static override readonly name = "stub";
    static override readonly inputTypes: readonly ProviderModality[] = ["text"];
    static override readonly outputTypes: readonly ProviderModality[] = ["text"];

    readonly #externalSessions: ExternalSessionsPort | undefined;

    constructor(externalSessions?: ExternalSessionsPort) {
        super();
        this.#externalSessions = externalSessions;
    }

    override get externalSessions(): ExternalSessionsPort | undefined {
        return this.#externalSessions;
    }

    override async session(id: string, _options: SessionOptions): Promise<BaseSession> {
        return new DefaultSession(id);
    }
}

class DefaultProvider extends BaseProvider {
    static override readonly name = "default";
    static override readonly inputTypes: readonly ProviderModality[] = ["text"];
    static override readonly outputTypes: readonly ProviderModality[] = ["text"];

    override async session(id: string, _options: SessionOptions): Promise<BaseSession> {
        return new DefaultSession(id);
    }
}

const steeringPort: SteeringPort = {
    steer: async () => true,
};

const forkPort: ForkPort = {
    fork: async () => ({ nativeSessionId: "forked-1", inheritsFileHistory: false }),
};

const nativeCompactionPort: CompactionPort = {
    mode: "native",
    compact: async (_ctx, options) => ({ status: "cancelled", context: options.context }),
};

const handoffCompactionPort: CompactionPort = {
    mode: "handoff",
    compact: async (_ctx, options) => ({ status: "cancelled", context: options.context }),
};

const commandsPort: NativeCommandsPort = {
    list: () => [],
    subscribe: () => () => undefined,
};

const externalSessionsPort: ExternalSessionsPort = {
    list: async () => ({ sessions: [] }),
    read: async () => undefined,
};

describe("HarnessPorts & deriveHarnessCapabilities", () => {
    it("returns safe minimal defaults when session and provider are absent or unported", () => {
        const expected = {
            steering: "interrupt",
            compaction: "none",
            rewind: {
                conversation: false,
                files: false,
                fileCoverage: "none",
                dryRun: false,
            },
            fork: false,
            nativeCommands: false,
            externalSessions: false,
        };

        expect(deriveHarnessCapabilities()).toEqual(expected);
        expect(deriveHarnessCapabilities(undefined, undefined)).toEqual(expected);
        expect(deriveHarnessCapabilities({}, {})).toEqual(expected);

        const defaultSession = new DefaultSession("s-default");
        const defaultProvider = new DefaultProvider();
        expect(defaultSession.ports).toBeUndefined();
        expect(defaultProvider.externalSessions).toBeUndefined();
        expect(deriveHarnessCapabilities(defaultSession, defaultProvider)).toEqual(expected);
    });

    it("derives full Claude-style native capabilities from populated ports", () => {
        const rewindPort: RewindPort = {
            supports: {
                conversation: true,
                files: true,
                fileCoverage: "harness_tracked_tools",
                dryRun: true,
            },
            rewind: async () => ({
                ok: true,
                canRewind: true,
                fileCoverage: "harness_tracked_tools",
                conversationRewound: true,
                filesRewound: true,
            }),
        };

        const session = new StubSession("s-claude", {
            steering: steeringPort,
            rewind: rewindPort,
            fork: forkPort,
            compaction: nativeCompactionPort,
            commands: commandsPort,
        });
        const provider = new StubProvider(externalSessionsPort);

        const caps = deriveHarnessCapabilities(session, provider);
        expect(caps).toEqual({
            steering: "live",
            compaction: "native",
            rewind: {
                conversation: true,
                files: true,
                fileCoverage: "harness_tracked_tools",
                dryRun: true,
            },
            fork: true,
            nativeCommands: true,
            externalSessions: true,
        });
        // Defensive snapshot copy so callers cannot alias port internal state.
        expect(caps.rewind).not.toBe(rewindPort.supports);
    });

    it("derives Codex-style conversation-only rewind and native compaction", () => {
        const codexRewind: RewindPort = {
            supports: {
                conversation: true,
                files: false,
                fileCoverage: "none",
                dryRun: false,
            },
            rewind: async () => ({
                ok: true,
                canRewind: true,
                fileCoverage: "none",
                conversationRewound: true,
                filesRewound: false,
            }),
        };

        const session = new StubSession("s-codex", {
            steering: steeringPort,
            rewind: codexRewind,
            fork: forkPort,
            compaction: nativeCompactionPort,
            commands: commandsPort,
        });
        const provider = new StubProvider(externalSessionsPort);

        expect(deriveHarnessCapabilities(session, provider)).toEqual({
            steering: "live",
            compaction: "native",
            rewind: {
                conversation: true,
                files: false,
                fileCoverage: "none",
                dryRun: false,
            },
            fork: true,
            nativeCommands: true,
            externalSessions: true,
        });
    });

    it("derives partial ACP / handoff combinations orthogonally", () => {
        const workspaceRewind: RewindPort = {
            supports: {
                conversation: false,
                files: true,
                fileCoverage: "workspace_snapshot",
                dryRun: true,
            },
            rewind: async () => ({
                ok: true,
                canRewind: true,
                fileCoverage: "workspace_snapshot",
                conversationRewound: false,
                filesRewound: true,
            }),
        };

        expect(
            deriveHarnessCapabilities(
                { ports: { compaction: handoffCompactionPort, commands: commandsPort } },
                { externalSessions: undefined },
            ),
        ).toEqual({
            steering: "interrupt",
            compaction: "handoff",
            rewind: {
                conversation: false,
                files: false,
                fileCoverage: "none",
                dryRun: false,
            },
            fork: false,
            nativeCommands: true,
            externalSessions: false,
        });

        expect(
            deriveHarnessCapabilities(
                { ports: { rewind: workspaceRewind } },
                { externalSessions: externalSessionsPort },
            ),
        ).toEqual({
            steering: "interrupt",
            compaction: "none",
            rewind: {
                conversation: false,
                files: true,
                fileCoverage: "workspace_snapshot",
                dryRun: true,
            },
            fork: false,
            nativeCommands: false,
            externalSessions: true,
        });

        expect(deriveHarnessCapabilities({ ports: { fork: forkPort } })).toEqual({
            steering: "interrupt",
            compaction: "none",
            rewind: {
                conversation: false,
                files: false,
                fileCoverage: "none",
                dryRun: false,
            },
            fork: true,
            nativeCommands: false,
            externalSessions: false,
        });
    });

    it("supports full rewind, checkpoint binding, plan update, and callback contracts", async () => {
        const rewindRequest: HarnessRewindRequest = {
            scope: "conversation",
            firstDroppedTurnId: "turn-0",
            dryRun: false,
        };
        expect(rewindRequest.firstDroppedTurnId).toBe("turn-0");

        const planUpdate: HarnessPlanUpdate = {
            planId: "plan-1",
            turnId: "turn-1",
            explanation: "Updated steps after tool run",
            removed: false,
            entries: [{ id: "step-1", content: "Run tests", status: "in_progress" }],
        };
        expect(planUpdate.turnId).toBe("turn-1");
        expect(planUpdate.explanation).toBe("Updated steps after tool run");
        expect(planUpdate.removed).toBe(false);

        const diffs: string[] = [];
        const callbacks: HarnessCallbacks = {
            onDiffUpdated: (update) => diffs.push(update.diff),
        };
        callbacks.onDiffUpdated?.({ turnId: "turn-1", diff: "--- a/x\n+++ b/x\n" });
        expect(diffs).toEqual(["--- a/x\n+++ b/x\n"]);

        let boundOptions: HarnessExternalSessionBindOptions | undefined;
        const checkpoints: CheckpointPort = {
            latestCheckpoint: () => undefined,
            checkpoints: () => [],
            bindExternalSession: async (_sessionId, _cwd, _consumed, _fingerprint, options) => {
                boundOptions = options;
            },
        };
        await checkpoints.bindExternalSession?.("ext-1", "/work", 2, "fp-2", {
            forkedFromSessionId: "parent-1",
            nativeUserMessageId: "u-2",
            nativeTurnEndId: "t-2",
        });
        expect(boundOptions).toEqual({
            forkedFromSessionId: "parent-1",
            nativeUserMessageId: "u-2",
            nativeTurnEndId: "t-2",
        });
    });
});
