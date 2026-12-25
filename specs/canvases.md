# Canvases (row 2708)

A canvas is a living document the agent and the user edit together in the side pane beside the
chat. The agent opens one with the built-in `Canvas` tool; the pane then shows the same
`.orvdoc.json` living document as a doc artifact tab (`specs/doc-artifact.md`), the agent edits it
with its normal Write/Edit tools, and the user types in the rendered document. Both writes go
through the workspace file service, so the existing approvals, conflict merge and autosave rules
apply unchanged. Canvases are listed and deleted in the customizations section of Settings.

## Files

- A canvas is a `.orvdoc.json` file in the project. The format is the doc artifact format
  (`specs/doc-artifact.md`, "Product rules"): `{ version: 1, id, title, tabs, comments }`.
- The conventional folder is `canvases/` at the project root, but the `Canvas` tool and the
  settings list accept a canvas anywhere inside the project. A path outside the project, an
  absolute path, a `..` segment or any other file type is refused.
- Nothing is created by the `Canvas` tool or by Settings. The agent creates the file with its
  normal Write tool (an approval as usual); Settings only lists and deletes existing canvases.

## The `Canvas` tool

Built-in, read-only, no approval:

- `action: "open"` with `path`: checks that the file exists and is a `.orvdoc.json` canvas inside
  the project, and returns `{ status: "opened", canvas: { path, title } }`. The transcript row
  then opens (or focuses) the doc artifact tab for that file in the current task, beside the chat
  (`specs/artifacts.md`, "Opening"). A missing or refused file returns
  `{ status: "missing" | "refused", message }` and no tab opens.
- `action: "list"`: lists the canvases in `canvases/` (and the project root, up to 50), newest
  first, with title read from the file's `title` field when it is readable. Used by the agent to
  find a canvas it or the user made earlier.
- The tool never writes, moves or deletes a file, and it never reads canvas content into the
  model beyond the title and tab count.

## Opening

- The tool's transcript card shows the canvas title, its project-relative path and an **Open
  canvas** button. When the call completes with `status: "opened"`, the card opens the doc tab once
  for that call; a repeated render does not reopen it and the user can close the tab normally.
- The tab is keyed by workspace key, task and path, so a second `Canvas` call for the same file
  focuses the existing tab instead of adding another.
- Opening needs the desktop artifact host; where artifacts are unavailable the card says so and
  nothing opens.

## Editing by both sides

- **Agent.** Write/Edit on the file, as for any workspace file.
- **User.** The doc artifact editor: contentEditable tabs, autosave after 800 ms, on tab switch and
  on unmount, saved with `expectedSha256`.
- **Conflict.** The merge rules of `specs/doc-artifact.md` apply: a tab only the user changed keeps
  the user's text, a tab only the agent changed takes the disk text, and a tab both changed keeps
  the disk text and the user's draft as a new tab. Nothing the user typed is discarded.

## Customizations view

Settings → **Instructions & rules** gains a **Canvases** section for the active project:

- It lists each canvas with its title (from the file), project-relative path, tab count and
  modification time, newest first, at most 100.
- Each row has **Delete**, which asks for confirmation and moves the file to the operating
  system trash through the workspace file service (never a silent permanent delete). A canvas that
  is open in a tab keeps showing its last version with the "file is no longer available" notice,
  as any artifact does.
- The section explains that the agent opens a canvas with the `Canvas` tool and creates it with a
  normal write, so the list is the single place to see and manage them.
- A project with no canvases shows an empty state naming the `Canvas` tool.
- The default conversation workspace has no project and shows the section's no-project notice.

## State ownership

| State | Owner |
| --- | --- |
| Canvas file, versions, conflicts | the workspace host (`IFileService`, `IArtifactService`) |
| Open tab in a task | the artifact pane in the renderer |
| List of canvases in Settings | read on demand from the workspace; no cached index |

## Verification

- `apps/orvlet-cli/packages/core/test/canvas-tool.test.ts`: tool metadata, path refusal (absolute,
  `..`, other extensions, outside the project), open of an existing canvas, list order and the
  50-canvas cap.
- `packages/ui/test/canvasToolBlock.test.tsx`: the card opens the doc tab once on a completed
  `opened` result, shows the title and path, and a repeated render does not reopen it.
- `packages/ui/test/canvasesSettings.test.tsx`: the settings section lists canvases with title and
  tab count, confirms before deleting, and shows the empty state.
- Real app: `tests/fixtures/canvas-real-app.row2708.mjs` — a scripted agent writes
  `canvases/plan.orvdoc.json`, calls `Canvas`, the doc tab opens beside the chat, the user edits a
  tab and the file changes, the agent edits the file and the pane reloads, and Settings shows the
  canvas and deletes it.
