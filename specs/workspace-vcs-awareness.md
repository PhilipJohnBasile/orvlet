# Perforce, Jujutsu and Sapling workspace awareness

Ledger row 1928. Extends the agent file-system rules in `specs/in-process-search.md` and
`specs/file-editor.md`.

## Goal

Orvlet works in workspaces that are not Git checkouts. In a Perforce workspace the agent must not
quietly replace a file the user has not opened for edit; in Jujutsu and Sapling workspaces their
metadata folders are not search or suggestion material.

## Perforce: read-only files need `p4 edit`

`p4 sync` leaves files read-only until `p4 edit` opens them. Orvlet's atomic write replaces a file by
renaming a temporary file over it, which works on a read-only file and would bypass Perforce.

- A workspace is **Perforce** when the file has an ancestor folder that contains the Perforce config
  file: the file named by the `P4CONFIG` environment variable (a plain file name; a value with a path
  separator is ignored) or `.p4config`. Detection reads only the file system; it never runs `p4`,
  never contacts a server and never reads the config file's content.
- `NodeFileSystemAdapter.writeTextFile` and `writeBinaryFile` (the port behind Write, Edit, apply-patch
  and the other agent writers) refuse a **non-exclusive** write to an existing regular file that has
  no write bit when the file is in a Perforce workspace. The error is `permission_denied` with:
  "`<path>` is read-only because it is not opened for edit in this Perforce workspace. Run: p4 edit
  "`<path>`" (Orvlet does not change file permissions), then try the write again." The model sees it
  as the tool error and can tell the user or run `p4 edit` itself under the normal approvals.
- Nothing changes: the content, the mode and the folder are untouched and no temporary file is left.
  Orvlet never `chmod`s a file to make it writable.
- Unchanged: new files, writable files (after `p4 edit`), files outside a Perforce workspace (a
  read-only file there is replaced as before and keeps its mode), exclusive writes, and Windows (the
  check is skipped there).
- Not covered: files changed by a shell command the agent runs, and deleting a read-only file.

## Jujutsu and Sapling: metadata folders are not content

`.jj` and `.sl` (and `.bzr`) join `.git`, `.hg` and `.svn` everywhere Orvlet decides what is project
content:

- the agent's Grep (ripgrep and the JavaScript fallback), Glob and the embedded `grep`/`rg` shell
  functions (`VCS_DIRECTORIES_TO_EXCLUDE` in `apps/orvlet-cli/packages/adapters/src/fs/fs-policy.ts`);
- the CLI's `@` file suggestions (`tui-workspace-paths.ts`);
- the desktop's file mention suggestions and file search (`workspaceFileMentionFilter.ts`) and the
  default `.orvletignore` template (`workspaceFileIgnore.ts`).

The built-in list in the desktop is a default: a user who deletes a line from `.orvletignore` gets
that folder back, as for `node_modules`.

## Verification

- `apps/orvlet-cli/packages/adapters/test/workspace-vcs-awareness.row1928.test.ts`: workspace
  detection (including `P4CONFIG`), refused writes on every adapter write path with unchanged content,
  mode and folder, a write after `p4 edit`, no change outside Perforce, and `.jj`/`.sl` left out of
  ripgrep search, the JavaScript search and Glob.
- `apps/orvlet-cli/packages/core/test/perforce-write-hint.row1928.test.ts`: the real tool executor,
  Write and Edit on a read-only file, then after `p4 edit`.
- `apps/orvlet-cli/packages/cli/test/tui-workspace-paths-vcs.row1928.test.ts` and
  `packages/services/test/workspaceFileVcsFolders.row1928.test.ts`: the suggestion and file-search
  filters.
- Not run: a real Perforce server (`p4` is not required or invoked by Orvlet).
