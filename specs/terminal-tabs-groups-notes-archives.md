# Terminal tab groups, session notes and archives

Ledger row 2493. The terminal panel's tabs can be grouped and collapsed, every session carries a
free-text note, and a closed tab is archived so it can be reopened with its scrollback.

## Tab groups

Terminal tools → **Tabs, Notes and Archives…** lists every open tab with a checkbox. Selecting tabs,
typing a name and choosing **Group selected tabs** creates a group. A tab belongs to at most one
group; grouping it moves it out of any earlier group. The tab strip shows each group before its tabs
as a header with the group's name, its tab count and a chevron. Clicking the header collapses or
expands the group: a collapsed group keeps its tabs' processes and scrollback but hides their
triggers. The header stays visible so the group can be expanded again.

The dialog also renames a group inline, deletes a group (its tabs become ungrouped; nothing closes)
and toggles collapse. Groups are per workspace and are written to `localStorage` under
`orvlet-terminal-tab-extras:<workspaceKey>`; they are UI state, so a remote workspace and a local
workspace never share them.

## Session notes

Each tab has a free-text note in the same dialog. A non-empty note shows a note mark on the tab
with the note as its accessible label. Notes are capped only by the textarea; they are stored in the
same per-workspace record and removed when the tab closes. A note can contain any text, including
newlines; it is never sent to the shell.

## Archives

Closing a terminal tab with the close button archives its visible scrollback (plain text of the
active xterm buffer) in the same per-workspace record, together with the tab title, folder, note and
close time. Closing the panel with its last tab does not close the session, so it archives nothing.
Archives are capped at 20 per workspace and 120,000 characters each; the oldest is dropped.

**Archived sessions** in the dialog lists them with the title, close time, folder and note.
**Reopen** starts a fresh shell in the archived folder, writes a dim notice and the archived
scrollback above it, and removes the archive. This is a visible reproduction of the old output, not
a replay of escape sequences or a resumed process. **Delete** removes an archive without reopening.
Reopening uses the ordinary terminal create path, so shell profile, font and theme settings apply as
they do to any new tab.

## Verification

- `packages/ui/test/terminalTabsArchives.row2493.test.ts`: group create/move/collapse/rename/delete,
  per-workspace isolation, note store and removal, archive cap, trimming, prelude and delete.
- `tests/fixtures/terminal-tabs-notes-archives-real-app.row2493.mjs` (real Electron app): group two
  tabs and collapse them, add a note that shows on the tab, close a tab, reopen it from the archive
  and see the archived output above the new shell.
