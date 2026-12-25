# Pull-request review feedback as revision-bound project memory (row 1714)

## Goal

A reviewer's resolved comment on a pull request is project knowledge ("reject empty keys in
`Store.set`"). With the user's explicit choice, Orvlet saves such comments as project memories
(`specs/agent-memory.md`) bound to the commit and the definition (symbol) they addressed. A bound
memory is recalled only while that definition is unchanged; once it changes the memory is
suppressed. Every recall says which comment, which commit and which match caused it.

Before this row no memory spec covered review comments: `specs/agent-memory.md`,
`specs/memory-auto-recall.md`, `specs/memory-review-corrections.md`, `specs/memory-snapshots.md`,
`specs/memory-reorganize.md` and `specs/verified-repair-memory.md` store what tasks learn, user
edits and repair outcomes, never pull-request review threads, and no memory is bound to a symbol.

The approach follows an earlier project's `graph-memory` (`review_ingest.py`,
`github_ingest.py`, `temporal.py`, `explain.py`, `symbol_diff.py`; MIT): review threads become
source-bound memory with the reviewed commit, superseded evidence leaves the default context, and
a memory can explain where it came from. The code is Orvlet's.

## Ownership and flow

```text
Settings → Memory → Learn from pull request reviews (renderer, memory only)
  └ IMemoryService.previewReviewFeedback  (Local Host: reviewFeedbackMemory.ts)
       GitHub adapter (getReviewThreads, GraphQL through gh or the saved token) + Git + code map parser
  └ IMemoryService.saveReviewFeedback → IOrvletAgentService.reviseProjectMemory
       memory/revise { action: "retainReviewFeedback", bindings } → CLI memory store (the only writer)
recall (MemoryRecall, automatic recall, MEMORY.md index, pinned, history redaction): CLI runtime
  reads each bound file and checks the symbol before showing the memory
```

- The CLI memory store stays the only owner of the memory folder; the Host only builds bindings and
  relays the user's choice, like Settings review revisions (`specs/memory-review-corrections.md`).
- Local projects only: a remote identity is refused ("Review feedback memory works for local
  projects only."); an attached remote Host offers no preview.
- Opt-in: nothing is read from GitHub until the user presses **Read resolved comments** for a pull
  request number, and nothing is saved until the user presses **Save N as project memories** with
  the comments they kept checked.

## Binding (Host)

1. `getReviewThreads` (GitHub GraphQL `reviewThreads(first: 100)`: `isResolved`, `resolvedBy`,
   `path`, `originalLine`, the first comment's id, author, body, URL and `originalCommit`; the pull
   request's title and `headRefOid`). Unresolved threads are counted and never used.
2. For each resolved thread: the file at `originalCommit` and at the pull request's head are read
   from the local clone (`git cat-file -p <commit>:<path>`, read trust). The code map's Tree-sitter
   parser (TypeScript, JavaScript, Python, Rust, Java) finds the innermost definition containing
   `originalLine` at the commented commit; the definition with the same qualified name and kind at
   the head is the bound symbol: `{ name, kind, signature (first line), startLine, endLine, sha256 }`
   where the hash covers the definition's lines, each right-trimmed, joined with `\n`.
3. A thread is skipped with its reason when it has no readable first comment, its file is in another
   language, a commit is not in the clone ("fetch the pull request first"), the line is not inside a
   definition, or the symbol no longer exists at the head. At most 50 bindings per preview.
4. Binding record (`reviewFeedbackBindingSchema`, `packages/shared/src/review-feedback-memory.ts`):
   repository, host, pull request, comment id, URL, author, resolved-by, body (≤ 2,000 characters),
   bound commit (head), commented commit, repository root on this Mac, path, line, symbol.
5. Save sends the bindings to the CLI folder for the project, named exactly as the CLI names it
   (`<slug>-<16 hex>` of `workspaceIdentity?.trim() || workspacePath`); the CLI creates the folder if
   this is the project's first memory.

## The memory

Name `review-<repo>-<pr>-<comment id>` (≤ 64 characters; saving again updates it), type
`feedback`, layer `semantic`, author `user` (the user chose it), description "Review of
`<symbol>` (`<path>`): <comment>", a body that quotes the comment with **Why** and **How to
apply**, and `metadata.reviewFeedback` = the binding. The secret and exclusion guards of the store
apply as to any memory.

## Recall

Before any view is built, the runtime reads `root/path` of every review memory and checks its
symbol (`checkReviewBinding`): **unchanged** when a line equal to the signature starts lines whose
hash equals the bound hash (a moved but unchanged definition is unchanged); **changed** when the
signature is found but the text differs; **missing** when the file or signature is gone.

- Only unchanged review memories are shown by MemoryRecall, automatic recall, the `MEMORY.md` index
  and pinned memories. A changed or missing one is suppressed from all of them (fail closed: a
  memory that was not checked is suppressed too), and a recalled block already in a running task's
  history is replaced by the "changed after it was recalled" notice at the next turn
  (`specs/memory-review-corrections.md`). Settings review keeps listing it.
- Each recalled block carries `review_comment="<url>"`, `commit="<sha>"` and `symbol="<name>"`
  and the line "From review comment <url> by <author> on <repo>#<pr>; bound to <symbol> in <path>
  at commit <sha12>; match: the symbol is unchanged since then (sha256 <12>, now at line <n>)."
  The automatic-recall marker adds the same line for each review memory it names.

## Verification

- `apps/orvlet-cli/packages/core/test/review-feedback-memory.row1714.test.ts`: saving through
  `memory/revise`, MemoryRecall and automatic recall (reminder and marker) and the index with the
  comment, commit and match; a moved unchanged definition still recalled at its new line; a changed
  or renamed definition suppressed from recall and the index but kept in Settings review; the
  project's first memory folder created on save.
- `packages/services/test/reviewFeedbackMemory.row1714.test.ts`: real Git and the real parser with
  a scripted GitHub answer: binding at the head after the fix, unresolved threads ignored, the skip
  reasons, remote refused, and save to the CLI's folder for the project.
