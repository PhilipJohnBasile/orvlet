# Side panel overview and reopen shortcut (row 2507)

The side panel's empty/landing view (`WorkbenchToolsLanding`) opens with an **Overview** section listing the open task's:

- **Artifacts**: recorded task outputs that are artifacts (by kind or openable artifact path), newest first.
- **Changed files**: unique workspace-relative paths from the staged and unstaged Git datasets.
- **Links**: recorded http/https output links.

Each section shows at most 5 entries plus "and N more". Entries open in the code viewer (artifacts, files) or the embedded browser (links). Deleted outputs are skipped. Outputs are read once per landing open through `ITaskOutputService.listTaskOutputs` for the routed workspace key (`workspaceIdentity?.trim() || workspacePath`) and task; there is no polling. With no task the section is hidden. The model is `app-shell/sidePaneOverviewModel.ts`.

## Reopen last closed tab

Window shortcut `reopenClosedSidePaneTab` (default CmdOrCtrl+Alt+Shift+T, rebindable) reopens the most recently closed side panel tab of the current workspace and owner, through the existing `handleReopenClosedSidePaneTab` (which re-checks scope). With nothing to reopen it does nothing. Distinct from `reopenClosedTask` (CmdOrCtrl+Shift+T).

## Verification

`pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/src/app-shell/sidePaneOverviewModel.test.ts` (2 pass).

Executed in the source Electron app: `lane.sh app w134 -- timeout 1200 node --import tsx tests/fixtures/side-panel-overview-files-row2507-2509-2517.mjs`. The scripted turn writes `notes.md` and `report.pdf` and presents a link; the side panel lands on the Overview listing the artifact, the untracked `changed.md` and the link; closing the PDF tab and pressing Cmd+Alt+Shift+T restores it. Receipt:
`docs/parity-workstreams/receipts/w123-20261102/row2507/`.
