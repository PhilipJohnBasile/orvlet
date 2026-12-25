# Office handoff (Word, Excel, PowerPoint)

## Goal

A document the agent created (or any `.docx`, `.xlsx`, `.pptx` and related file on this Mac) can be
opened in Microsoft Word, Excel or PowerPoint with one click, to continue working there. Reference:
Claude's Office add-ins and handoff. The file handoff and the opt-in Office.js task-pane add-in are separate actions. The add-in uses
only an explicitly installed local HTTPS host (`specs/office-addin-v153-row761.md`); it is not
installed or served for a first-run desktop.
The reverse direction (an Office file into a task) is covered by opening the file with Orvlet
(`specs/dock-file-drop.md`).

## Behavior

- **Where:** the CreateDocument result row (`specs/document-skills.md`) shows **Open in Word**,
  **Open in Excel** or **Open in PowerPoint** next to **Preview** when the file type matches and that
  app is installed. Only when the task's own workspace is a local project: the conversation row passes
  `workspaceIsLocal` from the task's own workspace identity and remote session (both empty means
  local); nested or unknown rows pass nothing, which counts as not local (fail closed), because a
  remote path can equal a local one.
- **Types:** Word — docx, docm, doc, dotx, rtf; Excel — xlsx, xlsm, xls, xltx, csv; PowerPoint —
  pptx, pptm, ppt, potx (`@orvlet/shared/office-apps`).
- **Installed apps:** Main checks `/Applications/Microsoft Word.app`, `Microsoft Excel.app` and
  `Microsoft PowerPoint.app` (`orvlet:office-apps-installed`); the renderer asks once per window.
- **Open:** `orvlet:office-open-document` with `{ path, appId }`. Main (`desktopOfficeHandoff.ts`)
  refuses a non-absolute path, an unknown app, a file type that app does not open, an app that is not
  installed and a path that is not an existing regular file, each with a sentence the row shows as a
  toast; otherwise it runs `/usr/bin/open -a <app bundle> <path>` (30 s timeout). Office opens the file
  as from Finder. Nothing else is sent to Office, Orvlet reads nothing back and no Apple Events are
  used, so no Automation permission is involved.

## Verification

- `tests/office-handoff.test.ts`: type mapping, installed-app detection, every refusal, the exact
  `open -a` command, a failing `open` reported, and the renderer's offer rule (local project, matching
  type, installed app; never for a remote identity).
- Owner check: with Office installed, create a `.docx` with CreateDocument and click Open in Word.
