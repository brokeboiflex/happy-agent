import { readFileSync } from "node:fs";
import { join } from "node:path";

const folder = join(import.meta.dirname, "fixtures");

/** One recorded answer of a real ComfyUI: its HTTP status and its JSON body. */
export interface Recorded {
    readonly status: number;
    readonly body: unknown;
}

export function recorded(name: string): Recorded {
    return JSON.parse(readFileSync(join(folder, `${name}.json`), "utf8")) as Recorded;
}

export function recordedJson<Value>(name: string): Value {
    return JSON.parse(readFileSync(join(folder, `${name}.json`), "utf8")) as Value;
}

export function recordedBytes(name: string): Buffer {
    return readFileSync(join(folder, name));
}

/** A `fetch` that answers each `METHOD /path` with one recorded answer, and records what was asked. */
export function recordedFetch(routes: Record<string, Recorded | (() => Response)>) {
    const requests: Array<{ method: string; path: string; init: RequestInit | undefined }> = [];
    const fetchRecorded = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        const method = init?.method ?? "GET";
        const path = `${url.pathname}${url.search}`;
        requests.push({ method, path, init });
        const route = routes[`${method} ${path}`] ?? routes[`${method} ${url.pathname}`];
        if (route === undefined) return new Response("", { status: 404 });
        if (typeof route === "function") return route();
        return new Response(JSON.stringify(route.body), {
            status: route.status,
            headers: { "content-type": "application/json" },
        });
    }) as typeof globalThis.fetch;
    return { fetch: fetchRecorded, requests };
}
