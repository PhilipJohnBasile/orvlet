# Merge conflicts: review, resolve and hand to the agent

## Goal

When a merge, rebase, cherry-pick or revert stops on conflicts, the user can see every conflicted
file in the Git pane, resolve each conflict hunk by hunk or by editing the file, or ask the task's
agent to resolve them. Orvlet never stages, commits, continues or aborts the operation on its own:
the user confirms marking a file resolved, and continuing the operation stays a Git command the user
runs.

## Ownership

- **The Host owns Git.** Every read and write goes through `IGitService` on the Host that owns the
  workspace (`packages/services/src/git/conflictService.ts`), routed by workspace identity like the
  other Git pane operations. The renderer never parses the index or writes the file itself.
- **The file on disk is the only state.** The conflict view keeps no copy of resolved hunks: after
  each action it reloads the file from the Host. A second window or the agent editing the same file
  is detected by the content fingerprint (below), never merged.
- **The agent never sees a new write path.** The agent reads conflicts through the read-only
  `ResolveConflicts` tool and changes files with its ordinary edit tools (Edit, Write, ApplyPatch,
  HashlineEdit), which keep their permissions, secret-file checks and checkpoints.

## Conflict markers

Parsing is pure and shared by the Host, the UI and the agent (`packages/shared/src/git-conflicts.ts`):

```text
<<<<<<< HEAD            ours: the checked-out side
current lines
||||||| base            optional (merge.conflictStyle=diff3 or zdiff3)
base lines
=======
incoming lines
>>>>>>> feature         theirs: the side being merged, replayed or picked
```

- A marker is exactly seven marker characters at the start of a line, followed by the end of the
  line or a space and a label. `conflict-marker-size` other than 7 is not supported; such a file is
  shown without hunks and can still be edited manually.
- A start marker without its separator and end marker, or markers in the wrong order, make the file
  **malformed**: it shows no hunk actions, only manual editing, and the agent tool reports it.
- CRLF files keep their line endings: a replacement uses the file's dominant line ending.
- **Base.** When the markers carry no base section, the Host and the agent tool compute the base of
  each hunk from the index stages: `git merge-file -p --diff3 --object-id <ours> <base> <theirs>`
  (stages 2, 1 and 3 from `git ls-files -u`) produces the diff3 merge in memory, and each working-file
  hunk takes the base of the diff3 hunk with the same ours and theirs text, in order, labeled
  "common ancestor" (the diff3 labels are object ids). When no stage 1
  exists (both sides added the file) or Git cannot run the command, the base is shown as
  unavailable. Nothing is written to disk for this.
- During a **rebase**, "ours" is the branch being rebased onto and "theirs" is the commit being
  replayed; the view labels the sides with the marker labels and says so.

## Host operations (IGitService)

| Method | Effect |
| --- | --- |
| `getConflictState({ workspacePath })` | The operation in progress (`merge`, `rebase`, `cherry-pick`, `revert` or `null`, read from `MERGE_HEAD`, `rebase-merge/`, `rebase-apply/`, `CHERRY_PICK_HEAD`, `REVERT_HEAD` in the Git directory) and the conflicted paths (`git ls-files -u`, workspace-scoped). Read-only. |
| `getConflictFile({ workspacePath, path })` | The file's text, its fingerprint (SHA-256 of the content), the parsed hunks with ours, theirs and base, the marker labels, and whether the file is malformed, binary, too large (over 2 MiB) or missing on disk (a modify/delete conflict). Read-only. |
| `resolveConflictHunks({ workspacePath, path, expectedFingerprint, choices })` | Replaces the named hunks with `ours`, `theirs` or `both` (ours followed by theirs) and writes the file. |
| `saveConflictFile({ workspacePath, path, expectedFingerprint, content })` | Manual edit: writes the given content. |
| `markConflictResolved({ workspacePath, path, confirmed: true, allowMarkers? })` | `git add -A -- <path>` (so a deleted side is recorded too). |

- Every write compares `expectedFingerprint` with the file on disk first; a mismatch fails with
  `stale` ("The file changed after it was loaded. Review it again.") and writes nothing. The write
  is atomic (temporary file and rename in the same folder) and keeps the file mode.
- Paths are normalized inside the repository (`normalizeInputPath`); a path outside it, or a path
  that is not currently conflicted, is refused. `resolveConflictHunks` refuses a malformed file.
- `markConflictResolved` requires `confirmed: true`; the Host refuses without it. When the file
  still contains a conflict marker it refuses with `markers-present` unless `allowMarkers: true`.
- No method commits, continues, skips or aborts the operation. None runs a network command.

## Git pane

- **Banner.** When the Unstaged source has conflicted files, a banner above the list names the
  operation ("Merge in progress", "Rebase in progress", …, or "Unresolved conflicts" when none is
  recorded) and the number of conflicted files, with **Ask the agent to resolve** and the note
  "Orvlet never commits or continues the merge for you. Run `git merge --continue` (or the
  matching command) yourself when you are done." The banner refreshes with the pane.
- **Conflict view.** Expanding a conflicted file shows the conflict view instead of a diff: for each
  hunk "Conflict N of M · line L", the Current (ours), Base (when available) and Incoming (theirs)
  blocks with their labels, and **Accept current**, **Accept incoming** and **Accept both**. **Edit
  manually** opens the whole file in a text area with **Save** and **Cancel**. **Mark as resolved**
  asks first: "Mark <file> as resolved? Orvlet stages the file (git add). It does not commit or
  continue the merge." When markers remain the dialog says so and the confirm button reads "Stage
  with markers".
- A malformed, binary, too large or deleted-side file shows why hunk actions are unavailable, with
  manual editing when the file is text and Mark as resolved.
- The stage/unstage and hunk actions of an ordinary change do not apply to a conflicted file; its
  context menu keeps the copy and reveal actions.

## Syntax-aware conflict analysis

For a text file whose type has a bundled Tree-sitter grammar (JavaScript, TypeScript, TSX, HTML,
CSS, JSON, Python; `treeSitterLanguageForFileName`), each hunk card also shows a syntax line. It is
advisory: it never chooses, writes or stages anything.

- **Parsing.** The view builds resolved texts in memory (`packages/ui/src/GitPane/conflictSyntax.ts`):
  every hunk as current, every hunk as incoming, every hunk as base (when every base is known), and
  for each hunk its "incoming" and "both" resolutions with the other hunks kept as current. The
  window's shared Tree-sitter worker parses them (`analyze` request, runtime-validated like the
  editor's messages; at most 20 hunks, 64 texts and 512 KiB per file) and returns, per text, the
  number and rows of syntax errors and missing tokens, and per hunk the innermost declarations the
  hunk's rows touch (function, class, method, variable, interface, type, enum, JSON key, CSS rule,
  HTML element), each with its enclosing path, e.g. "class Greeter › method greet"
  (`treeSitterSyntaxOutline.ts`). Nothing leaves the renderer and nothing runs on the Host.
- **Classification.** In order: the sides differ only in whitespace ("same change"); one side kept
  the base ("only the current/incoming side changed this code"); both sides touch the same
  declaration ("Both sides change function greet"); the sides touch different declarations (and,
  when the "both" resolution parses, "Accept both keeps both and parses"); or the conflict is
  outside any declaration.
- **Resolution preview.** For Accept current, Accept incoming and Accept both the line reads
  "parses" or "N syntax errors (line L)" — errors beyond those of keeping every hunk as current —
  and opens a preview of the resolved lines with three lines of context. The file is written only
  by the Accept buttons (above).
- Other file types, files over 512 KiB and malformed files show no syntax line (a short reason
  instead). A worker failure shows "Syntax analysis unavailable" and leaves the view usable.

## Ask the agent to resolve

- The button is enabled when a task is open in the workspace (the pane's `taskId`). It sends one
  steer to that task through the task's workspace connection, like a diff comment
  (`packages/ui/src/lib/conflictResolutionPrompt.ts`): the operation, the conflicted files (at most
  50 listed) and the instruction to call `ResolveConflicts`, edit each file so no conflict marker
  remains, explain the choices, and not stage, commit, continue or abort anything. Without a task
  the button is disabled with "Open a task in this workspace to ask the agent."
- The agent's edits go through the normal Edit approvals of the task's permission mode.

## ResolveConflicts tool (agent)

`ResolveConflicts({ path? })` lists the conflicts of the task's workspace, or of one file.

- **Read-only.** Low risk, no approval, allowed in plan mode, like Grep. It runs only read-only Git
  commands (`git rev-parse`, `git ls-files -u`, `git merge-file -p` which writes to standard output)
  through the execution port with `--no-optional-locks`, inside the command sandbox in read-only
  mode without network when the sandbox is enforced. It never stages, commits or continues.
- The result names the operation, then for each conflicted file (at most 20 files, 50 hunks per
  file, 200 lines per side, larger parts are cut with a note) each hunk with its line range, the
  labels and the base, ours and theirs text. A malformed, binary or deleted-side file is named with
  the reason.
- Files that may contain secrets (`specs/tool-approvals.md`) are listed by name only ("left out:
  may contain secrets; Read it to ask the user"). A `path` that names such a file asks like Read.
- It is registered for every session with a file-system and execution port and offered with the
  Full prompt profile; Compact and Minimal keep their fixed lists. The Reviewer profile keeps it
  (it is read-only).
- The tool result ends with: "Edit the files to remove every conflict marker. Do not stage, commit,
  continue or abort; the user marks files resolved."

## Verification

- `packages/services/test/gitConflicts.test.ts`: parsing (two-way, diff3, CRLF, labels, malformed
  orders), choices (ours, theirs, both), base attachment from a diff3 merge; and a real repository in a merge conflict (and a
  rebase conflict): state, hunks with base from the index, stale fingerprint, resolve, manual save,
  mark resolved refusing without confirmation and with markers, no commit or continue happens.
- `apps/orvlet-cli/packages/core/test/resolve-conflicts.test.ts`: the tool on a real conflicted
  repository (read-only: the index and HEAD are unchanged), secret files by name only, limits.
- `packages/ui/test/conflictResolutionPrompt.test.ts`: the steer text.
- `packages/ui/test/conflictSyntax.test.ts`: a real diff3 merge conflict read by the Host's conflict
  reader, parsed with the bundled grammars: same-declaration and different-declaration hunks, a
  "both" resolution that does not parse, one that does, the preview, the worker request/response
  validation, and Python/JSON outlines.
- Observed in one isolated Electron instance with a scratch repository in a conflicted merge and a
  scripted OpenAI-compatible model on 127.0.0.1: banner, conflict view, accept a hunk, ask the
  agent, the agent's Edit, mark resolved after confirmation.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. Conflict reads run at `read`; the confirmed "mark resolved" `git add` is `user-action`. The agent's read-only conflict tool runs its Git at `read`.
