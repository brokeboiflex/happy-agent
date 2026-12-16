/**
 * An idle-only agent operation was refused because the agent is currently running, draining, or
 * has pending work, queued messages, or unanswered tool calls.
 */
export class AgentBusyError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "AgentBusyError";
    }
}
