/**
 * The `RULES.md` a new, empty Bible starts with. It is the person's from then on: agents follow
 * whatever the file says now, and the daemon never writes it again.
 */
export const DEFAULT_BIBLE_RULES = `# Rules of the Bible

This repository is the Bible: the knowledge base every agent shares across all of this
person's computers. Hermit Agent keeps it in sync. These rules say how it is kept; the person
may change them at any time, and every agent follows the current version.

## What belongs here

- Facts, decisions, preferences, how-tos, and references the person wants every agent to know.
- Files the person saves from any device: documents, images, exports.
- No secrets: no passwords, tokens, keys, or recovery codes.
- No file over 50 MB. It is not synced. Leave a big file where it is and write a short note
  here saying what it is, which computer has it, and its path.

## Layout

- \`notes/\` — Markdown notes, one topic per file, named in lower-case kebab-case, such as
  \`notes/home-network.md\`.
- \`files/\` — saved files, in one folder per topic.
- \`inbox/\` — whatever was saved quickly, from the phone or by an agent, and not sorted yet.
  When you work here and it is obvious where an inbox item belongs, move it there.

## Writing

- Before starting a note, look for one on the same topic and extend it instead.
- Begin every note with a \`# Title\` and one line saying what it covers.
- Correct a fact where it stands rather than appending a contradiction. When something
  changed, say what changed and when (YYYY-MM-DD).
- Edit only what you need in a note another agent or device wrote; never rewrite it wholesale.
- Every change is committed and synced within seconds. Do not run git here yourself unless
  you were asked to merge a conflict.

## Conflicts

When two computers changed the same lines, an agent is asked to merge them. Keep what both
sides meant and never drop one side's information. When they truly contradict, keep the newer
statement and note the older one under it with its date.
`;
