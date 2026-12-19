# Bible

`BibleModule` keeps the person's knowledge base: one git repository that every node clones into
`<public Happy folder>/Bible` (`~/Happy/Bible` on macOS) and keeps in sync, so a note or file saved
on any device reaches every agent on every computer. The client contract is "Bible" in
[`API.md`](../../../happy-agent/API.md); the peer hint is "Bible" in
[`API_P2P.md`](../../../happy-agent/API_P2P.md).

```text
  file written (agent, app, phone)          peer pushed                    every minute
        |  fs.watch, 2 s settle                 |  bible.changed hint          |
        +--------------- local pass ------------+-------- full pass -----------+
                              |
       clone if the folder is absent or empty; refuse anything else
       commit everything except files over 50 MB (listed in `skipped`, a note beside each)
       fetch -> fast-forward, or rebase own commits onto the repository
            rebase conflicts -> abort, task "Merge Bible changes" (one per pair of commits)
            its run ends short -> undo the rebase, ask once more at the next fetch, then `failed`
            any other rebase failure -> abort, `failed`
       push -> tell every online peer `bible.changed`
```

It takes Config (the repository URL, the folder, the default model), Git (the `git` program with
the machine's own sign-in), Mesh (the hint, both ways), Tasks (the merge), and Durable Functions
(the minute's fetch, one worker per daemon).

## What agents are told

When a repository is connected, every agent's instructions say where the Bible is, that it is a
plain folder read with the agent's own file and shell tools and not a Surface or vault, to look
there whenever the person mentions the Bible or something they saved before, to read its
`RULES.md` before writing there, to write files directly instead of running git, and that files
over 50 MB are not synced. A Surface or vault is a different feature with tools of its own; an
agent once took a question about the Bible to them, found nothing, and said none was connected. The text depends only
on the folder, so it does not change between turns. How the Bible is organized is `RULES.md`'s
business: the module writes the default from `impl/bibleRules.ts` once, into a repository that
is empty when it first connects, and never again.

## Passes

One pass runs at a time; requests during a pass coalesce into one more. A `local` pass, from the
watcher or a write through the API, asks the repository nothing when there was nothing to commit
and nothing is owed. A `full` pass, from the minute's tick, a peer's hint, or connecting, always
fetches. A push the repository refused because it moved on is tried again five seconds later.

## Big files

A file over 50 MB stays where it is, out of the repository, and is listed in `skipped`. Beside it
the module writes `<file>.md` once, saying what the file is, how big, which computer has it, and a
link to its path there; that note is committed and reaches every computer. A note already at that
path is left alone. GitHub blocks files over 100 MiB unless they are in Git LFS, so a bigger file committed
once would block every later push.

## Failures

A clone, fetch, or push that fails sets `failed` with git's own reason, and the next change or
the minute's fetch tries again; commits made meanwhile are pushed then. When git's words say the
host wanted a sign-in (no credential helper, a refused one, or GitHub's "Repository not found"),
the error also says to sign git in. Git runs with terminal prompts off, so a missing sign-in fails
instead of waiting for an answer nobody gives.

Each clone excludes `.DS_Store`, `Thumbs.db`, and `desktop.ini` in `.git/info/exclude`: they
differ on every computer and would otherwise conflict on their own. An exclude file that is not a
regular UTF-8 file within 1 MB, such as a FIFO, is left as it is (`impl/excludeSystemFiles.ts`).

## Conflicts

A rebase that stops on a conflict is aborted, leaving this copy's commits as they were, and a task
named "Merge Bible changes" starts on the default model with full access. Rebasing writes commits,
so it carries the same identity committing does. Its ID is derived from the two commits, so the
same conflict found again, also after a restart, is the same task. Its prompt asks the agent to
keep every fact from both sides and to add none of its own.

The merge is kept in the module's table (`persistence/bibleMerges.ts`), so a restart finds it:

```text
working  --run ends-->  stopped  --merge landed-->  (row deleted)
                           |
                           +--rebase left half done, or nothing done--> undo it, keep the commits
                                 first run:  retry  --next fetch-->  working (asked once more)
                                 second run: failed --a person asks the task--> working
```

`working` and `stopped` are written by the task agent's own activation and settlement hooks,
inside the transactions that start and settle its runs. While a merge is `working`, passes leave
the folder alone and report `merging` with the task's ID. A pass that finds it `stopped` undoes a
rebase, merge, or cherry-pick left in progress and reports `failed` with the run's reason. The
retry waits for a full pass (the minute's fetch, a peer's hint, or connecting), not for the local
pass that undoing the rebase itself sets off. The Bible asks one pair of commits for two runs at
most; after that only a person's message to the task starts another. A run that left this copy on
another commit ends that conflict, and one found from there is a new task. Once the repository's
commit is part of this copy, the merge is over and every peer is told.

## Files

- `BibleModule.ts` — passes, clone, commit, sync, merge, watcher, hints, and the status.
- `Bible.ts` — the status schema and the `bible.changed` procedure.
- `impl/bibleRules.ts` — the `RULES.md` a new Bible starts with.
- `persistence/bibleMerges.ts` — the merge table, `happy_agent_bible_merges`: one row per conflict
  handed to a task, keyed by the task, with both commits, its state, and how many runs it asked.
