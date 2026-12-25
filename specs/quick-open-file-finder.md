# Quick open file finder

Ledger row 2688 (Zed 1.24.2 behaviour, clean-room). **Open file…** (rebindable `quickOpenFile`, default ⌘P / Ctrl+P, group
Navigation) opens a small finder over the current workspace's files. If text is selected when it opens, that text is the
starting query.

## Behaviour
- The query box is focused with the prefill selected. Results come from `fileService.searchWorkspaceFiles` of the current
  workspace (local or remote, with its `workspaceIdentity`), at most 30, files only (folders are not offered).
- ↑/↓ move through the results (wrapping), Enter opens the highlighted file, a click opens that file, Escape closes.
  A file opens like a click in the file tree: in the editor (`openMode: "edit"`) in the side pane, carrying the
  workspace route (path, identity, remote session) of the workspace it was found in.
- Prefill (`packages/ui/src/quick-open/quickOpenModel.ts`): the selection of a registered reader first (the integrated
  terminal registers its xterm selection), otherwise the page's own selection (transcript, editor text). Only a
  one-line selection of at most 120 characters is used; a multi-line block, a very long run or whitespace gives an empty
  query. Nothing is sent anywhere with the selection except the workspace's own file search.
- The finder is not mounted while the workspace is read-only.

## Verification
- `packages/ui/test/quickOpen.row2688.test.tsx`: prefill rules, terminal-over-page precedence, wrapping, and the
  finder (prefilled query, folders hidden, Enter opens the highlighted file in the editor with the workspace route, closes).
- Real Electron run: `tests/fixtures/quick-open-real-app.row2688.mjs` (receipt `docs/parity-workstreams/receipts/p9-forge-20261030/row2688/`).
- Not run: a terminal selection in the real app; a remote workspace.
