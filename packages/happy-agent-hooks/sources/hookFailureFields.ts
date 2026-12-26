/** The longest name or sentence a hook is given. */
const MAX_TEXT_CHARACTERS = 4_096;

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

/**
 * How each field is read, in both directions below. Every field has an entry or this does not
 * compile, so a new field cannot be dropped on its way to a hook.
 */
const FIELDS: {
    readonly [Field in keyof HookFailureFields]-?: {
        /** Its value in the daemon's typed failure, whatever the kind. */
        readonly of: (failure: HookFailureSource) => unknown;
        /** The value when it is one this field can hold. */
        readonly read: (value: unknown) => HookFailureFields[Field] | undefined;
    };
} = {
    happy_failure_kind: { of: (failure) => failure.kind, read: name },
    happy_failure_message: {
        of: (failure) => failure.message,
        read: (value) =>
            typeof value === "string" ? value.slice(0, MAX_TEXT_CHARACTERS) : undefined,
    },
    happy_provider_id: { of: (failure) => failure.provider?.id, read: name },
    happy_provider_name: {
        of: (failure) => failure.poolName ?? failure.provider?.label,
        read: name,
    },
    happy_resets_at: {
        of: (failure) => failure.resetsAt,
        read: (value) =>
            value === null || (Number.isSafeInteger(value) && (value as number) >= 0)
                ? (value as number | null)
                : undefined,
    },
};

/**
 * What a typed failure of the agent API holds that a hook is told. It is written out here rather
 * than taken from the API client, so a kind a reader does not know still names its account and
 * its reset.
 */
export interface HookFailureSource {
    readonly kind: string;
    readonly message: string;
    readonly provider?: { readonly id: string; readonly label: string };
    readonly poolName?: string;
    readonly resetsAt?: number | null;
}

/** The hook fields of a typed failure. */
export function hookFailureFields(failure: HookFailureSource): HookFailureFields {
    const values = Object.entries(FIELDS).map(([field, { of }]) => [field, of(failure)]);
    // A typed failure always has a kind and a message, so there is always something to tell.
    return (
        hookFailureFieldsRead(Object.fromEntries(values)) ?? {
            happy_failure_kind: failure.kind,
            happy_failure_message: failure.message,
        }
    );
}

/**
 * Reads the fields back from a less trusted sender, such as an app's window. A field that is not
 * what it should be is left out; without a kind and a message there is no failure to tell.
 */
export function hookFailureFieldsRead(value: unknown): HookFailureFields | undefined {
    if (value === null || typeof value !== "object") return undefined;
    const fields: Partial<Record<keyof HookFailureFields, unknown>> = {};
    for (const [field, { read }] of Object.entries(FIELDS)) {
        const found = read((value as Record<string, unknown>)[field]);
        if (found !== undefined) fields[field as keyof HookFailureFields] = found;
    }
    return fields.happy_failure_kind === undefined || fields.happy_failure_message === undefined
        ? undefined
        : (fields as unknown as HookFailureFields);
}

function name(value: unknown): string | undefined {
    return typeof value === "string" && value !== "" && value.length <= MAX_TEXT_CHARACTERS
        ? value
        : undefined;
}
