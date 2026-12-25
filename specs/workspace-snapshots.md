# Workspace snapshots and symbol diff that fail closed (row 2963)

Source: an earlier project's `snapshots.py`, `snapshot_diff.py` and `symbol_diff.py` (MIT, owner-authored);
code is Orvlet's (NOTICE.md). Symbols come from line patterns, not a parser. `@orvlet/shared/workspace-snapshot` is pure;
`packages/services/src/brain/workspaceWalk.ts` walks the disk.

- **Snapshot.** Every file's path, SHA-256, size, language and test-file flag, plus the function, class, type and exported
  constant symbols (`kind`, `name`, declaration without its body) of TypeScript, JavaScript and Python files. Other
  languages have symbols `null`: unknown, not "none". Bounds: 5,000 files, 2 MB per file, 400 symbols per file. Hidden files
  and `node_modules`, `.git`, `dist`, `build`, `out`, `target`, `.next`, virtual environments and caches are skipped;
  symlinks are never followed. A file limit reached, a file too large to read and an unreadable file or folder are each
  recorded in `incomplete`. The snapshot digest is the hash of the sorted path and hash list.
- **Comparison.** `compareSnapshots(before, after)` lists added, removed and changed files; for changed files with symbols on
  both sides it lists symbols added, removed and signature-changed, and files whose content changed with identical
  declarations as **body only**.
- **Fail closed.** The comparison is `complete` only when both snapshots are complete and every changed file's symbols were
  read. Otherwise `reasons` says why, the summary starts "INCOMPLETE" and `noChange` is false, even for identical snapshots:
  a cut listing never supports "nothing changed". Changed files whose symbols the extractor does not read are listed as
  `symbolsUnknown`.

## In the `brain` MCP server
`brain_workspace_snapshot` walks the workspace folder and stores a `RepositorySnapshot` node (verified: the server
observed the disk itself; newest 5 kept); `brain_workspace_diff {from?, to?}` (read-only) compares two (default: the latest
two) and prints NO CHANGE (both snapshots complete) only when that is true. Tests: `tests/workspace-snapshot.row2963.test.ts`,
`tests/brain-mcp-server.row2971.test.ts`; real app run: `tests/fixtures/brain-mcp-real-app.row2971.mjs` (the model takes
snapshots around real file edits made by Bash calls).
