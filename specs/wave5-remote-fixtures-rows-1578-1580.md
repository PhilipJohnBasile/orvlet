# Wave-5 remote real-app fixtures (rows 1578, 1580)

Scope fixed by `/tmp/wave4-fixturefixes.json` `rows.1578.remoteFixtureScope` and the
row-1580 extras failures recorded in `/tmp/wave4-fixtures.json`. No product behavior
changes; fixtures only.

## Row 1578 remote fixture

New file `tests/fixtures/editor-workspace-layout-real-app.row1578-remote.mjs`, following
the loopback-sshd pattern of `task-header-actions-real-app.row1588-remote.mjs`
(`remote-workspace-acceptance-helpers.mjs`: unprivileged sshd on 127.0.0.1 with its own
HOME/keys, LAN relay to the scripted loopback model, real SSH dialog).

The same-path collision is literal: the sshd workspace path is also opened as a local
workspace in the same disposable home, so the local workspace key is the bare path and
the remote workspace key is the SSH identity
(`remote:ssh:127.0.0.1:<port>:<user>:<same path>`; `useAppPanels` keys scopes by
`workspaceIdentity?.trim() || workspaceAbsPath`, and `sidePaneGroupTreeStore` stores
`"<workspaceKey>\n<ownerTaskId>"` entries under `orvlet-side-pane-group-trees:v1:main`).

Steps: local same-path task and its Code layout baseline; connect the remote workspace
and run a task there; in remote Code open a file, make an unsaved draft, split, move a
tab between groups, dock Code right and left; assert the stored tree entry is keyed by
the remote identity and never by the bare path with the remote owner; select the local
same-path task and assert its own single-group layout and on-disk file content (no
remote draft); reselect the remote task and assert the arrangement and draft are kept;
explicit Chat and New task navigation send no agent turn and change no stored tree;
stop and restart the sshd on the same port and assert the stored arrangement is intact
with no renderer errors and is restored after reconnect; quit and relaunch and assert
the remote task's tree geometry restores under the same remote identity while the local
same-path task does not inherit it (`specs/editor-workspace.md`: a different workspace
identity never inherits the captured scope, including remote workspaces with the same
filesystem path; `specs/side-pane-layout.md` cold restore: restored groups come back
empty, tabs are not stored).

## Row 1580 extras: remote routing and the legacy clause

`tests/fixtures/side-pane-groups-real-app.row1580-extras.mjs` gains a remote phase on
the same loopback-sshd harness (own disposable home inside the same fixture run):
connect, run a remote task, then in its side area split right and down, move a tab
between groups through its context menu, and resize one divider from the keyboard
(only that divider's ratio moves). The stored tree entry must be keyed by the remote
identity.

Legacy clause decision: the wave-3 scope text asked that a cold launch seeded with a
legacy upper/lower record "writes the v1 tree key once". `specs/side-pane-layout.md`
is the authority and says the opposite: "Legacy upper/lower placement is interpreted
in memory without changing or deleting saved user preferences" and "The legacy object
is never rewritten or removed by new writes." The loader
(`packages/ui/src/lib/sidePaneRegionLayoutStore.ts`) validates and reads
`orvlet-side-pane-regions:v1` in memory, and the wave-4 run observed the product
matching the spec (Terminal opened in the lower region, legacy record byte-intact, v1
tree key absent). The fixture therefore replaces the recorded failure with the
spec-true assertion: legacy record intact, in-memory lower placement, and no v1 group
tree key written by legacy placement. No product code changes.
