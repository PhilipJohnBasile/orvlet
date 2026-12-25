# Unplaced comments strip for JSON file views (row 2186)

A review comment on a JSON node whose anchor can no longer be placed in the file view appears in a strip above the tree
with the reason it is outdated and an action that opens the raw source.

- `unplacedJsonComments` (`lib/jsonUnplacedComments.ts`): the file's `json` comments whose pointer is not among the parsed
  tree's pointers ("Outdated: `<pointer>` is no longer in this file."), or all of them when the file no longer parses
  ("Outdated: the file is not valid JSON right now, so the node cannot be found.").
- `JsonTreePreview` shows the strip (`json-unplaced-strip`) in the Tree view only: "N comment(s) could not be placed",
  each comment's reason and text, and **Open raw source** (switches to the Source view, the raw text of the file). Placed
  comments keep showing under their node as before; the comment's status and sent mark are untouched.
- A file view reads the file when it opens, so the strip appears when the changed file is opened again.

Verification: `packages/ui/test/jsonUnplacedComments.row2186.test.ts` and the real Electron run
`tests/fixtures/json-unplaced-comments-real-app.row2186.mjs`.
