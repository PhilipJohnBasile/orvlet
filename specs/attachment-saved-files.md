# Pasted and attached files saved for the agent (row 2772)

A pasted or attached image (also PDF and video) is not only sent to the model: it is saved as a real
file the agent can open with the Read tool.

## Behavior

- **Saved file.** The runtime stores the attachment as a session artifact and materializes a file at
  `<data root>/cli/image-cache/<sessionId>/image-<hash>.<ext>` (`pdf-cache` and `video-cache` for those
  kinds), written by `NodeToolArtifactStore.ensureMediaAttachmentPath`. The folder is per task
  (session id), inside the app's data area, never in the user's project. The same runtime serves the
  desktop app (Local Host, agent over stdio) and the terminal client, so both save the same way.
- **Named in the turn.** `projectMessagesWithMediaAttachmentPaths` adds `[Image: source: <path>]` to the
  user message so the model knows the path (image-path-model-context test).
- **No prompt for that folder.** `ToolArtifactStorePort.mediaAttachmentDirectories(sessionId)` returns
  the current task's attachment folders; `withTaskAttachmentExemption` adds them to the read-only
  outside-the-project exemptions of the file tools (`runtime-tools.ts`). A Read inside them does not ask.
  The allowance is limited: only this session's folders, reads only (a Write there asks), the real path
  must stay inside (a link out of the folder asks), another task's attachments, the shared cache root
  and every other outside path still ask (`specs/tool-approvals.md`, "Files outside the project").

## Executed

- `pnpm exec tsx --test apps/orvlet-cli/packages/core/test/task-attachment-read-exemption.row2772.test.ts`
  (real store, real file system: saved under the task folder, Read allowed, other task, sibling, file and
  folder symlink escapes, `..`, and writes all still ask).

- `scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/attachment-read-no-prompt.row2772.mjs`
  → request `20261102153120-attachment-read-no-prompt.row2772-05aa03`, exit 0: a pasted image became a
  real file under `<profile>/.orvlet/cli/image-cache/<session>/`, the model's `Read` of it ran with no
  approval, and another outside `Read` still asked.
- `ORVLET_TEST_TUI_PTY=1 pnpm exec tsx --test tests/tui-attachment-read-no-prompt-pty.row2772.test.ts`
  → 1 pass: the production TUI under a pty pasted a PNG with Ctrl+V, the runtime saved it under the
  task's folder (bytes equal to the pasted PNG, outside the project), and `Read` of that path ran with
  no approval.

## Not run

- Nothing for this row on macOS; the Windows/Linux clipboard image paths share the runtime save.
