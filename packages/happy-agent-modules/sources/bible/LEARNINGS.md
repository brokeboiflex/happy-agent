# Bible learnings

## The Bible is a git repository, and its rules live inside it

The owner asked for one knowledge base shared by every agent on every device and proposed a git
repository connected to the app as "the bible", with rules for how it is managed. The module
therefore syncs one repository and tells agents to follow its `RULES.md`. Layout, naming, and how
to sort what arrives are prompt, not code: the person edits `RULES.md` and every agent follows the
new version on its next read. The daemon writes a default `RULES.md` only into an empty repository.

## The owner chose the remote, the size cap, and how conflicts end

On 2026-12-01 the owner chose a private GitHub repository, reached with each computer's own git
sign-in; a 50 MB cap, with bigger files left where they are and a note in the Bible pointing at
them; and an agent that merges a conflict as soon as it happens, rather than keeping both copies
or letting the last write win. GitHub refuses files over 100 MiB without Git LFS, so a bigger file
committed once would block every later push; the cap keeps that from happening and matches the
daemon's own file-route limit.

## A merge is an ordinary task, created once per conflict

The merging agent must be visible and steerable like any other work, and a conflict found again
after a restart must not start a second model run. The task's ID is derived from the two
conflicting commits, so creating it again returns the existing one. It runs on the default model
with full access because it runs git and edits a folder outside its own task folder.

## The merge is durable, and a run that stops short is undone

The merge used to live only in memory. A restart in the middle of one reported `merging` with no
task, and a run that stopped half way, such as a real model refused by its provider for want of
credit, left the rebase in the folder and the Bible `merging` forever, because nothing ever looked
at it again. The merge is now a row of the module's own table. The task agent's activation and
settlement hooks mark it `working` and `stopped` inside the transactions that start and settle its
runs, so a restart finds both. A pass that finds it stopped short undoes the rebase, keeping this
copy's commits, and reports `failed` with the run's reason. The owner wants one model run per
conflict and no runaway spend, so the Bible asks the same task once more, at the next fetch rather
than on the change its own undoing set off, and never a third time; after that the error tells the
person to ask the task, which starts a run of theirs.

## The merge prompt forbids invented facts

A real model asked to keep both sides wrote "Loft (was Attic; also Attic-5G for 5G band)": both
names survived, but "5G band" was on neither side. The prompt now says to keep every fact from
both sides as each wrote it and to add nothing that neither side wrote.

## A merge request is large on Chat Completions models

The first real-model merge, on an `openai_compatible` model, sent about 120,000 input tokens per
request. Almost all of it was the ordinary task tool array, and over half of that was
`run_workflow`: its `args` schema is a union unrolled to eight levels, whose dictionary values
Chat Completions sent verbatim, about 223 KB, while every other wire drops open dictionaries'
value schemas and sends about 8.5 KB. The merge task stays an ordinary task with the ordinary
tools; the fix is in `happy-providers`, whose Chat Completions path now compacts dictionaries the
same way. This fork builds `happy-providers` from the workspace, so the fix ships with its next
build.

## A pass that changed nothing says nothing

The repository is fetched every minute on every computer. Publishing `bible.updated` for each of
those passes would fill every client's journal with identical statuses, so the status changes,
and is published, only when one of its fields does.

## The merging agent pushes with git itself

A test showed the other computer waiting for its minute's fetch after a merge, because the agent's
push sent no hint. A pass that finds the merge landed now tells every peer, as its own push does.

## A big file leaves a note behind

The owner's rule is that a file over 50 MB stays where it is and the Bible gets a note linking to
it. Telling agents was not enough: a person dropping a video into the folder has no agent writing
the note. The module now writes `<file>.md` beside such a file once, with its size, the computer,
and a `file://` link, and commits it with the rest.

## Only a conflict is an agent's to merge

The first version handed every failed rebase to a merging agent. On a computer without a git
identity the rebase failed for that reason alone, which would have started a model run with nothing
to merge. The rebase now carries the fallback identity commits use, and a failure that leaves no
unmerged file is reported as `failed` instead.

## Folder files from the operating system never sync

Finder writes `.DS_Store` into every folder a person opens, and it differs on every Mac; committed,
it would conflict between computers and start merges no one asked for. Each clone excludes it,
`Thumbs.db`, and `desktop.ini` in its own `.git/info/exclude`, leaving the repository's own
`.gitignore` to the person.

Git and the person both write that exclude file, and every pass read it with a plain `readFile`
and wrote it back. A FIFO there held the pass forever, so the Bible stopped syncing and the daemon's
shutdown, which waits for the running pass, never finished. It is now read without blocking, and
left as it is unless it is a regular UTF-8 file within 1 MB: rewriting anything else would wait on
it again, or replace bytes the person wrote.
