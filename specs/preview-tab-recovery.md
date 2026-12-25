# Reopen closed preview tabs

The side pane supports multiple browser and file preview tabs. Its tab overview lists open
tabs and the eight most recently closed, restorable tabs in this window. The empty side-pane
launcher also offers **Reopen last closed tab**, so closing the final tab never hides recovery.
The tab overview can reopen a selected entry; the empty launcher reopens the newest visible one.

## Ownership and scope

- `useAppPanels` remains the single owner of the side-pane projection and its closed-tab list.
  Pure helpers prepare and filter descriptors; they do not own another store or perform I/O.
- Every closed entry captures `workspaceIdentity?.trim() || workspacePath`. History visibility
  and restore admission both require that identity and the existing task visibility predicate.
  Equal paths or task IDs on different hosts never match. Workspace changes preserve the bounded
  window history but cannot transfer tabs between projects. History is not persisted on disk.
- Only explicit user close actions add history. Main still owns browser guests and must accept
  closing them before the renderer records/restores them. A rejected close leaves the tab and
  history unchanged. A delayed acknowledgement changes only the originating workspace's cached
  projection; it must not close a replacement tab or collapse another workspace/task's pane.
- Batch close captures the exact tabs at admission. Tabs opened while its browser acknowledgement
  is pending are not included. Duplicate close acknowledgements deduplicate history by workspace
  and tab ID. On unmount, pending closes update only the existing workspace memory, not React state.

## Restoration

- A human browser tab captures its last observed URL at close, falling back to its initial URL.
  Reopening creates a fresh browser ID and discards residency/generation state. It follows the
  existing browser attach/navigation allowlist and never restores a destroyed guest as live.
  Back/forward history, unsaved page forms and page JavaScript state are not restored.
- File previews retain their existing source descriptor and reopen through the existing side-pane
  path. A missing file uses the normal unavailable-file UI. Existing file edit buffers keep their
  established owner; this feature does not create a second buffer or write files.
- Agent-owned `browser-use` tabs and selection side chats are excluded: replaying their runtime
  identities would revive destroyed agent resources. A terminal descriptor, when restored through
  the existing overview, starts a new terminal, never revives its released process.
- Office mode continues to hide terminal and Git entries. Restore checks the current scope again
  at selection, including when an older callback survives a workspace change.
- Archived/deleted task events remove matching closed descriptors. Reopening a preview never
  unarchives a task, creates a task, changes permissions or runs a model.

## Verification

Focused tests cover same-path remote workspace isolation, same-ID and draft tasks, stale restore
callbacks, bounded/deduplicated history, browser URL/fresh-ID restoration, excluded runtime tabs,
failed/deferred close, batch admission, workspace switch/unmount and task lifecycle invalidation.
Source-built Electron acceptance uses a disposable profile and local fixture pages: open multiple
previews, navigate one, close/reopen it and check its actual URL/content, close the final tab and
reopen from the empty launcher. Source/unit, actual Electron and packaged/relaunch gates are
reported separately; browser navigation history and process restoration are outside this contract.
