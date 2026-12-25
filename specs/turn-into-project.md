# Turn into project (ledger row 3145)

A task started without a project works in a "No project" folder under `<data root>/.orvlet/workspace/`.
From that task's menu, **Turn into project** makes the folder a project where it is.

## Behavior

- The task menu of a local No project task shows **Turn into project**. A confirmation explains that
  nothing moves and offers **Initialize Git in the folder** (off by default). Confirming:
  1. `IFileService.promoteConversationWorkspace({ path })` writes `.orvlet-promoted-project` into the
     folder. It refuses any path that is not a direct, non-hidden child of `<data root>/.orvlet/workspace`.
     No file moves.
  2. `TabStoreState.promoteConversationWorkspace(path)` changes the local conversation tab for that
     folder to a project tab. Tasks keep their workspace path, so every task in the folder goes with it.
     The change is stored with the window's tabs.
  3. If the box was ticked, `IGitService.initializeRepository` runs (empty initial commit, refused inside
     an existing repository; `specs/non-git-projects.md`).
- A promoted folder is never reused for new No project tasks: `ensureConversationWorkspace` returns
  `<root>/default` until it carries the marker, then `<root>/<YYYY-MM-DD>`, `-2`, `-3`, ... (first folder
  without the marker).
- Deleting a No project task never deletes the folder (the folder is shared by the tasks in it; only the
  per-task scratch folder of `specs/task-scratch.md` is removed).
- The approval reviewer treats any `<data root>/.orvlet/workspace/<name>` root like `default`
  (`hard-limit-paths.ts`), so dated folders behave the same as the default folder.

## Executed / not run
See the row's receipt under `docs/parity-workstreams/receipts/row3145-*`.
