# Before/after mockups in the chat

## Goal

When the agent proposes a change to a user interface it can show the proposal instead of describing it: it writes
self-contained HTML mockups of the current design and the proposed one to a git-ignored scratch folder and calls a
preview tool. The chat shows a sandboxed side-by-side card that always shows each file's current content, and the user
can comment on lines of the source like on a diff. Clean-room from the behaviour described by JetBrains ThinkRail's
visualize extension (no upstream code). Related: `specs/inline-visualization.md` (the sandbox the card reuses) and row 1798.

## The tool

`PreviewMockup { title?, before?, after }` (`packages/shared/src/mockup-preview.ts`,
`apps/orvlet-cli/packages/contracts/src/tools/mockup-preview.ts`, `.../core/src/tool/handlers/mockup-preview.ts`). Full
profile only (it is not in the Compact set). It is read-only, needs no approval and writes nothing.

- `after` (and `before`, when given) must be a workspace-relative `.html` or `.htm` file under `.orvlet/mockups/`: no
  absolute path, no `..`, nothing inside `.git`, no file name starting with a dot. The path must resolve inside the
  workspace after links are followed, name a regular file and be at most 512 KiB.
- The scratch folder must hold `.orvlet/mockups/.gitignore` with a line `*`, so mockups never become project changes. The
  tool does not create it (it writes nothing); a call without it fails and tells the agent to create it with Write first,
  which goes through the usual approval.
- A missing file fails with "No such file: … Write it first, then call PreviewMockup again". A success answers with the paths and sizes; the
  model is told that the card always shows the files' current content, so a revision is an in-place edit (keep an earlier
  proposal as a copy and pass it as `before`).

## The card

A successful call shows `MockupPreviewToolRow` instead of the ordinary tool row (`ConversationRowView`) and stays visible outside
the collapsed "Worked for" group (`isPinnedOutsideWorkHistory`); a refused call keeps the ordinary row, inside the group, with the reason. `MockupPreviewCard` (`packages/ui/src/mockups/`):

- **Side by side.** Before and After, each with its path, rendered by `HtmlWidgetBlock`: the file is mounted as a one-file
  artifact in the artifact partition's webview, with everything `specs/inline-visualization.md` "HTML widgets" and
  `specs/artifacts.md` "Serving" say (no network, no preload, no bridge, no Node, no popups, denied permissions, at most 6 widgets
  per window with Run widget / Stop, Console, Reload, Show source, Save HTML…). Outside the desktop app the card shows the source.
- **Always current.** `useMockupFile` reads each file through the workspace's own file service when the card mounts and
  every 2 seconds; changed text re-mounts that side's webview. A file that disappears or cannot be
  read leaves the last loaded version under "Couldn't refresh: showing the last loaded version." and reads again when it
  comes back. A card mounted for a file that does not exist shows the error.
- **Comments.** "Source and comments" lists the numbered source of each side; each line has a Comment action that opens a field and
  sends one code comment (file, line, the quoted line, the text) to the task through the same steer path as diff comments
  (`sendDiffCommentToTask`): the after side anchors on the additions side, the before side on the removed side.

## Limits

- Only local and remote workspaces whose Host serves the file service; a card never reads outside the workspace.
- The mockup's own scripts run only inside the artifact sandbox; it cannot reach the network or the interface.
- The comment actions need an open task (the card is in a task's transcript, so it always has one).

## Verification

Executed (row 2031, 2026-10-26, branch `work/trG`; exact commands and counts in `docs/parity-workstreams/receipts/thinkrail-20261026/row2031/README.md`):
- `apps/orvlet-cli/packages/core/test/mockup-preview.row2031.test.ts` 5 of 5 (real project and file-system adapter).
- `packages/ui/test/mockupPreview.row2031.test.ts` 3 of 3; `mockupPreviewCard.row2031.test.tsx` 2 of 2 (current content, edit, failed read, comments).
- Real Electron run: `lane.sh app tr2031 -- node --import tsx tests/fixtures/mockup-preview-real-app.row2031.mjs` PASSED, 4 checks (card with two sandboxed webviews whose guests hold the files, in-place edit picked up, git status clean, a source-line comment reaching the task). It found and fixed two defects: the file hook restarted on every render, and the card was hidden inside the collapsed work group.

Not run: a real (non-scripted) model writing mockups; a remote workspace; the 6-widget budget with several cards.
