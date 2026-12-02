import type { PlatformPath } from "node:path";

import { computePermissions, type Compute } from "@slopus/happy-agent-compute";

import { ProjectRegistrationError } from "../ProjectRegistrationError.js";
import { validateNewFolderName } from "./projectNames.js";
import { isMissingPathError } from "./validateRegistrationPath.js";

const PRODUCT = computePermissions("full_access");

/**
 * Makes the folder a registration with `create` names, on the machine it is on, when it does not
 * exist yet. Only the last segment is made; its parent must already be a directory. A path that
 * already exists is left exactly as it is for registration to judge, so asking twice is harmless.
 */
export async function createRegistrationFolder(
    machine: Compute,
    paths: PlatformPath,
    requestedPath: string,
): Promise<void> {
    validateNewFolderName(paths.basename(requestedPath));
    let present: boolean;
    try {
        present = await machine.fs.exists(PRODUCT, requestedPath);
    } catch (error) {
        // Some backends refuse the look outright when a parent is a file. Anything else that
        // stops it stops registration too, which explains it.
        if (!isMissingPathError(error)) return;
        present = false;
    }
    if (present) return;
    const parent = paths.dirname(paths.normalize(requestedPath));
    let details;
    try {
        details = await machine.fs.stat(PRODUCT, parent);
    } catch (error) {
        if (isMissingPathError(error)) {
            throw new ProjectRegistrationError(
                "path_missing",
                "The folder to create the project folder in does not exist.",
            );
        }
        throw new ProjectRegistrationError(
            "path_inaccessible",
            "The folder to create the project folder in is not accessible.",
        );
    }
    if (!details.isDirectory) {
        throw new ProjectRegistrationError(
            "not_directory",
            "The path to create the project folder in is not a folder.",
        );
    }
    try {
        await machine.fs.mkdir(PRODUCT, requestedPath, { recursive: false });
    } catch (error) {
        // Someone made it a moment ago; registration judges what is there now.
        if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST") return;
        throw new ProjectRegistrationError(
            "path_inaccessible",
            "The project folder could not be created.",
        );
    }
}
