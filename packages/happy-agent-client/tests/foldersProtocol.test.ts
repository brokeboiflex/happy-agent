import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import { HappyAgentClient } from "../sources/HappyAgentClient.js";
import { folderListResponseSchema, type FolderListResponse } from "../sources/protocol/projects.js";

const listing: FolderListResponse = {
    folder: {
        path: "/Users/x/programming",
        name: "programming",
        parent: "/Users/x",
        home: "/Users/x",
    },
    entries: [
        {
            name: "hermit",
            path: "/Users/x/programming/hermit",
            projectId: "rpnn68994ph1fy6izykhw1xz",
            git: true,
        },
        { name: "scratch", path: "/Users/x/programming/scratch", projectId: null, git: false },
    ],
};

function client(answer: () => Response) {
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    const instance = new HappyAgentClient({
        endpoint: "http://main",
        token: "main-token",
        fetch: async (input, init) => {
            requests.push({
                url: input.toString(),
                method: init?.method ?? "GET",
                body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
            });
            return answer();
        },
    });
    return { instance, requests };
}

describe("browsing folders and creating a project's folder", () => {
    it("lists a folder, the home folder when no path is named, on the runner asked for", async () => {
        expect(Value.Check(folderListResponseSchema, listing)).toBe(true);
        expect(Value.Check(folderListResponseSchema, { ...listing, truncated: true })).toBe(true);
        expect(
            Value.Check(folderListResponseSchema, {
                ...listing,
                folder: { ...listing.folder, path: "/", name: "/", parent: null },
            }),
        ).toBe(true);
        const { instance, requests } = client(() => Response.json(listing));
        await expect(instance.listFolders()).resolves.toEqual(listing);
        await instance.listFolders({ path: "/Users/x/my projects", runnerId: "box" });
        expect(requests).toEqual([
            { url: "http://main/v0/folders", method: "GET", body: undefined },
            {
                url: "http://main/v0/folders?path=%2FUsers%2Fx%2Fmy+projects&runnerId=box",
                method: "GET",
                body: undefined,
            },
        ]);
    });

    it("asks registration to create the folder", async () => {
        const { instance, requests } = client(() => Response.json({ project: {} }));
        await instance.registerProject({ path: "/Users/x/programming/new-app", create: true });
        expect(requests).toEqual([
            {
                url: "http://main/v0/projects",
                method: "POST",
                body: { path: "/Users/x/programming/new-app", create: true },
            },
        ]);
    });
});
