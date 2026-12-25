# Project Files panel with session-changed markers (row 2558)

The Files panel beside the conversation lists the project's files with Git status letters and opens
each file in a read-only, tabbed viewer. Files the active session changed carry their own marker, and
a changed file's viewer toggles between **File** and **Diff**.

## Tree

- The panel is the existing `WorkspaceFileTree` (the project's Files view in the sidebar; the same
  component is used for a remote workspace through its own Host). It already shows Git status
  letters, line counts and a Changed filter (`specs/review-and-diff.md`).
- **Session marker.** `WorkspaceFileTreeProps.sessionChangedPaths` receives the active task's
  recorded changed files while the Files panel is open. The task index does not reliably carry a
  `changeSummary`, so the sidebar reads them from the active task's conversation projection with the
  same `fileChanges` query as the turn's Changes card (and falls back to `changeSummary.files[].path`
  when the index has one). Each matching file row shows a small dot (`data-testid`
  `file-session-changed`, tooltip "Changed in this session") in addition to any Git status letter.
  The marker is presentation only: it does not stat or read files, and it disappears when another
  task is active or the recorded change no longer names the file.
- The Git status letters, the All/Changed switch and the view state are unchanged.
- **Show ignored files** (off by default, `specs/t3-community-requests.md`) is the Files panel `…`
  menu toggle backed by `appearancePreferences.showIgnoredFiles`. Off drops paths Git reports
  ignored; on shows them with the existing **Ignored** label. Git status data and the All/Changed
  switch are not recomputed or filtered by it.

## Viewer

- Opening a file from the tree keeps the existing read-only tabbed viewer.
- **Edit → File/Diff.** A text file's editor tab has a File / Diff segmented control
  (`file-editor-view-file`, `file-editor-view-diff`). **Diff** asks the workspace's own `IGitService`
  for `getDiff({ workspacePath, path })` and renders the returned patch with the existing
  `DiffViewer`; **File** returns to the editor. A remote workspace reads the diff through its remote
  Host's Git service, like every other Git view of that workspace.
- While the diff loads the tab says "Reading the diff…"; with no patch it says the file has no Git
  changes; a Git failure is shown in the tab and does not touch the file or the draft.
- The toggle is absent when the workspace has no Git service. Switching to Diff never saves, and
  switching back keeps unsaved draft text.

## Verification

- `tests/fixtures/project-files-panel-real-app.row2558.mjs`: a scripted local model edits one file
  through the real Write tool with the app's approval; the Files panel marks that row; the viewer
  opens (directly in the editor, or through Edit), switches to Diff and shows the agent's added line,
  and File switches back.
- `tests/fixtures/project-files-panel-ssh-real-app.row2558.mjs`: the same acceptance in a remote
  workspace connected to a real unprivileged sshd on 127.0.0.1, so the marker comes from the remote
  workspace's task and Diff reads the remote Host's Git service.
- The Git status letters, Changed mode and scroll recall are covered by the existing row-2215 tests,
  which this change does not alter.
