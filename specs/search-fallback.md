# Search fallback chain

When the agent's `Grep` finds nothing, the reason is often a detail of the search, not the absence of
what it looks for: the case differs, the text is a file name rather than file content, or the answer
is in the user's own documents. Instead of a bare "No files found", Grep escalates through broader
searches and reports each one in the same tool result, so the model (and the user reading the
transcript) sees what was tried.

Reference: Hermes' tool fallback escalation (ripgrep → find → semantic search).

## Behavior

The chain runs only when a Grep search completed with no match at all (no files, lines or counts,
not truncated, and no file withheld as possibly secret) and was not paged with `offset` (paging past
the last result is not a miss). Steps run in order; the chain stops at the
first step that finds something.

1. **Ignoring case.** When the pattern contains letters and `-i` was not set: the same pattern,
   path, `glob`, `type` and `multiline` with case ignored, listing matching files.
2. **File names.** When the pattern contains a run of at least three name characters (letters,
   digits, `_`, `-`, dotted parts; the longest run is used): files under the same path whose name
   contains it (`**/*<word>*`, like Glob).
3. **Knowledge collections** (`specs/knowledge-collections.md`). Only when `KnowledgeSearch` is one of
   the tools offered to the model in this session, no project deny rule refuses `KnowledgeSearch` for
   these words (checked through the executor's permission service with the project rules; if the
   check is unavailable or fails, the step does not run), and the Host offers knowledge search: the pattern's
   words, with regular expression syntax removed, searched in all collections visible from this
   workspace. Only locations are listed (file, page, lines, collection), never passage text:
   passages are untrusted data, and the model reads them with `KnowledgeSearch` if it wants them.
   Without collections the step is not reported; a failed search is reported with its reason.

Each result lists at most 20 entries per step, with the total. Files that may contain secrets are
left out of every step (`specs/tool-approvals.md`). The model-visible text is appended after "No
files found" / "No matches found":

```
The pattern matched nothing, so broader searches were tried:
- Same pattern, ignoring case (parseConfig): nothing found
- File names (**/*parseConfig*): 1 found
  src/config/parseConfig.test.ts
```

The structured output carries the same steps in `fallback.steps` (`step`, `query`, `found`,
`results`, `note`). Grep stays read-only and needs no approval; the fallback reads only what Grep and
Glob may read, under the same path, and never changes anything.

## Verification

- `apps/orvlet-cli/packages/core/test/grep-fallback.test.ts`: the real Grep tool over a temporary
  folder with the Node file system adapter (ripgrep): a case-only miss is found by the first step
  and stops the chain; a name-only miss is found by the file-name step; a miss everywhere reaches the
  knowledge step (a recording port) only when KnowledgeSearch is offered, and lists locations
  without passage text; a deny rule on KnowledgeSearch (real permission service) or a missing check
  skips the knowledge step; paging with `offset` runs no fallback; secret files are left out; a
  successful search runs no fallback.
