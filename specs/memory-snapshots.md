# Memory snapshots: sealed export, offline verification and import

`orvlet memory export|verify|import|undo` makes a portable copy of one project's memory folder,
checks a copy offline, and imports a copy into another project or Mac. It is a light CLI command:
no agent runtime, model, network or task storage is used. The idea comes from an earlier project by the
same author (MIT), whose graph memory seals exports with a deterministic SHA-256 digest
and downgrades verification on import. This is an independent TypeScript implementation over
Orvlet's existing file memory store (specs/agent-memory.md); no blueprint code is copied.

## Scope and ownership

- The folder is the local project memory folder of the selected directory (`--cwd`, default the
  current directory): `resolveProjectMemoryRoot({ cliStorageRoot, workspacePath })`, the folder a
  local task started in that directory uses. The CLI storage root ignores project config, so a
  repository cannot redirect where its memories are read or written. Remote workspaces, which use
  a workspace identity rather than a path, are out of scope; a path never stands in for one.
- Every read and write goes through `FileMemoryStore` (containment, link refusal, secret guard,
  exclusions, index and revision). Nothing else in the folder is touched.
- Included: every active memory (`<name>.md`) and every archived memory (`archive/<name>.md`),
  as their file text with LF line endings. Not included: `MEMORY.md` (rebuilt from descriptions on
  import), `.memory-state.json` (revision, recall counts and exclusions are this machine's), undo
  records and vector caches.

## Snapshot format (version 1)

```json
{ "format": "orvlet-memory-snapshot", "version": 1, "createdAt": "<ISO>",
  "entries": [{ "name": "...", "state": "active" | "archived", "sha256": "<hex>", "content": "..." }],
  "digest": "<hex>" }
```

- Entries are sorted active first, then by name (code-unit order). `sha256` is the SHA-256 of
  `content`. `digest` is the SHA-256 of `JSON.stringify({ format, version, entries })` with the
  entry keys in the order shown. `createdAt` is outside the digest, so the same memories always
  give the same digest.
- Limits: 10,000 entries, 64 KiB per entry, 64 MiB per file.
- `export --out <file>` creates the file with mode 0600 and refuses an existing path.

## Verification

`verify` checks the format and version, every name against the store's name rule, states,
LF-only content, every entry hash, duplicate entries, canonical order and the digest. Exit 0 when
intact, 2 otherwise, with each problem listed. **Integrity only:** a valid digest proves the file
was not changed after it was sealed, not who sealed it or whether its claims are true.

## Import

`import <file> [--dry-run]` verifies first; a snapshot that does not verify imports nothing
(exit 2). For each entry:

- A name that already exists here, active or archived, is left unchanged (`exists`).
- An entry without a plain YAML frontmatter mapping (aliases refused), without a valid one-line
  description or body, with a secret-shaped value, or (active entries) matching one of this
  folder's exclusions is refused with the reason (`refused`).
- Otherwise it is written to the same state (active or archive), and active entries get their
  index line.

**Provenance is downgraded.** The snapshot's claims about who wrote a memory are not trusted:
every imported memory gets `metadata.author: model`; `pinnedBy`, `editedBy`, `editedAt` and
`originSessionId` are removed; and `metadata.importedFrom: { snapshot: <digest>, at: <ISO>,
claimedAuthor: model | user }` records the origin. So an imported memory is never loaded as a
user-approved pin into every request; the user can re-approve it in Settings > Memory. Unknown
frontmatter keys, supersession links and merge traces are kept as written.

All writes are one memory change with an undo record (`import-<12 hex of digest>-<time>`), and the
folder revision is bumped once so running tasks reload memory. `undo <id>` uses the store's undo:
it refuses when a touched file changed since; active memories the import created move to the
archive rather than being deleted, and archived copies it added are removed (the snapshot file
still holds them). `--dry-run` reports the same outcomes and writes nothing.

Exit codes: 0 done (every entry imported, or a verify/export/undo succeeded); 3 imported with some
entries left out (`exists` or `refused`); 2 the snapshot does not verify; 1 invalid invocation or
an unreadable/unwritable file. `--json` prints the verification or the import result.

## Acceptance

Unit tests cover sealing determinism, tamper detection (content, hash, digest, order, duplicate,
unknown version, oversized), provenance downgrade (user author, pin and edit claims, origin task),
existing-name and archived-name conflicts, secret and exclusion refusal, dry run, the undo record,
and the light-command routing. A spawned real CLI run in a disposable HOME exports one project's
memories, verifies them, imports them into a second directory, and undoes the import.
