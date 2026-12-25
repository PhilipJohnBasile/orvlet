# Per-change review of agent edits in the file editor

Ledger row 1686. Supplements `specs/editor-edit-flow-agent-edits.md` (how agent tool calls on
project files are observed) and `specs/file-editor.md`. Local projects only; the VS Code companion
is not covered.

## Behavior

When a running task or subagent of the project edits a file that is open in Orvlet's file editor
(a successful tool call that reports a file diff), the editor shows each changed region ("hunk")
inline: the removed lines struck through above the added lines, which are highlighted, and a header
"Agent change N of M" with **Accept** and **Reject**. A status row above the editor says how many
agent changes are pending and offers **Undo** and **Done**.

- **Accept** keeps the agent's lines; the hunk is no longer pending. Nothing is written.
- **Reject** puts back the lines the hunk replaced, in that hunk only, and writes the file through
  the editor's `IFileService.writeWorkspaceTextFile` with the version the editor holds; a file that
  changed meanwhile conflicts and nothing is written. The editor then reloads the file.
- **Undo** reverts the last decision: an accept becomes pending again; a reject writes the text from
  before the reject back (only when the file is still exactly as the reject left it).
- **Done** ends the review; the file stays as it is.
- Unresolved hunks stay across agent turns: a later agent edit of the same file keeps the review's
  base, so earlier pending hunks and new ones are shown together.
- While the editor has unsaved changes, the controls are disabled and the row says "Save or revert
  your changes to review the agent's edits."; the hunks are hidden while the text differs from disk.

## State and ownership

- **Owner:** `useAgentHunkReviewStore` (renderer, this window, memory only), one entry per open file
  keyed by the draft key (`workspaceIdentity?.trim() || workspacePath` plus the path): `base` (the
  file before the unresolved agent edits, with accepted hunks folded in), `agentText` (the file as
  the agent, or this review's own reject and undo writes, last left it), the decision stack, an
  `external` marker and a busy flag. Hunks are computed from `base` and `agentText` (a line diff),
  never stored.
- **Start:** the agent edit observer (`useAgentEditFlowTracking`) reads the open file after the call
  and reverse-applies the reported diffs that were not handed to a review yet (exact matches only,
  `reverseApplyAgentDiffs`). An existing review keeps its base and takes the new text. A diff that
  does not reverse-apply exactly starts no review (the base is never guessed).
- **Event order:** tool call observed → file read → store updated → a clean editor reloads to the
  agent's text → hunks drawn. A reject records its new text in the store before the reload so the
  reload is not taken for an outside change.
- **External change:** while a review is active the editor watches the file's folder (local
  workspaces, `IFileWatcherService`); when the text on disk differs from `agentText` for more than 1.5 s (the
  agent's call may still be being observed), the review marks the file as changed outside: the
  inline controls are removed and the row offers **Reload from disk** (the review continues against
  the file as it is now; earlier decisions can no longer be undone) and **Keep agent version**
  (writes the agent's text back with a version check).
- The review ends by itself when nothing is pending and there is nothing to undo.

## Verification

- `packages/ui/test/agentHunkReview.row1686.test.ts`: hunk computation (insertions, deletions,
  replacements, several hunks, files without a trailing newline), accept and reject of one hunk
  leaving the others, the store (new review from the prior text, base kept across a second agent
  edit, accept/undo, reject/undo bookkeeping, external marking and adoption, automatic end), and the
  controller's reject, undo and keep-agent-version writes through a file-service double with version
  conflicts writing nothing.
- Real app (isolated profile): a scripted agent edit to an open file shows two inline hunks;
  rejecting one restores only it on disk; undo restores the decision; an outside edit shows the
  reload choice; unresolved hunks remain after the next agent turn.
