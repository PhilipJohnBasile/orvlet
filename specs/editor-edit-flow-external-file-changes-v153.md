# Edit flow: external changes to the open editor file

This supplement defines the local-only extension to `specs/editor-edit-flow.md`. It records disk changes
made by another local editor or an agent when the changed file is open in Orvlet's file editor. The
existing renderer `useEditFlowStore` remains the single owner of tracked edits and synthesis revisions;
the file editor draft remains the source of the last text saved or loaded by this editor.

## Scope and ownership

- Watch only the parent directory of the currently mounted local file editor. Do not recursively scan
the workspace, read files that the user has not opened, or create a second snapshot store.
- Use the existing `IFileWatcherService`, `IFileService.readWorkspaceTextFile`, and
  `recordCheckedEdit` path. Before attaching a watcher or reading a watcher-triggered file version,
  ask the Local Host to check the path using metadata only. The Host decides whether a file is a
  regular file inside the project's real root and refuses secrets, hard links and outside paths.
  `recordCheckedEdit` checks again before recording.
- The tracked workspace key remains `workspaceIdentity?.trim() || workspacePath`. Remote workspaces
  stay excluded: their paths belong to another Host, while `checkEditFlowPaths` is a Local Host
  operation and refuses remote identities.
- A watched event is only a hint to reread the current file. If the watcher provides a different
  `changedPath`, ignore it. If it omits the path because the debounce grouped several writes or the
  platform could not identify it, reread the one file this editor owns; do not enumerate siblings.

## Event order and safety

1. After a local file has a clean saved/loaded draft, watch its parent directory. Subscribe before the
   initial re-read so a change between the editor's first load and watcher registration is detected.
2. On a matching or path-unknown event, recheck the path, then read through `IFileService`. Ignore
   refused paths, failures, non-text results, stale callbacks after path change/unmount, and content
   equal to the draft's last saved text.
3. If the draft is dirty, leave both the draft and edit-flow tracker unchanged. The file has not been
   saved by the editor, and an external write may conflict with the user's draft. A later successful
   save follows the existing save path; an explicit confirmed reload compares the newly loaded text
   with the pre-reload saved base.
4. For a clean draft, normalize line endings to the editor's LF form and record the external text
   against the draft's saved base through `recordCheckedEdit`. The existing per-workspace Host-check
   chain orders this with ordinary saves. Every eligible observation supersedes earlier pending observations, including a return to the
   saved base or a repeated version in an A-B-A burst. Deduplicate against the single edit-flow
   store after invalidating superseded observations; do not keep a second last-recorded text cache.
   The per-workspace admission chain drops superseded checks before recording, so a burst produces
   only the latest accepted revision. If the file returns to its tracked base,
   pass that reversion through the store so the file is removed from the tracked set.
5. The existing two-file, consent, synthesis, stale-result and explicit continuation rules apply. The
   watcher itself never asks a model for help; only the existing edit-flow controller may do that.
6. Stop the subscription and watcher when the file, workspace, service, or editor instance changes.
   Watch, reread, or path-check failure leaves the tracker and draft unchanged; there are no retries.

Disk changes to files not open in the editor are not discovered by this watcher. Agent edits to such
files are tracked from the tool call's reported diff (`specs/editor-edit-flow-agent-edits.md`); edits
by other applications are not. Real
model prediction quality, installed-app behavior, and remote workspace tracking are separate gates.

## Focused verification

- A watched local file modified externally while clean is recorded only after the Host accepts it.
- A matching file's own editor save does not add a duplicate external revision.
- A dirty draft is untouched and not recorded on an external event.
- A confirmed reload of an externally changed file records the newly loaded contents from its prior
  saved base.
- An unrelated explicit path event is ignored; an unknown-path/batched event checks only the open
  file.
- Watcher, read, and path-check failures do not alter state; path change and unmount release watchers.

- A changed version awaiting Host admission is discarded when a later disk observation returns to
  the saved base. In an A-B-A burst, the final A is admitted once, even if the first A is pending.
