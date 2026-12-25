# Edit flow: agent edits to files that are not open

Supplement to `specs/editor-edit-flow.md` and `specs/editor-edit-flow-external-file-changes-v153.md`.
Local projects only.

## Behavior

While a file editor of a local project is mounted in this window, a successful agent tool call of a
running task or subagent of that project that reports a file diff (`output.display.kind` `file_diff` or
`file_diffs`: Edit, Write, ApplyPatch and the other editing tools) is tracked as an edit of each file it
names, whether or not that file is open in an editor. The panel then shows it like a manual save
("You changed N files"), and the existing synthesis, consent and **Continue with agent** rules apply.

## Prior text (the bounded source)

No workspace snapshot exists, so the base of a file first seen through an agent call is rebuilt from the
reported diff: after the call the file is reread through `IFileService.readWorkspaceTextFile`, and the
reported hunks are reverse-applied to that text, newest call first (`reverseApplyAgentDiffs`, pure).
Every hunk must match the text exactly. When it does not (a later edit by someone else, a hunk the
display layer shortened, a rename), nothing is recorded; the tracker never guesses a base. A file that
is already tracked keeps its base and only takes the new latest text. A file created by the call has
the empty base.

## Rules

- Single owner: `useEditFlowStore` through `recordCheckedEdit` (the Local Host path check, secret-name
  refusal, size and 10-file bounds, 5-project bound, per-workspace ordering). The observer
  (`useAgentEditFlowTracking`) keeps no copy of tracked text; it keeps only the call ids it already
  handled and the bounded (20 per file) reported hunks since it started.
- Only calls that ended after the tracker started are tracked. Calls from before the editor was
  mounted, and tasks that ended before it was, are not discovered.
- A file that has an open editor draft is left to that editor's watcher (v153 supplement), so one
  disk change is not recorded twice. Two mounted editors of one project handle each call once.
- Remote workspaces are not tracked (unchanged). Unsaved typing is not tracked: tracking is per
  completed save or completed tool call, observed within about 250 ms, not per keystroke.
- Nothing is sent to a model by this observer; synthesis stays with the edit-flow controller.
- No retries; a read, check or reverse-apply failure leaves the tracker unchanged.

## Verification

`packages/ui/test/agentEditFlowTracking.row1245.test.tsx` (run with
`pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test <file>`; the `--tsconfig` flag is required
for the `@/` alias): hunk collection, reverse application (modified, created, mismatch, truncated,
stale), and the mounted hook recording a file that is not open with its rebuilt base while a
secret-named file is never sent to the Host check.
