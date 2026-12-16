import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRootContext, withLogger } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { SessionMessage } from "@/core/SessionContext.js";
import {
    ForeignSessionLedger,
    MAX_LEDGER_CHECKPOINTS,
    foreignSessionLedgerPath,
    transcriptFingerprint,
} from "@/harness/ForeignSessionLedger.js";
import {
    acpSessionRecordWrite,
    acpTranscriptFingerprint,
} from "@/protocol/acp/impl/acpSessionStore.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "foreign-ledger-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("ForeignSessionLedger", () => {
    it("persists v2 ledger atomically and reloads cleanly across instances", async () => {
        const dir = createTempDir();
        const ledger = new ForeignSessionLedger(dir, "agent/with:special chars");

        const cp1 = await ledger.recordTurn({
            nativeSessionId: "sess-1",
            cwd: "/workspace/project",
            consumed: 1,
            fingerprint: "fp-1",
            nativeUserMessageId: "user-uuid-1",
            nativeTurnEndId: "end-uuid-1",
            recordedAt: 1_700_000_001_000,
        });
        const cp2 = await ledger.recordTurn({
            nativeSessionId: "sess-1",
            cwd: "/workspace/project",
            consumed: 2,
            fingerprint: "fp-2",
            nativeUserMessageId: "user-uuid-2",
            nativeTurnEndId: "end-uuid-2",
            recordedAt: 1_700_000_002_000,
        });

        expect(ledger.latest()).toEqual(cp2);
        expect(ledger.checkpoints()).toEqual([cp1, cp2]);

        // No leftover temporary files after atomic rename.
        const files = readdirSync(join(dir, "sessions"));
        expect(files).toEqual([`${encodeURIComponent("agent/with:special chars")}.json`]);

        if (process.platform !== "win32") {
            const mode = statSync(ledger.path).mode & 0o777;
            expect(mode).toBe(0o600);
        }

        const reloaded = new ForeignSessionLedger(dir, "agent/with:special chars");
        const record = await reloaded.load();
        expect(record).toEqual({
            version: 2,
            activeSessionId: "sess-1",
            cwd: "/workspace/project",
            checkpoints: [cp1, cp2],
            activeIndex: 1,
        });
        expect(reloaded.latest()).toEqual(cp2);
        expect(reloaded.latestCheckpointInfo()).toEqual({
            nativeSessionId: "sess-1",
            nativeUserMessageId: "user-uuid-2",
            nativeTurnEndId: "end-uuid-2",
            consumed: 2,
            fingerprint: "fp-2",
        });
    });

    it("upgrades legacy v1 acpSessionStore records in memory on load and writes v2 on next turn", async () => {
        const dir = createTempDir();
        await acpSessionRecordWrite(dir, "agent-legacy", {
            acpSessionId: "acp-legacy-1",
            cwd: "/legacy/work",
            consumed: 3,
            fingerprint: "legacy-fp",
        });

        const ledger = new ForeignSessionLedger(dir, "agent-legacy");
        const loaded = await ledger.load();
        expect(loaded).toEqual({
            version: 2,
            activeSessionId: "acp-legacy-1",
            cwd: "/legacy/work",
            checkpoints: [
                {
                    nativeSessionId: "acp-legacy-1",
                    cwd: "/legacy/work",
                    consumed: 3,
                    fingerprint: "legacy-fp",
                    recordedAt: 0,
                },
            ],
            activeIndex: 0,
        });

        // Reading alone does not mutate disk; raw file is still v1 until next write.
        const rawBeforeWrite = JSON.parse(await readFile(ledger.path, "utf8")) as Record<
            string,
            unknown
        >;
        expect(rawBeforeWrite["acpSessionId"]).toBe("acp-legacy-1");
        expect(rawBeforeWrite["version"]).toBeUndefined();

        await ledger.recordTurn({
            nativeSessionId: "acp-legacy-1",
            cwd: "/legacy/work",
            consumed: 4,
            fingerprint: "fp-4",
            recordedAt: 1_700_000_004_000,
        });

        const rawAfterWrite = JSON.parse(await readFile(ledger.path, "utf8")) as Record<
            string,
            unknown
        >;
        expect(rawAfterWrite["version"]).toBe(2);
        expect(ledger.checkpoints()).toHaveLength(2);
    });

    it("returns undefined for missing, corrupt, tombstone, or out-of-range ledger files", async () => {
        const dir = createTempDir();
        mkdirSync(join(dir, "sessions"), { recursive: true });

        const missing = new ForeignSessionLedger(dir, "does-not-exist");
        expect(await missing.load()).toBeUndefined();

        const cases: Record<string, string> = {
            tombstone: "{}",
            "invalid-json": "{not-json",
            "bad-version": JSON.stringify({
                version: 1,
                activeSessionId: "s",
                cwd: "/w",
                checkpoints: [],
                activeIndex: -1,
            }),
            "oob-index": JSON.stringify({
                version: 2,
                activeSessionId: "s",
                cwd: "/w",
                checkpoints: [
                    {
                        nativeSessionId: "s",
                        cwd: "/w",
                        consumed: 1,
                        fingerprint: "fp",
                        recordedAt: 1,
                    },
                ],
                activeIndex: 5,
            }),
            "empty-session-id": JSON.stringify({
                version: 2,
                activeSessionId: "",
                cwd: "/w",
                checkpoints: [],
                activeIndex: -1,
            }),
        };

        for (const [id, content] of Object.entries(cases)) {
            await writeFile(foreignSessionLedgerPath(dir, id), content);
            const ledger = new ForeignSessionLedger(dir, id);
            expect(await ledger.load(), `expected undefined for ${id}`).toBeUndefined();
        }
    });

    it("supports rewindToIndex, redo, branch truncation on next turn, and rewinding to -1", async () => {
        const dir = createTempDir();
        const ledger = new ForeignSessionLedger(dir, "agent-rewind");

        await ledger.recordTurn({
            nativeSessionId: "sess-a",
            cwd: "/w1",
            consumed: 1,
            fingerprint: "fp-1",
            nativeUserMessageId: "u-1",
            nativeTurnEndId: "e-1",
            recordedAt: 100,
        });
        await ledger.recordTurn({
            nativeSessionId: "sess-a",
            cwd: "/w1",
            consumed: 2,
            fingerprint: "fp-2",
            nativeUserMessageId: "u-2",
            nativeTurnEndId: "e-2",
            recordedAt: 200,
        });
        await ledger.recordTurn({
            nativeSessionId: "sess-b",
            cwd: "/w2",
            consumed: 3,
            fingerprint: "fp-3",
            nativeUserMessageId: "u-3",
            nativeTurnEndId: "e-3",
            recordedAt: 300,
        });

        // Rewind to index 0.
        const rewound = await ledger.rewindToIndex(0);
        expect(rewound?.nativeTurnEndId).toBe("e-1");
        expect(ledger.latest()?.nativeTurnEndId).toBe("e-1");
        expect(ledger.snapshot()?.activeSessionId).toBe("sess-a");
        expect(ledger.snapshot()?.cwd).toBe("/w1");
        expect(ledger.checkpoints()).toHaveLength(1);
        expect(ledger.allCheckpoints()).toHaveLength(3);

        // Active lookup excludes soft-rewound checkpoints unless includeRewound is set.
        expect(ledger.findByConsumed(3)).toBeUndefined();
        expect(ledger.findByConsumed(3, { includeRewound: true })?.index).toBe(2);
        expect(ledger.findByNativeId("u-3")).toBeUndefined();
        expect(ledger.findByNativeId("u-3", { includeRewound: true })?.index).toBe(2);

        // Redo by rewinding forward to index 2.
        const redone = await ledger.rewindToIndex(2);
        expect(redone?.nativeTurnEndId).toBe("e-3");
        expect(ledger.snapshot()?.activeSessionId).toBe("sess-b");
        expect(ledger.snapshot()?.cwd).toBe("/w2");

        // Rewind back to index 1, then record a new turn -> truncates old index 2.
        await ledger.rewindToIndex(1);
        await ledger.recordTurn({
            nativeSessionId: "sess-a",
            cwd: "/w1",
            consumed: 3,
            fingerprint: "fp-3-branch",
            nativeUserMessageId: "u-3b",
            nativeTurnEndId: "e-3b",
            recordedAt: 400,
        });
        expect(ledger.allCheckpoints().map((c) => c.nativeTurnEndId)).toEqual([
            "e-1",
            "e-2",
            "e-3b",
        ]);
        expect(ledger.findByNativeId("e-3", { includeRewound: true })).toBeUndefined();

        // Rewind before turn 0 (-1) persists and reloads cleanly.
        expect(await ledger.rewindToIndex(-1)).toBeUndefined();
        expect(ledger.latest()).toBeUndefined();
        expect(ledger.checkpoints()).toEqual([]);

        const reloaded = new ForeignSessionLedger(dir, "agent-rewind");
        expect((await reloaded.load())?.activeIndex).toBe(-1);
        expect(reloaded.latest()).toBeUndefined();

        // Out-of-bounds indices throw RangeError.
        await expect(ledger.rewindToIndex(-2)).rejects.toThrow(RangeError);
        await expect(ledger.rewindToIndex(3)).rejects.toThrow(RangeError);
        await expect(ledger.rewindToIndex(0.5)).rejects.toThrow(RangeError);
    });

    it("looks up checkpoints by consumed count and native user/turn-end IDs (newest first)", async () => {
        const dir = createTempDir();
        const ledger = new ForeignSessionLedger(dir, "agent-lookup");

        await ledger.recordTurn({
            nativeSessionId: "sess-1",
            cwd: "/w",
            consumed: 1,
            fingerprint: "fp-1",
            nativeUserMessageId: "msg-1",
            nativeTurnEndId: "turn-1",
            recordedAt: 10,
        });
        await ledger.recordTurn({
            nativeSessionId: "sess-1",
            cwd: "/w",
            consumed: 2,
            fingerprint: "fp-2",
            nativeUserMessageId: "msg-2",
            nativeTurnEndId: "turn-2",
            recordedAt: 20,
        });
        await ledger.recordTurn({
            nativeSessionId: "sess-1",
            cwd: "/w",
            consumed: 2,
            fingerprint: "fp-2-retry",
            nativeUserMessageId: "msg-2b",
            nativeTurnEndId: "turn-2b",
            recordedAt: 30,
        });

        expect(ledger.findByConsumed(1)).toMatchObject({
            index: 0,
            checkpoint: { nativeTurnEndId: "turn-1" },
        });
        // Newest matching entry wins when multiple checkpoints share consumed count.
        expect(ledger.findByConsumed(2)).toMatchObject({
            index: 2,
            checkpoint: { nativeTurnEndId: "turn-2b" },
        });
        expect(ledger.findByNativeId("msg-2")).toMatchObject({
            index: 1,
            checkpoint: { nativeTurnEndId: "turn-2" },
        });
        expect(ledger.findByNativeId("turn-2b")).toMatchObject({
            index: 2,
            checkpoint: { nativeUserMessageId: "msg-2b" },
        });
        expect(ledger.findByNativeId("nonexistent")).toBeUndefined();
    });

    it("caps retained checkpoints at MAX_LEDGER_CHECKPOINTS (200) and prunes oldest", async () => {
        expect(MAX_LEDGER_CHECKPOINTS).toBe(200);
        const dir = createTempDir();
        const ledger = new ForeignSessionLedger(dir, "agent-capped");

        for (let i = 1; i <= 225; i++) {
            await ledger.recordTurn(
                {
                    nativeSessionId: "sess-cap",
                    cwd: "/w",
                    consumed: i,
                    fingerprint: `fp-${i}`,
                    nativeTurnEndId: `turn-${i}`,
                    recordedAt: i * 1000,
                },
                { persist: i === 225 },
            );
        }

        expect(ledger.checkpoints()).toHaveLength(200);
        expect(ledger.checkpoints()[0]?.consumed).toBe(26);
        expect(ledger.latest()?.consumed).toBe(225);
        expect(ledger.snapshot()?.activeIndex).toBe(199);

        const reloaded = new ForeignSessionLedger(dir, "agent-capped");
        await reloaded.load();
        expect(reloaded.checkpoints()).toHaveLength(200);
        expect(reloaded.checkpoints()[0]?.nativeTurnEndId).toBe("turn-26");
        expect(reloaded.latest()?.nativeTurnEndId).toBe("turn-225");

        expect(() => new ForeignSessionLedger(dir, "bad-cap", { maxCheckpoints: 0 })).toThrow(
            RangeError,
        );
        await expect(
            ledger.recordTurn({
                nativeSessionId: "",
                cwd: "/w",
                consumed: 1,
                fingerprint: "fp",
            }),
        ).rejects.toThrow(RangeError);
        await expect(
            ledger.recordTurn({
                nativeSessionId: "sess-cap",
                cwd: "/w",
                consumed: -1,
                fingerprint: "fp",
            }),
        ).rejects.toThrow(RangeError);
    });

    it("tracks per-checkpoint forkedFromSessionId provenance across turns and rewinds", async () => {
        const dir = createTempDir();
        const ledger = new ForeignSessionLedger(dir, "agent-fork");

        await ledger.recordTurn({
            nativeSessionId: "orig-sess",
            cwd: "/w",
            consumed: 1,
            fingerprint: "fp-1",
            recordedAt: 5,
        });
        await ledger.recordTurn({
            nativeSessionId: "fork-child",
            cwd: "/w",
            consumed: 2,
            fingerprint: "fp-2",
            forkedFromSessionId: "orig-sess",
            recordedAt: 10,
        });
        await ledger.recordTurn({
            nativeSessionId: "fork-child",
            cwd: "/w",
            consumed: 3,
            fingerprint: "fp-3",
            recordedAt: 20,
        });
        // Switching to a fresh unrelated native session drops forkedFromSessionId for that turn only.
        await ledger.recordTurn({
            nativeSessionId: "fresh-sess",
            cwd: "/w",
            consumed: 4,
            fingerprint: "fp-4",
            recordedAt: 30,
        });

        expect(ledger.checkpointInfos().map((info) => info.forkedFromSessionId)).toEqual([
            undefined,
            "orig-sess",
            "orig-sess",
            undefined,
        ]);
        expect(ledger.snapshot()?.forkedFromSessionId).toBeUndefined();
        expect(ledger.latestCheckpointInfo()?.forkedFromSessionId).toBeUndefined();

        // Rewinding back to index 2 restores the forked checkpoint's forkedFromSessionId.
        await ledger.rewindToIndex(2);
        expect(ledger.snapshot()?.forkedFromSessionId).toBe("orig-sess");
        expect(ledger.latestCheckpointInfo()?.forkedFromSessionId).toBe("orig-sess");

        // Rewinding back to original turn 0 clears forkedFromSessionId.
        await ledger.rewindToIndex(0);
        expect(ledger.snapshot()?.forkedFromSessionId).toBeUndefined();
        expect(ledger.latestCheckpointInfo()?.forkedFromSessionId).toBeUndefined();

        // Rewinding forward to index 1 restores forkedFromSessionId and survives disk reload.
        await ledger.rewindToIndex(1);
        const reloaded = new ForeignSessionLedger(dir, "agent-fork");
        await reloaded.load();
        expect(reloaded.snapshot()?.forkedFromSessionId).toBe("orig-sess");
        expect(reloaded.checkpointInfos().map((info) => info.forkedFromSessionId)).toEqual([
            undefined,
            "orig-sess",
        ]);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "leaves in-memory ledger state unchanged when disk persistence fails",
        async () => {
            const dir = createTempDir("ledger-atomic-fail-");
            const sessionsDir = join(dir, "sessions");
            const ledger = new ForeignSessionLedger(dir, "agent-atomic");

            const cp1 = await ledger.recordTurn({
                nativeSessionId: "sess-1",
                cwd: "/w",
                consumed: 1,
                fingerprint: "fp-1",
                recordedAt: 10,
            });
            const cp2 = await ledger.recordTurn({
                nativeSessionId: "sess-1",
                cwd: "/w",
                consumed: 2,
                fingerprint: "fp-2",
                recordedAt: 20,
            });
            const snapshotBefore = ledger.snapshot();

            // Make sessions directory read-only so writing temp files fails with EACCES.
            chmodSync(sessionsDir, 0o500);
            try {
                await expect(
                    ledger.recordTurn({
                        nativeSessionId: "sess-1",
                        cwd: "/w",
                        consumed: 3,
                        fingerprint: "fp-3",
                        recordedAt: 30,
                    }),
                ).rejects.toThrow();
                expect(ledger.snapshot()).toEqual(snapshotBefore);
                expect(ledger.latest()).toEqual(cp2);
                expect(ledger.checkpoints()).toEqual([cp1, cp2]);

                await expect(ledger.rewindToIndex(0)).rejects.toThrow();
                expect(ledger.snapshot()).toEqual(snapshotBefore);
                expect(ledger.latest()).toEqual(cp2);
            } finally {
                chmodSync(sessionsDir, 0o700);
            }
        },
    );

    it("supports deferred persistence with persist: false followed by save()", async () => {
        const dir = createTempDir();
        const ledger = new ForeignSessionLedger(dir, "agent-deferred");

        await ledger.recordTurn(
            {
                nativeSessionId: "sess-mem",
                cwd: "/w",
                consumed: 1,
                fingerprint: "fp-1",
                recordedAt: 10,
            },
            { persist: false },
        );

        const other = new ForeignSessionLedger(dir, "agent-deferred");
        expect(await other.load()).toBeUndefined();

        await ledger.save();
        expect((await other.load())?.activeSessionId).toBe("sess-mem");
    });

    it("clears persisted ledger cleanly", async () => {
        const dir = createTempDir();
        const ledger = new ForeignSessionLedger(dir, "agent-clear");
        await ledger.recordTurn({
            nativeSessionId: "sess-1",
            cwd: "/w",
            consumed: 1,
            fingerprint: "fp-1",
            recordedAt: 10,
        });
        expect(ledger.latest()).toBeDefined();

        await ledger.clear();
        expect(ledger.latest()).toBeUndefined();
        expect(ledger.snapshot()).toBeUndefined();

        const reloaded = new ForeignSessionLedger(dir, "agent-clear");
        expect(await reloaded.load()).toBeUndefined();
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "writes a tombstone when unlink fails and throws when both unlink and tombstone fail",
        async () => {
            const dir = createTempDir("ledger-tombstone-");
            const sessionsDir = join(dir, "sessions");
            const ledger = new ForeignSessionLedger(dir, "agent-1");
            await ledger.recordTurn({
                nativeSessionId: "sess-old",
                cwd: dir,
                consumed: 1,
                fingerprint: "fp-1",
                recordedAt: 10,
            });

            const warnSpy = vi.fn();
            const noop = () => undefined;
            const ctx = withLogger(createRootContext().named("ledger-clear-test"), {
                trace: noop,
                debug: noop,
                info: noop,
                warn: warnSpy,
                error: noop,
                fatal: noop,
            });

            chmodSync(sessionsDir, 0o500);
            try {
                await ledger.clear(ctx);
                expect(warnSpy).toHaveBeenCalledTimes(1);
                expect(await readFile(ledger.path, "utf8")).toBe("{}");
                expect(await new ForeignSessionLedger(dir, "agent-1").load()).toBeUndefined();
            } finally {
                chmodSync(sessionsDir, 0o700);
            }

            mkdirSync(join(sessionsDir, "dir-collision.json"));
            const colliding = new ForeignSessionLedger(dir, "dir-collision");
            await expect(colliding.clear(ctx)).rejects.toThrow(
                /Failed to clear or invalidate foreign session ledger for dir-collision/,
            );
        },
    );

    it("produces deterministic transcriptFingerprints matching acpTranscriptFingerprint", () => {
        const baseMessages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Hello harness" }] },
            { role: "assistant", content: [{ type: "text", text: "Initial reply" }] },
            {
                role: "agent",
                author: { id: "helper", description: "Helper agent" },
                content: [{ type: "text", text: "Subtask done" }],
            },
            {
                role: "tool",
                callId: "c1",
                content: [{ type: "text", text: "tool output 1" }],
            },
        ];

        const modifiedAssistantAndTool: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Hello harness" }] },
            { role: "assistant", content: [{ type: "text", text: "Different assistant text" }] },
            {
                role: "agent",
                author: { id: "helper", description: "Helper agent" },
                content: [{ type: "text", text: "Subtask done" }],
            },
            {
                role: "tool",
                callId: "c1",
                content: [{ type: "text", text: "different tool output" }],
            },
        ];

        const modifiedUser: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Edited user prompt" }] },
            baseMessages[1]!,
            baseMessages[2]!,
            baseMessages[3]!,
        ];

        const fp = transcriptFingerprint(baseMessages);
        expect(fp).toBe(acpTranscriptFingerprint(baseMessages));
        expect(fp).toBe(transcriptFingerprint(baseMessages));
        expect(transcriptFingerprint(modifiedAssistantAndTool)).toBe(fp);
        expect(transcriptFingerprint(modifiedUser)).not.toBe(fp);
        expect(transcriptFingerprint(baseMessages.slice(0, 3))).not.toBe(fp);
    });
});
