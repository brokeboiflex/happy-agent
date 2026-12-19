/**
 * Variables a command needs to find programs, its home, scratch space, and the person's locale.
 * Nothing here holds a credential, so nothing here can leak one.
 */
const ALLOWED_VARIABLES = new Set([
    "HOME",
    "LANG",
    "LANGUAGE",
    "LOGNAME",
    "PATH",
    "SHELL",
    "TERM",
    "TMPDIR",
    "TZ",
    "USER",
    // Windows needs these to start a shell or resolve a program at all.
    "APPDATA",
    "COMSPEC",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "PATHEXT",
    "SYSTEMDRIVE",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "USERNAME",
    "USERPROFILE",
    "WINDIR",
]);

/**
 * The environment a command inherits under enterprise lockdown: only the allowlisted variables
 * from the daemon's own, so a provider key, OAuth token, or cloud credential the daemon was
 * started with never reaches a shell the agent controls. Secrets a command explicitly asks for
 * are layered on top of this by the secrets module, as they are without lockdown.
 */
export function lockdownEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const result: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(environment)) {
        if (value === undefined) continue;
        // Windows names compare case-insensitively; elsewhere the uppercase spelling is the name.
        const key = process.platform === "win32" ? name.toUpperCase() : name;
        if (ALLOWED_VARIABLES.has(key) || key.startsWith("LC_")) result[name] = value;
    }
    return result;
}
