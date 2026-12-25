# Contextual clips in remote file editors

This specification supplements the **Clips** section of [terminal-workbench.md](terminal-workbench.md).

## Ownership and routing

- The window's base Local Host owns the clip library at `<Orvlet data folder>/clips.json`.
- Opening a file from a remote workspace does not move clip reads or writes to that remote Host. The clip library is a window-local convenience; it is not keyed by the file path or remote workspace identity.
- `FileEditor` may show **Insert Clip…** for a remote file when this window's base Local Host exposes the terminal workbench service. If that service is absent, the action stays hidden.
- The remote file Host continues to own reading and saving the file. Clip insertion does not call the file service and does not save the file.

## Editor insertion

- The picker filters clips for the editor scope and global clips, then previews the selected clip with its placeholder defaults or explicit values.
- On **Insert**, the renderer reads the current CodeMirror selection and replaces that range with the rendered text in one editor transaction. The editor receives focus afterward. This changes only the unsaved draft and remains undoable; the user saves through the ordinary editor Save action.
- If the editor handle is unavailable or cannot accept the replacement, Orvlet reports the failure and leaves the picker open so the user can retry.
- Successful insertion returns focus to the destination after the picker releases its modal
  focus scope. The picker must not subsequently restore focus to its toolbar trigger; the next
  editor Undo shortcut must reach the editor without another click. Cancelling the picker keeps
  the normal return-to-trigger behavior.

## Terminal insertion

- The picker targets the explicitly selected terminal in the current workspace and writes the rendered text through that terminal's input path.
- Inserting a clip never appends Return and never runs the command. A failed terminal write reports the error and leaves the picker open; a successful write focuses the terminal and closes the picker.

## Verification boundary

The focused UI test mounts the production editor action and clip picker with a base Local Host service while a remote workspace service is active. It verifies placeholder rendering, selected-range replacement, editor focus, and successful close. The terminal case verifies that only the clip text is written and no Return is sent. This test does not qualify a packaged Electron launch or a live remote connection.

The wave20 source-Electron sessions additionally qualify local editor insertion, restored focus and
Undo, plus real-terminal clip creation, search, scope filtering, placeholder preview, editing and
deletion. The terminal fixture first proves the shell is functional, verifies that insertion leaves
the command inert, and only then sends a separate explicit Return to execute the exact inserted
command. The terminal run records source and generated-build fingerprints before and after execution.
Its durable evidence is in `docs/parity-workstreams/receipts/wave20/row1053-terminal-runtime.json`.

The remote editor/Host gate is `tests/fixtures/wave20-remote-clips-acceptance.mjs` (source Electron,
disposable profile verified before any interaction). It connects through the real SSH wizard to a
disposable loopback OpenSSH/SFTP server, accepts the real host-key prompt after matching the
fingerprint, deploys the candidate's remote release, and opens the remote file through its own Host
(persisted `remote:ssh:…` identity, connected remote session ID, identity-keyed draft). From that
remote editor it creates an editor clip with two placeholders: the clip is written only to the
base Local Host library `<Orvlet data folder>/clips.json` (0600), never to the remote Host. Insert
replaces the selected range with the rendered text without saving; the next Undo, with no click
in between, restores the selection and clears the dirty state; a second Insert reaches the remote
file only through the explicit Save, survives Reload, and keeps the same editor route. Switching to
a local project shows the same clip from the same library with distinct file services. An unpackaged
desktop's development Host delivers the remote agent from the local development bundle with a
`.dev-version` marker (specs/standalone-desktop.md); the fixture requires those bytes to equal the
release's agent. The receipt is `docs/parity-workstreams/receipts/completion-lanes-b/1053.md`.

The wave20 fixtures normally require the build commit itself (no guarded source differs from it).
A candidate built from an uncommitted shared working tree is accepted only when declared with
`ORVLET_WAVE20_CANDIDATE_SOURCES`: a snapshot from `tests/fixtures/wave20-candidate-sources.mjs`
captured before every build step and confirmed after the desktop build, whose bytes every guarded
path must still have. These runs qualify the source app on one Mac against a loopback SSH server;
they do not qualify an external or Linux SSH host or an installed, signed package.
