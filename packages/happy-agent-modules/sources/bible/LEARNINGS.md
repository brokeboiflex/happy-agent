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
