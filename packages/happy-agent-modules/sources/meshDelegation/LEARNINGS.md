# Mesh delegation learnings

## A delegated task is a task, not a hidden collaborator

The owner asked that work handed to another machine be visible there as an ordinary session a
person can open, follow, and steer, from that machine's app or a phone. A collaborator is hidden
and has a parent on the same installation, which a remote agent cannot have. The running node
therefore creates a task: a root agent in a folder of its own, listed with the others. The folder
is also where its results are, which the asking agent fetches from.

## No request is held open while the work runs

Work takes minutes or hours and a session can close at any time; a mesh request lasts at most
ten minutes and is never replayed. Starting is one short request. The outcome travels the other
way as a request of its own, owed durably by the node that ran the task and repeated until it is
acknowledged, so it survives a closed session and a restart of either daemon.

## The outcome is given once, and one transaction decides how

An answer that arrives as a tool result and again as a message would have the asking agent act
twice. Each side's decision is one transaction: the running node records the ending with the
settlement that produced it; the asking node ends its row and either steers the message or leaves
it to the waiting call, which records its result together with the `delivered` flag. A call that
was interrupted can record nothing, so it never takes the answer.

## Only the final message comes back

As with a local collaborator, progress the model wrote before its last tool call is not the
answer. The module keeps its own copy of the run's last text for marked agents, because the
note Collaboration keeps belongs to that module and a task has no parent to report to.

## The remote agent is named as the sender

A report without a sender is shown as if the local model had written it. The message carries the
remote agent's ID as `senderAgentId` with a line saying what it is, the way a collaborator's
report does. No agent on the asking installation has that ID, so a client cannot open it; saying
which node it is on needs a field of its own in the API.

## Any configured peer may ask

The handlers are told the calling node and check only what integrity needs: a report is accepted
from the node the task was handed to, and a task is found by the node that handed it over. Which
nodes may start work here, and in which mode, is not decided yet; the place for that rule is the
top of `#serveStart`.
