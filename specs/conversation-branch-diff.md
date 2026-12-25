# Conversation branches and branch diff

## Goal

A task's conversation branches are its forks (`forkAssistant`, "Fork from here",
`specs/conversation-actions.md`) and the task it was forked from. The user sees them in the
Checkpoints dialog under their names (the task titles, renamed like any task) and compares any of
them with the open task side by side: the shared history up to the fork point collapsed, then each
branch's turns next to each other. Everything is read from the persisted sessions; nothing is sent
to a model.

Design reference: Msty's branch explorer. No code was copied.

## Branches (Checkpoints dialog)

- The checkpoint tree (`v4/conversation/checkpoints`, `specs/checkpoints.md`) already lists the
  task's forks (`kind: "fork"`, session id, title, time) and the task it was forked from
  (`forkedFrom`). A fork entry's details and the forked-from line gain **Compare with this task**.
- A branch's name is its task title; renaming the task renames the branch everywhere.

## Branch diff dialog

- **Compare with this task** opens "Compare branches: <this title> ↔ <other title>". Both
  conversations are read through `IOrvletAgentService.readSessionMessages` (the active branch of
  each persisted session, from the workspace's own agent; remote workspaces ask their agent).
- Each conversation becomes a list of entries in order: the user's prompts, the assistant's
  visible answer text (text parts joined; reasoning left out), and one line per tool call
  (`Tool <name>: <status>`). Messages the transcript hides (fork notices, model-only reminders,
  synthetic notices) and ignored parts are left out.
- The two lists are aligned with a longest-common-subsequence match on (role, text). The common
  start and end are matched first without a table; only the differing middle is aligned, in one
  flat table, and only when it has at most 250,000 cells (entries left × entries right). A longer
  middle is shown unmatched (left entries against right entries) with a note that the branches
  differ in too many entries to match them up, so the window never freezes. The view shows:
  - the shared entries before the first difference as one collapsed line "N shared entries (up to
    the fork point)", expandable;
  - then, side by side, entries only in this task (left) and only in the other (right), paired
    row by row, with shared entries between divergent runs shown across both columns;
  - a summary: shared entries, entries only on the left, only on the right.
- Long entries are clamped to 12 lines with **Show more**. A failed read shows the error with
  **Retry**. The dialog changes nothing.

## Verification

- `packages/ui/test/branchDiffModel.test.ts`: entry extraction (hidden and synthetic messages,
  reasoning and ignored parts, tool lines), the alignment (shared prefix, divergent runs, pairing,
  counts) and the rendered dialog body.
- `apps/orvlet-cli/packages/bootstrap/test/v4-branch-diff.test.ts`: two turns in the real protocol
  agent with a scripted model on 127.0.0.1, `forkAssistant` on the first answer, one more turn in
  the fork; `session/messages` of both sessions through the diff model gives the first turn as
  shared and the second turns as divergent.
