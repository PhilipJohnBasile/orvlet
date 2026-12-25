# Notes with pages and subpages (row 2424)

Reference: Open WebUI notes. A notebook is a tree of pages stored locally in `<data folder>/notes.json` (private file,
atomic writes, shared lock; `NotesService`, `packages/services/src/notes/notesService.ts`).

- A page has a title (1–200 characters), a Markdown body (at most 200,000 characters) and child pages. Order is the
  order of `children`. A notebook holds at most 2,000 pages, nested at most 8 levels.
- Pages can be added (top level or under a page), renamed, edited, moved (under another page or to the top level, at a
  position) and removed (with their subpages). A page cannot move into itself or its own subpages.
- Export is one Markdown document: each page a heading whose level follows its depth (capped at 6), then its body, then its
  subpages (`exportNotesMarkdown`).
- A stored file is read page by page: invalid pages are dropped with their subpages and repeated ids are kept once;
  an unreadable file is set aside, never overwritten.
- Every change runs the pure rules (`packages/shared/src/notesPages.ts`) inside one store update; a rule that fails leaves
  the file as it was.

## Host service

`INotesService` (`packages/services/src/notes/notesContract.ts`, channel `notes`) is registered by the Local Host
(`createLocalServices`, not on a desktop-attached remote) on `<data folder>/notes.json` and reaches the renderer as
`notesService` on the service accessor. Methods: `getTree`, `addPage`, `updatePage`, `removePage`, `movePage`,
`exportMarkdown`. Every call's parameters are checked against a strict schema before the rules run; each change answers the
whole tree, so the renderer never keeps a tree the Host did not produce. Notes belong to this Mac, not to a workspace.

## Notes pane

Reachable from the side pane's add menu and its Tools landing as "Notes" (one tab per window, in the Canvases group).

- Tree of pages with expand/collapse; **Page** adds a top-level page, **Subpage** adds one under the selected page.
- With a page selected: move up, move down, make subpage of the page above, move out of its parent, **Move to** any page or
  the top level (never itself or its own subpages), and delete. Delete asks for confirmation and names the subpages that go with it.
- The title renames on Enter or blur (an empty title is ignored). The Markdown body is a plain text area that saves itself
  600 ms after typing stops, on blur and when another page is opened; a status line shows Saved, Saving or Unsaved changes.
- Export: copy all notes as Markdown to the clipboard, or save them to a `.md` file through the system save dialog.
- A refused change (for example a move that nests too deep) shows the Host's message and leaves the tree as it was.

Tests: `tests/notes-pages.row2424.test.ts`, `packages/services/test/notesService.row2424.test.ts`,
`packages/services/test/notesHostService.row2424.test.ts` (service wiring, schemas), `packages/ui/test/notesPane.row2424.test.tsx`
(view rules, hook). Real-app run: `tests/fixtures/notes-real-app.row2424.mjs` (see its receipt).
Not built: drag and drop to move pages (the step buttons and Move to cover reordering and moving).
