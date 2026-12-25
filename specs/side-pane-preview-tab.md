# Side-pane preview tab

Ledger row 2100 (JetBrains ThinkRail, clean-room, behaviour only). Extends `specs/preview-tab-recovery.md`
and `specs/side-pane-layout.md`; it removes nothing from them.

A code viewer opened with the preview intent becomes the task owner's single **preview tab**:

- It is drawn in italics (`data-side-pane-tab-preview`).
- The next preview open replaces it in place (same tab slot, new content), so browsing does not pile up tabs.
- A **double click** on the tab, an **edit** (the file draft becomes dirty), a **click on the preview
  while it is active**, or choosing **Keep open** from the tab's context menu keeps it as a normal
  tab. The next preview then opens beside it.
- Opening a source that is already a normal tab only activates that tab; it is never downgraded to a preview.
- Opening the already-active preview source again keeps it.

`openCodeViewerPreviewSidePane` and `keepSidePanePreviewTab` in `lib/workspaceSidePane.ts` own the state
rules; `handleOpenCodeViewer(source, { preview: true })` and `handleKeepSidePaneTab` expose them. The
conversation file-change rows open with the preview intent; every other existing open path keeps its
current normal-tab behaviour. Closed-tab history, workspace identity scoping and permissions are unchanged.

## Sources and groups

A single click on a row of the Project/Files tree, a row of the Specs tree, or a conversation
file-change row opens its file with the preview intent. A second click on the same tree row (a
double click, or any click while that preview is active) opens the same source again, which keeps it.
The preview slot is per tab group: a new preview replaces only the preview in the group the new tab
opens into (the focused group; the upper group without an explicit split), keeps its group and
active-tab slot, and leaves previews in other groups alone. Slots remain per task owner.

There is no timed settle window: clicking the active preview keeps it immediately, as the row says.

## Executed

- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePanePreviewTab.row2100.test.ts packages/ui/test/sidePanePreviewTabTrigger.row2100.test.tsx`: 8 tests, 8 pass (rules, per-group slots, italic trigger, double click, click on active).
- Existing side-pane tests (closedSidePaneTabs, sidePaneGroupTreeStore, draftSidePaneAdoption, sidePaneDock): 15 tests, 15 pass.
- `pnpm exec tsc -b packages/ui`: no errors.

## Not run

Real Electron side pane, pointer double-click behaviour.

## Real-app run (second pass)

`thinkrail-shell-real-app.mjs` ROWS=2100 passes: file tree and Specs rows preview, replace in place, double click keeps.
