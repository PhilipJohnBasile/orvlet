# Task-scoped agent computer and browser

The task's local computer preview, workspace, and agent browser are presented as one inspectable
context. The existing Local Host remains the owner of the task and its workspace; Electron Main
continues to own the native Computer Use helper and window process.

## Identity and routing

- Computer Use requests already carry the task session id and the workspace key
  (`workspaceIdentity?.trim() || workspacePath`). Main receives the owning renderer window id from
  the Host process. Active preview state and frames remain in memory and carry the same
  session/workspace identity. Idle state keeps that scope only for the existing brief readback.
- Main sends Computer Use preview state and frames only to the renderer window that owns the Local
  Host request. An initial state read from another window is idle, and a non-owner window cannot
  request preview captures on behalf of that task.
- The renderer displays a frame only while its active task id and workspace key match the frame.
  Selecting another task or workspace hides the frame immediately. A remote session never matches
  the local Computer Use preview; remote computer control is not provided by this panel.
- The panel finds the active task's existing Browser Use tab by workspace key, remote session id,
  and session id. It shows the tab's title and opens that exact tab when selected. The tab's
  existing per-task browser partition and approval path remain unchanged.
- The panel's Workspace row shows the task's local workspace folder (for a task without a project,
  Orvlet's own `~/.orvlet/workspace/default`) with **Open in Finder**. It opens that folder through
  `IPlatformService.openInFileManager`, the same platform operation as the task menu's Open in
  Finder. The panel is local-only, so it never opens a remote path, and it changes no file,
  approval or task state. When the platform reports a failure, the panel says "The workspace folder
  could not be opened." and logs the failure without the path; the message clears when the task or
  workspace changes or the user tries again.

## User control and failure behavior

- The preview appears during the task's existing Computer Use activity and keeps the existing brief
  readback after it stops. Computer Use remains off until enabled in Settings and continues to ask
  for its existing per-app permission. The Stop control interrupts the active task through the
  existing Host stop route.
- Missing, malformed, stale, or mismatched preview scope displays no screenshot. It does not fall
  back to matching by filesystem path, browser URL, app name, or task id alone.
- Preview screenshots remain in memory and are delivered only to the owner renderer. This change
  adds no screenshot or task-scope persistence and sends no preview data to a remote service. The
  Browser Use tab keeps its existing per-task local persistence. Closing the owning window ends its
  preview interest; helper and task stop behavior remain governed by the existing process lifecycle.

## Verification

Focused coverage checks workspace/session equality, rejection of mismatched scope, selection of the
same task's Browser Use tab, window-targeted preview delivery, owner-only initial reads, and owner-
scoped capture interest (`packages/ui/test/agentComputerScope.row1371.test.ts`,
`tests/computer-use-preview.test.ts`). The rendered panel
(`packages/ui/test/computerUsePreviewPanel.test.tsx`) checks that the matching task shows its
workspace and its own Browser Use tab, that Open selects that tab and Open in Finder opens exactly
the workspace folder, that a failed open is reported and cleared, and that another task's activity
shows only the status and Stop, without the workspace, browser or picture. The existing Electron and
native-helper acceptance remains a separate runtime gate.
