# Happy Agent Hooks

The one implementation of hooks, for every program that runs a person's hook commands: Happy
Agent's `HooksModule` and Happy Desktop's app hooks. It has no dependencies, and names no
event; the one thing it knows about an event is how a failed run is described.

| Entry                            | What it holds                                                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `@slopus/happy-agent-hooks`      | The file format, the matcher, which hooks an event selects, and the fields that say why a run failed. No file or process. |
| `@slopus/happy-agent-hooks/node` | `HookFileReader` reads hook files, and `HookProcesses` runs hook commands.                                                |

A program names its events and time limits in a `HookVocabulary`, and says what a matcher tests
with a `HookSubject`. When its hooks run, what they are told, and what an answer means stay its own.

It is never published. Happy Desktop vendors a packed build, as it does the agent client.
