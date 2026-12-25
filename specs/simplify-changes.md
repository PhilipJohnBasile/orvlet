# Simplify changes (reviewed cleanup edits)

Ledger row 1655. Extends `specs/change-review.md` (the reviewer, its tools, ownership and event
order) and `specs/multi-agent-commands.md` (parallel reviewers on chosen models).

## Goal

From the Review pane the user can ask for a cleanup pass over the changes the pane shows. A
read-only reviewer looks at only the changed files for duplicated code, dead code and needlessly
complex logic and proposes edits. Each edit is shown as its own diff with **Accept** and **Reject**.
Only an accepted edit is written; a file the review did not cover is never written.

## Request and owner

- The same `workspace/reviewChanges` request as Review changes with `mode: "simplify"`; the files,
  limits, progress notifications, Stop (`workspace/cancelGenerateText`) and the 10-minute timeout
  are unchanged. An agent without the field refuses the request (strict schema) and the pane shows
  the error.
- Models: one reviewer on the review model (Subagent role, else Approval reviewer role, else the
  task's model), or 2–3 reviewers on the models the request names (`reviewers`), run at the same
  time. Edits proposed by more than one reviewer (same path and same search text) appear once.
- Tools: exactly the review allowlist (`Read`, `Grep`, `Glob`, `lsp_*`), workspace containment,
  build mode with a deny-all broker, at most 12 model requests. The reviewer never writes.
- Repository review rules are not loaded for this mode.
- Renderer state: the change review store, under the review key plus `\0simplify`, so a review and a
  simplify pass of the same source are independent. Memory only.

## Answer and validation (agent)

- The model answers one JSON object `{ "edits": [{ path, kind, title, body, search, replace }],
  "summary"? }` (`kind`: `duplication`, `dead-code`, `complexity`, `reuse` or `other`; an unknown
  kind becomes `other`). The same answer tolerance as Review changes applies; an answer that is
  not such an object fails the pass. At most 20 edits; an edit whose replacement equals its search
  text is dropped and counted.
- Each edit is validated before it is returned (`validateSimplifyProposals`):
  - its path must name one of the request's files (the changed files); otherwise it is dropped
    (`outside-changes`);
  - the file must resolve inside the workspace after following symbolic links (`outside-project`)
    and be readable as text up to 1 MiB (`unreadable`);
  - the search text must occur exactly once in the current file (`not-found`, `ambiguous`);
  - the unified diff of the edit must fit in 40,000 characters (`too-large`).
- Result: `findings: []`, `simplifyEdits: [{ id, path, kind, title, body, search, replace,
  startLine, endLine, patch }]`, `summary?`, `droppedCount` (invalid answers plus validation drops),
  model, usage, cost and counts as for a review. Logs carry counts and drop reasons, never code.

## Applying (renderer)

- **Accept** applies that one edit through the workspace's own `IFileService` (a remote workspace's
  file is written by its remote Host): read the file, apply the edit to the text as it is now (the
  search text must still occur exactly once; CRLF files keep CRLF), and write with the SHA-256 of
  the version that was read. A file that changed in between conflicts and nothing is written ("The
  file changed while the edit was applied; nothing was written. Try again."). An edit whose path is
  not one of the reviewed files is refused without reading anything.
- **Reject** only records the decision; nothing is written. Accepted and rejected edits stay listed
  with their outcome; a failed accept shows the reason and can be tried again.
- Edits of one file are validated independently; accepting one may make another stale, which is
  then refused at apply time with the reason above.

## Interface

- **Simplify changes** in the Review pane below Review changes (same sources and disabled reasons).
  While running: "Simplifying changes — {phase}" with **Stop**. Done: "N simplifications proposed"
  with the model, tokens and cost, and how many proposals were left out; each edit card shows the
  kind, title, file and line, explanation, its diff, and **Accept** / **Reject**.
- Every control is a button reachable by Tab; cards are `role="group"` labelled by their title.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/change-simplify.row1655.test.ts`: answer parsing, the
  validation rules on a real temporary repository (outside the changed files, a symbolic link out of
  the project, missing and ambiguous search text), the real protocol agent over stdio against a
  scripted model (`mode: "simplify"` returns validated edits, files are unchanged by the agent),
  parallel reviewers deduplicated.
- `packages/ui/test/changeSimplify.row1655.test.ts`: apply through a file-service double (only the
  accepted edit is written, with the read version; conflicts, stale search text and unreviewed paths
  write nothing; CRLF preserved).
- Real model (opt-in, nothing downloaded): a test repository with an introduced duplicate helper;
  a real local model proposes removing it, the accepted edit changes only that file.
