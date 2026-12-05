import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/**
 * Machine settings for the Bible, the person's knowledge base: one git repository every node
 * clones into `<public Happy folder>/Bible` and keeps in sync.
 *
 * `remote` is the repository's URL. Omitted or empty, this machine has no Bible. The generated
 * runtime configuration stores an empty string when the person disconnects it, so a URL in the
 * person's own `happy.toml` can be switched off without editing that file.
 */
export const bibleConfigSchema = Type.Object(
    {
        remote: Type.Optional(Type.String({ maxLength: 2048 })),
    },
    { additionalProperties: false },
);
export type BibleConfig = Static<typeof bibleConfigSchema>;

export function validateBibleConfig(value: unknown): asserts value is BibleConfig {
    if (!Value.Check(bibleConfigSchema, value)) throw new Error("Bible settings are invalid.");
    if (value.remote === undefined || value.remote === "") return;
    const problem = bibleRemoteProblem(value.remote);
    if (problem !== undefined) throw new Error(problem);
}

/**
 * Why `remote` cannot be the Bible's repository, or `undefined` when it can. An HTTPS or SSH URL,
 * the `user@host:path` form git accepts for SSH, or a `file://` URL of a repository on a disk
 * this machine mounts. A URL never carries a password or token:
 * the machine's own git sign-in authenticates, as it does for every other repository.
 */
export function bibleRemoteProblem(remote: string): string | undefined {
    if (remote.trim() !== remote || remote === "" || /\s/u.test(remote))
        return `The Bible repository "${remote}" must be one URL without spaces.`;
    if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^/\\].*$/u.test(remote)) return undefined;
    let url: URL;
    try {
        url = new URL(remote);
    } catch {
        return `The Bible repository "${remote}" is not a git URL.`;
    }
    if (url.protocol === "file:")
        return url.pathname.length > 1
            ? undefined
            : `The Bible repository "${remote}" must name a repository.`;
    if (url.protocol !== "https:" && url.protocol !== "ssh:")
        return `The Bible repository "${remote}" must begin with https://, ssh://, or file://.`;
    if (url.password !== "" || (url.protocol === "https:" && url.username !== ""))
        return `The Bible repository URL must not contain a user name, password, or token. Sign git in on this computer instead.`;
    if (url.search !== "" || url.hash !== "" || url.pathname === "/" || url.pathname === "")
        return `The Bible repository "${remote}" must name a repository.`;
    return undefined;
}
