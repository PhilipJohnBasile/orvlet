# Git LFS pointer card (row 2198)

A file that is only a Git LFS pointer shows a card instead of the pointer text, in the file editor and in review diffs.

- `packages/ui/src/lfs/lfsPointer.ts` (`parseLfsPointer`): a text of at most 1,024 characters whose first line is
  `version https://git-lfs.github.com/spec/v1`, with an `oid sha256:<64 hex>` line and a `size <n>` line (other
  `key value` extension lines allowed, anything else rejects it).
- `LfsPointerCard`: **Stored in Git LFS**, the file name, the size (bytes, KB, MB or GB), the object id and the hint
  "Run `git lfs pull` to download it."
- **File view** (`FileEditor`): when the loaded base text is a pointer and the draft is unchanged, the card replaces the
  editor body (the editor stays mounted, hidden, so editing state is not lost; a dirty draft shows the editor again).
- **Diff view** (`GitPaneChangeCard`): when each side that exists is a pointer, the card shows one card per side
  ("before"/"after", or "added"/"removed") instead of the text diff.

Verification: `packages/ui/test/lfsPointer.row2198.test.ts` and the real Electron run
`tests/fixtures/lfs-pointer-card-real-app.row2198.mjs`.
