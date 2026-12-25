# Recoverable deletes (row 2055)

## Goal

Removing something the user may want back goes to the operating system trash, never to a permanent
delete.

## Behavior

- `FileSystemPort.trashFile?` (`apps/orvlet-cli/packages/contracts`) moves one regular file into the
  user's trash folder with a unique name. `NodeFileSystemAdapter` uses `~/.Trash` on macOS and
  `$XDG_DATA_HOME/Trash/files` on Linux (option `trashDirectory` overrides it for tests); other platforms
  have none and the call fails. It is a same-volume `rename` only: a failed move (cross-volume, permission,
  missing file, directory) throws and leaves the file where it was. It never falls back to a permanent delete.
- **Reverting agent-created files.** `rewindFiles` (`file-rewind.ts`) moves a file the agent created to the
  trash through `trashFile` when the host provides it; a failed move aborts the rewind and the existing
  journal restores the steps already taken. A host without `trashFile` keeps `removeFile`.
- **Chat transcripts: deliberately not moved to the trash.** Deleting a task removes its history on purpose
  (`specs/task-history-deletion.md`, row 1511: session tree deleted with `secure_delete`, freed pages zeroed, WAL
  truncated, tombstones only). Transcripts live in a SQLite store, not as files, and a copy in the OS trash would
  defeat that rule ("removed content is no longer exposed"). The row's chat half (trash the transcript, block input
  during the move, roll back on failure) therefore conflicts with an existing privacy requirement and needs an owner
  decision; nothing was changed there.
- The Linux trash is the `files` folder only; no `.trashinfo` metadata is written, so Finder-style
  "Put Back" is not offered.

## Verification

`apps/orvlet-cli/packages/adapters/test/fs-trash-row2055.test.ts`: move with content kept, unique names,
missing file and directory refused, unusable trash leaves the file in place. `apps/orvlet-cli/packages/bootstrap/test/file-rewind-from-message.test.ts`
("reverting an agent-created file moves it to the operating system trash"): a real app and session with a scripted model
writes a file, `applyWorkspaceFileRewind` removes it from the workspace and the trash holds it with its content.
