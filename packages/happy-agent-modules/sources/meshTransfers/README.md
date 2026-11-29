# Mesh transfers

`MeshTransfersModule` moves files and folders between the nodes of a mesh. It rides the
procedures of the Mesh module and opens no listener: a second listener would mean another
firewall prompt on every machine, and only one node of a pair listens anyway. The wire contract
is "File transfers" in [`API_P2P.md`](../../../happy-agent/API_P2P.md); the client contract is
"Mesh file transfers" in [`API.md`](../../../happy-agent/API.md).

```text
   node that writes ("incoming")                      node that serves ("outgoing")
   +--------------------------+  transfer.manifest   +--------------------------+
   | durable run: receive     | -------------------> | policy, listing (cached) |
   |  window of 4 reads/peer  |  transfer.read  x4   | read one range           |
   |  .part file + SHA-256    | -------------------> |                          |
   |  rename when it matches  |  transfer.hash       | hash, kept across waits  |
   +--------------------------+ -------------------> +--------------------------+
                ^                                         | durable run: follow
                |  transfer.offer (a send starts here)    |  transfer.status (long poll)
                +-----------------------------------------+  transfer.files at the end

   registry rows + file rows (SQLite) on both nodes, same transfer ID
   GET /v0/mesh/transfers, .../files, .../cancel, mesh.transfer.updated   <- ApiModule
   send_to_node, fetch_from_node, check_transfer, cancel_transfer         <- agents
```

It takes Config (the transfer roots, the inbox, the private folders), Mesh (procedures, node
state), and Durable Functions (every transfer is one durable run).

## From another module

```ts
const started = await transfers.send(ctx, { nodeId: "pc", path: "/Users/steve/game/out.png" });
const done = await transfers.wait(ctx, started.id);
if (done?.state === "completed") use(done.destination); // where it is on the other node
const { files } = await transfers.files(started.id); // per file: destination, size, sha256
```

`send` and `fetch` take `{ nodeId, path, destination?, ifExists? }` and return the record at once,
`queued`. `path` is on this node for `send` and on the other node for `fetch`: absolute, or
beginning with `~/` for the home directory of the node it is on. `destination` is the folder to
put the item in on the node that writes it; the item keeps its name. Without one it goes to that
node's inbox for the sending node, which Config owns: `<public folder>/Inbox/<node ID>/`.
`wait(ctx, id, { timeoutMs })` resolves with the record when it has ended, or as it stands at the
deadline or when the caller's context ends; the transfer goes on either way. `get`, `list`,
`files(id, offset)`, `cancel(ctx, id)`, and `onUpdated(listener)` are the rest. `send` rejects with
a `TransferRefusal` when this node's own policy keeps the path from its peers; every later
failure is the record ending `failed` with a sentence in `error`.

## How a transfer runs

The node that writes the files drives it, in a durable run that survives restarts. It lists the
source, settles the destination, and then fetches up to four files at a time. Each file is asked
for in ranges of 90 KiB, which base64 and the envelope keep inside one 128 KiB frame. Across all
transfers with one peer at most four reads are unanswered, so four answers fill less than half of
a session's 1 MiB send buffer and messages are never crowded out. Ranges are written in order into
`<name>.<transferId>.part` beside the destination while a SHA-256 is computed over them; the file
gets its name only when that hash equals the source's. The source's modification time and
permission bits are kept where the platform has them.

A send is the same transfer started from the other end: the sending node records it and asks the
other to fetch (`transfer.offer`). The node a transfer comes from follows the writing node's
record by long poll and copies the file list when it ends, so both registries show the same
transfer under one ID, including one a peer began by fetching.

When the session closes, or either daemon restarts, the run waits and takes up again. A file that
was partly written is kept as far as the source confirms it: the node hashes the whole 90 KiB
ranges its `.part` file holds, asks the source for the hash of the same bytes, and continues from
there when they agree or from the start when they do not. Bytes kept this way count from the
moment the run resumes, so progress never falls back.

Every read names the size and modification time the listing gave. A file that no longer has them
answers `changed`; that file fails and the rest of the transfer goes on. A transfer in which some
files failed ends `failed` with the others in place.

## What is already there

`ifExists` decides, and nothing is ever replaced without being asked to:

- `fail`, the default: everything already in place is compared first, and if any file differs the
  transfer fails before writing anything.
- `overwrite`: files that differ are replaced by rename; other files in a destination folder stay.
- `rename`: the item is written beside what is there as `name (2)`, `name (3)`, and so on.

A file that is already identical, by size and SHA-256, is left alone and reported as `unchanged`
under all three. That makes repeating a transfer harmless, which is what an agent retrying after
a failure does. The local file tools refuse to clobber a file they have not read, so `fail` is the
default an agent expects.

## What a node shares

A handler that serves files answers outside every agent's permission checks, so the module bounds
it in one place, `impl/transferPolicy.ts`, on both what it serves and where it writes:

- only below a root: `[mesh] transfer_roots` in the machine `happy.toml`, the home directory when
  unset, and always the inbox;
- never inside a denied location: this installation's private folder and settings folder, and the
  fixed list in `defaultTransferDeniedLocations` of key stores, sign-ins, keychains and vaults, and
  browser profiles for macOS, Windows, and Linux.

A path is judged after every link is resolved, a denied location wins over a root that contains
it, and a refusal names the rule. Links and special files inside a folder are left out rather
than followed, and so is a denied location inside it. `policy()` returns the lists in force.

## Names on the receiving platform

Paths travel as POSIX relative paths. The receiving node refuses anything that could leave the
destination and makes merely illegal names legal, by the rules in `impl/transferPaths.ts`; the
"File transfers" section of `API_P2P.md` lists them. Where two entries would take one place, on a
volume that folds letter case or after names were made legal, the first keeps it and each later
one fails with the reason. Folders are created one level at a time and a link is never written
through.

## Files

- `MeshTransfersModule.ts` — the registry, the durable run of each transfer, and the handlers.
- `MeshTransfer.ts` — the record and file schemas and the procedure definitions.
- `impl/` — path rules, the policy, the read window, and the file system work of each side.
- `persistence/` — the two tables.
- `tools/` — the four agent tools.
