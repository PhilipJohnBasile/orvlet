# Agent working set: Keep and Undo per file (row 2704)

The files an agent edited appear in one working set where each file can be marked reviewed
(**Keep**) or have that file's agent changes reverted (**Undo**) inline in the editor. The
decisions survive restarting the app.

## Pieces

- **Recording.** `packages/ui/src/file-editor/useAgentEditFlowTracking.ts` already turns the
  finished tool calls of a running task into the text before and after each file edit. Every such
  edit is also recorded in `useAgentWorkingSetStore`
  (`packages/ui/src/file-editor/agentWorkingSet.ts`): the absolute path, the project-relative path,
  the text before the agent's first unresolved edit, and the text the agent last left. Files outside
  the project and files over 256 KiB are not listed (their two texts would not fit the storage
  budget). The list holds at most 50 files.
- **The list.** `AgentWorkingSetPanel` (`packages/ui/src/file-editor/AgentWorkingSetPanel.tsx`) is
  rendered in the file editor above the edit-flow panel. It shows every working-set file with its
  status (**Waiting for you**, **Kept**, **Undone**) and per-file **Keep**, **Undo** and remove
  controls. It reads no repository and needs no agent turn of its own.
- **Keep** marks that file reviewed. A later agent edit of the same file clears the decision, so
  the file needs review again.
- **Undo** reads the file from the workspace, refuses when its text no longer equals the text the
  agent left (newer work would be lost), and otherwise writes the text from before the agent's
  first unresolved edit with the version it just read. The decision is stored only after the write
  succeeds. For the file open in the editor, the review is cleared and the editor reloads the
  reverted text.
- **Persistence.** Decisions, the before/after texts and the order are saved in browser storage
  under `orvlet-agent-working-set:<workspaceIdentity?.trim() || workspacePath>`, one entry per
  workspace. Reading validates every entry and drops a malformed file whole; it never partially
  restores one. A mutation reads the saved copy first, so it cannot overwrite decisions from an
  earlier run.

## Verification

- `packages/ui/test/agentWorkingSet.row2704.test.tsx`: strict parsing, first-before retention, a new
  edit clearing the decision, Keep/Undo persistence, hydration next to newer in-memory entries, and
  removal.
- `tests/fixtures/working-set-keep-undo.row2704.mjs` (real Electron, disposable profile, scripted
  loopback model): a task writes two files, both appear in the working set, **Keep** on one and
  **Undo** on the other are proved on disk, then the app quits and relaunches on the same profile
  and the working set still shows Kept and Undone with the reverted file still reverted.
