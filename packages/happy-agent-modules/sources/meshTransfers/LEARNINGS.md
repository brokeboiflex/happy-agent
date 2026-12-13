# Mesh transfers learnings

## Transfers ride the mesh procedures, not a listener of their own

The owner's machines have their firewalls on, and a new listener means a new prompt on each of
them; only one node of a pair listens at all. Files therefore move in ordinary request frames:
the node that writes asks for ranges of 90 KiB and the other answers with base64, each answer
inside one 128 KiB frame. The cost is a third more bytes on the wire and JSON on both ends, which
measured at tens of megabytes a second over loopback. A direct socket would be faster and would
bring the prompts, the NAT problem, and a second thing to secure.

## The window is small because a refused answer is silent

A session buffers 1 MiB of outgoing data and refuses a frame beyond that, and the mesh drops an
answer the session refuses, so its caller waits for the deadline. Four reads unanswered per peer,
shared by all transfers with that peer, keep the answers under half the buffer, so that never
happens and messages keep their room. A larger window would be faster on a LAN until the first
stall.

## The node that writes drives, in both directions

A send is a fetch asked for by the other end. One engine means resume, integrity, naming, and the
conflict rules exist once, on the node whose disk they concern. The node a transfer comes from
only serves ranges and mirrors the record.

## A resumed file is only as good as the source says

A `.part` file that survived a crash may end in bytes that were never flushed. Before continuing
one, the node asks the source for the SHA-256 of exactly the bytes it kept and compares it with
its own. One sequential read on each side buys a resume that does not depend on trusting the
disk, and it also notices a source that changed while the transfer was down.

## Nothing is overwritten unless it was asked for

The owner asked that an existing destination never be replaced silently. The default refuses the
whole transfer before writing anything, because half a folder replaced is the worst outcome.
An identical file is not a conflict under any setting, so repeating a transfer is harmless.

## What a peer may read is one explicit list

A paired peer is the same person's machine, but the handler that serves files runs outside every
agent's permission checks. The roots are a setting, the denied locations are one function with
tests for each platform, and the installation's own private and settings folders are always
denied. Anything else a node should keep to itself is added to that list, not inferred.

## Names are made legal rather than refused, collisions are refused rather than merged

A folder from a Mac can hold names Windows cannot store. Refusing them would fail whole
transfers over a colon in a filename, so they are replaced and the file list shows the result.
Two names that end up in one place are different: there the first keeps it and the later one
fails, since silently merging or replacing loses data.

## Not run on Windows or between two machines

Everything here was verified on one Mac, between two daemons on loopback. The Windows name rules
and policy are covered by tests that name the platform, not by a run on Windows.

## Outgoing follow runs must terminate, and offered read access is hard-capped

Returning early from `#follow` when `thisControlsPeer(nodeId) === false` left `#run` thinking the
transfer succeeded while the entry stayed `running` or `waiting` forever — leaving one-way fetched
entries stuck in `running` and leaving offered transfers admitting `transfer.manifest`/`read`/`hash`
indefinitely if the peer revoked control after a long-poll timeout. `#noteFetch` now skips noting
fetches from peers this node cannot poll, `#follow` finishes the entry as `failed` whenever control
is lost, and `#isLiveOffer` enforces a hard one-hour cap from the offering node's own `createdAt`
(persisted with `offered_by_this_node`) regardless of what the receiving peer reports.
