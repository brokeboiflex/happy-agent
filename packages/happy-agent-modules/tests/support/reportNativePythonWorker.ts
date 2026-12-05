import { resolveMontyBinary } from "../../sources/monty/resolveMontyBinary.js";

/**
 * Vitest global setup. Code Mode, Python workflows, and the runtime tests that boot them run the
 * native Python worker, which `pnpm install` does not build. When it is missing, say so once
 * before the run, with the command that builds it, instead of leaving the reason to the first
 * failure; tests that do not run Python are unaffected.
 */
export default function reportNativePythonWorker(): void {
    try {
        // The same resolution the modules use, including a `MONTY_BIN` override.
        resolveMontyBinary();
    } catch (error) {
        process.stderr.write(
            `\n${error instanceof Error ? error.message : String(error)}\n` +
                "Until it is built, the tests that run Python (Code Mode, workflows, and the runtime tests that start them) fail.\n\n",
        );
    }
}
