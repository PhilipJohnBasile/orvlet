# Real-app fixtures for rows 1580 (extras), 1588 and 1589

Fixture-only addition; no product behavior changes. Scope is fixed by
`/tmp/wave3-electron.json` (`implementationScope` per row).

- `tests/fixtures/side-pane-groups-real-app.row1580-extras.mjs`: main Chat/Code
  four-group splits, side-area four-group bound, keyboard divider resize,
  empty-group chooser starting no model work, per-group active tab, editor
  draft/terminal/browser identity across move/merge, draft promotion keeping
  the tree, legacy upper/lower import. Builds on
  `specs/side-pane-layout.md` and the main row-1580 fixture.
- `tests/fixtures/task-header-actions-real-app.row1588.mjs` (+ `-remote`):
  grouped task-header menu per `specs/workbench-discovery-ui.md` — rename,
  pin, archive/undo, side chat, continue in new chat/worktree, schedule,
  copy to OS clipboard, Finder, new window, move to right pane, disabled
  reasons, keyboard, themes, restart; remote identity and disconnect.
- `tests/fixtures/task-context-card-real-app.row1589.mjs`: task context card
  from the header — empty vs populated changes/outputs/workers/sources,
  loading/error distinct from empty, preview flows, attach-to-next-message,
  stale-result rejection on task switch, zero model work on open, keyboard.

Each fixture uses an isolated HOME/profile, mock keychain and the loopback
scripted model (`tests/fixtures/desktop-session.mjs`); the remote fixture
uses the loopback sshd pattern of `remote-workspace-acceptance-helpers.mjs`.
A step that the product does not support must fail the fixture with the
concrete surface named in the receipt; fixtures never weaken assertions to
pass. Run via the `app` lane, one at a time.
