import { isKnownMessageFailure, type MessageFailure } from "./protocol/messages.js";

/**
 * Why a run failed, as every hook command reads it on stdin: Happy Agent's own `StopFailure` and
 * Happy Desktop's `AgentFinished`. The `happy_` prefix keeps the fields apart from the ones
 * Claude Code and Codex define.
 */
export interface HookFailureFields {
    /** Such as `usage_limit` or `no_account_available`; a newer daemon may add kinds. */
    readonly happy_failure_kind: string;
    /** One displayable sentence. */
    readonly happy_failure_message: string;
    /** The account that failed; absent when a whole pool ran out. */
    readonly happy_provider_id?: string;
    /** The account's name, or the pool's when every account in it is spent. */
    readonly happy_provider_name?: string;
    /** When a spent limit resets, Unix milliseconds; null when the provider did not say. */
    readonly happy_resets_at?: number | null;
}

/** The hook fields of a typed failure. A kind this client does not know keeps only its words. */
export function hookFailureFields(failure: MessageFailure): HookFailureFields {
    const known = isKnownMessageFailure(failure) ? failure : undefined;
    return {
        happy_failure_kind: failure.kind,
        happy_failure_message: failure.message,
        ...(known !== undefined && "provider" in known
            ? { happy_provider_id: known.provider.id, happy_provider_name: known.provider.label }
            : {}),
        ...(known !== undefined && "poolName" in known
            ? { happy_provider_name: known.poolName }
            : {}),
        ...(known !== undefined && "resetsAt" in known ? { happy_resets_at: known.resetsAt } : {}),
    };
}
