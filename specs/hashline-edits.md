# Hashline edits: line anchors that survive drift

## Goal

Some models edit poorly with Edit because they must reproduce `old_string` exactly; a whitespace or
quote slip fails the call. Hashline edits let the model name lines instead: Read shows each line
with its number and a short hash of its content, and `HashlineEdit` replaces, inserts or deletes
lines by those anchors. An anchor still applies when unrelated edits moved the line, and is
rejected when the anchored line itself changed, so a stale view never overwrites new text.

## Setting

Hashline edits are per model: Settings → Models → a model → **Edit format**, `Replace text (Edit)`
(default) or `Line anchors (HashlineEdit)`. It is stored as the model property `editFormat:
"hashline"` next to the prompt size (`packages/shared/src/model-config.ts`), merged from
recommended, provider and personal model rules like the other properties, and is absent by default.
No model family turns it on automatically: whether a model benefits depends on the model and its
quantization, so the user decides.

For a step whose model has `editFormat: "hashline"`:

- `HashlineEdit` is offered with every prompt profile (Full, Compact and Minimal), next to Edit and
  Write, which stay offered. Other models are never offered it; a call from them gets "Tool
  HashlineEdit is not available in this session." (`specs/tool-approvals.md`, "Only offered tools
  run"). Subagents and workflow actors follow the rule for their own model.
- Read shows text files in the hashline display (below). Other reads (images, PDFs, notebooks) are
  unchanged.

## Hashline display

Each line of a text Read is shown as `<line>:<hash>|<content>`, for example:

```text
12:k3f|  const total = items.length;
13:04z|  return total;
```

- The hash is FNV-1a (32-bit) over the line's UTF-16 code units (low byte, then high byte) without
  its line ending, reduced modulo 36³ and written as three base-36 characters (`0-9a-z`). Whitespace counts: re-indenting a line changes its
  hash.
- Partial reads (`offset`, `limit`) and the token-cap partial view use the same format with the real
  line numbers. The unchanged-file stub is unchanged.
- The display is `display: "hashline"` on the Read output (`ReadTextOutput`), so the formatting of
  a replayed result does not depend on the current setting.

## HashlineEdit

```json
{
  "file_path": "src/app.ts",
  "edits": [
    { "action": "replace", "anchor": "12:k3f", "end_anchor": "13:04z", "content": "  return items.length;" },
    { "action": "insert_after", "anchor": "20:9qa", "content": "// done" },
    { "action": "delete", "anchor": "31:x0c" }
  ]
}
```

- `action` is `replace` (the lines from `anchor` through `end_anchor`, or the one line), `delete`
  (the same range, removed), `insert_before` or `insert_after` (`anchor` only). `content` is the new
  text, lines separated by `\n`; it is required for replace and inserts, and must not repeat the
  `N:xyz|` prefixes (a content line that starts with one is rejected with a hint). At most 100 edits
  and 1 MiB of content per call.
- **Anchor resolution**, for each anchor against the file as it is now:
  1. Line `N` exists and has hash `H`: the anchor is that line.
  2. Otherwise, when this task holds a view of the file (a full or partial Read, the file as written
     by the last Edit or HashlineEdit, or the view an earlier HashlineEdit call started from; newest
     first, at most four earlier views per file) in which line `N` had hash `H`, that snapshot is aligned with the current file line by line (longest common subsequence).
     If the snapshot's line `N` is still present unchanged, the anchor is its new line. If it was
     changed or removed, the anchor is **rejected**: "Line N (H) changed since you read it."
  3. Otherwise the nearest line with hash `H` within 200 lines of `N` is used; two equally near lines
     reject the anchor as ambiguous; none rejects it as not found.
- An `end_anchor` must resolve at or after its `anchor`. Edited ranges must not overlap.
- **All or nothing.** Every anchor is resolved and every edit checked before anything is written;
  one failing anchor fails the call and changes nothing. The error names each failing anchor and
  shows the current hashline view around its line (3 lines each side) so the model can retry
  without another Read.
- Edits are applied from the bottom of the file up, so every anchor refers to the file as read. The
  file keeps its encoding and dominant line ending; the write is atomic with the revision read as
  expected revision.
- Unlike Edit, HashlineEdit does not require a prior Read and does not fail because the file changed
  since the Read: the anchors are the check. After the write the read state of the file is updated
  like after Edit.
- The result names the number of applied edits, how many anchors had moved and to where, and shows
  the new hashline view of each edited region (2 lines each side), followed by "(file state is
  current in your context — no need to Read it back)".

## Permissions, containment and secrets

- **Permission.** HashlineEdit uses the `edit` permission with Edit's risk level and side-effect
  scope: Accept edits allows it, plan mode and read-only profiles refuse it, project rules written
  for `Edit` match it on `file_path` (the same path rules as Edit, `specs/tool-approvals.md`), and
  hooks matching `Edit` match it. The approval shows the file-write prompt; the whole-file diff is
  not computed in the renderer, so the prompt shows the requested edits as the fragment preview.
  The Reviewer profile never offers it.
- **Containment.** `file_path` must resolve inside the task's workspace root after following
  symbolic links, like ApplyPatch; otherwise the call fails before reading.
- **Secret files.** A `file_path` that may contain secrets asks with the secret-file prompt first,
  because the result carries the file's lines (`specs/tool-approvals.md`, "Files that may contain
  secrets").
- **Approval reviewer.** `file_path` is checked against the reviewer's hard limits like Edit.
- Format after edits and language-server diagnostics wrap HashlineEdit like Edit.

## Result, timeline and checkpoints

The output carries `filePath`, `originalFile`, `content` and `structuredPatch`, so the timeline
shows the file diff and one workspace checkpoint records the file for undo and rewind, like Edit.

## Verification

- `apps/orvlet-cli/packages/core/test/hashline-edit.test.ts`: the hash and display, anchor
  resolution (exact, moved by unrelated edits through the snapshot, changed line rejected, removed
  line rejected, ambiguous and not found without a snapshot), ranges, inserts, deletes, overlap and
  order checks, all-or-nothing, CRLF, content with hashline prefixes, containment, secret file asks,
  permission (edit, plan mode refuses), offering by the model's edit format for each profile.
- `apps/orvlet-cli/packages/bootstrap/test/hashline-edit-acp.test.ts`: measured end to end with the
  ACP server and a scripted OpenAI-compatible model: the model reads in hashline display, lines are
  inserted above by another writer, the model's HashlineEdit with the old anchors applies at the new
  lines; then the anchored line is changed by another writer and the same kind of edit is rejected
  and the file is unchanged.
