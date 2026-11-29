const MAX_SLUG = 40;
const SUFFIX = 6;

/**
 * The node ID an installation takes when it pairs before anyone gave it one: its display name
 * as a lower-case label, then the last characters of its installation identity. The name makes
 * it readable in tools and lists; the identity keeps two machines with the same name apart,
 * and makes the same installation choose the same ID again. Once chosen it is stored and never
 * follows a later change of the name.
 */
export function meshDefaultNodeId(name: string, instanceId: string): string {
    const slug = name
        .normalize("NFKD")
        .replace(/\p{M}+/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, MAX_SLUG)
        .replace(/-+$/, "");
    const suffix = instanceId.replace(/[^A-Za-z0-9]/g, "").slice(-SUFFIX);
    return `${slug === "" ? "node" : slug}-${suffix}`;
}
