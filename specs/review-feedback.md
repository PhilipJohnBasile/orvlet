# Review feedback: comments, artifact review and code search

The user reviews what the agent produced (artifacts, plans, diffs, code) and sends precise feedback.
This document covers three pieces that share one comment model:

1. **Review comments** on artifacts, plans, diff lines and code lines, kept with the task.
2. The per-project **artifact review policy**, a pause point in the runtime.
3. **`/codesearch`**, a workspace code search whose result lines take comments.

Plan editing and `/grill-me` are in `specs/plan-approval.md`; editable approval scopes are in
`specs/tool-approvals.md`.

## 1. Review comments

### Model

A review comment (`packages/shared/src/review-comments.ts`, runtime-validated with zod) is
`{ id, anchor, body, status: "open" | "resolved", createdAt, updatedAt, sentAt? }` with one anchor:

| Anchor `kind` | Fields | Created from |
| --- | --- | --- |
| `artifact` | `path`, `quote` (may be empty: the whole artifact), `versionHash?` | a text selection in a Markdown or Mermaid artifact, or **Comment on artifact** for any artifact |
| `plan` | `toolCallId`, `quote` | a text selection in the plan side pane |
| `diff` | `path`, `startLine`, `endLine`, `side` (`additions` / `deletions`), `code` | the diff line menu's **Comment…** |
| `code` | `path`, `startLine`, `endLine`, `code` | a `/codesearch` result line |
| `json` | `path`, `pointer` (RFC 6901), `line`, `value` | a node of a JSON / JSONC file in the file preview tree (`specs/json-tree-preview.md`) |
| `element` | `path`, `documentKind`, `documentSha256`, `target` (text range, sheet cell, slide object or image region) | the `/feedback <path>` pane (`specs/element-feedback.md`) |
| `image` | `path`, `point?` (`x`, `y` fractions 0-1), `keep?` | the Image canvas (`specs/image-canvas.md`); delivered only by the canvas, never by **Send comments** |

Limits: `body` 1–4,000 characters, `quote`/`code` at most 2,000 characters (longer selections are
cut with "…"), paths at most 1,024 characters, at most 500 comments per task (adding the 501st is
refused with "This task has 500 comments. Delete resolved ones first.").

### Ownership and persistence

- **Owner:** `IReviewCommentService` on the host that owns the workspace
  (`packages/services/src/reviewComments/`), reached through the workspace's own services
  (`useWorkspaceServices(path, remoteSessionId, workspaceIdentity)`), exactly like artifact versions.
  A remote workspace keeps its comments on the remote host; the window Host's remote connection
  collection registers that host's `IReviewCommentService`. Main holds no comment state.
- **Store:** `<orvlet data root>/review-comments/v1/<taskKey>.json` (`{ version: 1, comments }`),
  `taskKey` as for artifacts (the task id when it matches `[A-Za-z0-9_-]{1,128}`, otherwise a
  SHA-256 prefix). Writes are atomic (temp file + rename) with mode 0600, are serialized per task and
  hold the file's lock, so window Hosts sharing the data folder do not interleave changes.
  An unreadable file is set aside as `<taskKey>.json.corrupt-<time>` and never overwritten silently.
  The file is plain JSON unless **Encrypt artifacts and review comments** covers review comments
  (`specs/encrypted-storage.md`, "Artifact and review encryption"): then it is a sealed file bound
  to its task, opened only by this store, and a file that cannot be opened is reported locked and is
  never set aside or replaced. Transcript encryption alone does not encrypt it (the Encryption
  settings say so).
- **Persistence:** comments survive relaunch; they belong to the task id, so a renamed task keeps
  them. Deleting a comment is permanent; resolving is not.
- **Operations:** `list`, `add`, `update` (body or status), `remove`, `markSent`, and for element
  comments `elementSnapshot`, `resolveElements` and `reanchor` (`specs/element-feedback.md`). Every
  request is validated; an unknown id is refused with "The comment no longer exists."

### Interface

- **Comments pane.** A side-pane tab ("Review comments") per task lists Open comments first, then
  Resolved, each with its anchor (artifact path and quote, plan quote, `path:line` with code), the
  body, **Resolve** / **Reopen**, **Edit** and **Delete**. It opens from the `/comments` app command,
  from the toast shown after a comment is saved (**View comments**), and from the artifact pane's
  **Comments** button.
- **Adding.** Selecting text in a Markdown/Mermaid artifact or in the plan pane shows a floating
  **Comment** button; it opens a field and **Save** stores the comment. HTML, SVG and image
  artifacts render in the sandboxed webview, whose selection the interface cannot read; they offer
  **Comment on artifact** (anchor with an empty quote). The diff line menu's **Comment…** dialog has
  **Save for later** (stores it as a review comment) next to the existing send button (which sends
  that one comment at once, as before, without storing it).
- **Sending.** **Send N open comments** sends every open comment not yet sent (or, with
  **Send all open**, every open comment) to the task as one message through the existing steer path
  (`sendText`, `requestedDelivery: "guide"`: it joins a running turn or starts one). The message is
  structured feedback:

  ```text
  Address these review comments. Say which ones you addressed.

  # Artifact and plan comments:
  ## Note 1
  Artifact: docs/report.md
  Quote:
  > …
  Comment:
  …

  # Code comments:            (diff and code anchors, the composer's code comment format)
  ## Comment 1 …
  ```

  The code comment block comes last because the transcript renders a trailing code comment block as
  code comment cards; the notes stay visible as text.

  After an accepted send the comments get `sentAt`; they stay open until the user resolves them.
  A refused or failed send changes nothing and shows an error.

### Re-anchoring (row 2046)

Code anchors and diff anchors on the added side follow the file's current text
(`packages/shared/src/review-comment-reanchor.ts`, pure). The Comments pane reads each file through the
workspace's file service (at most 512 KiB, text only) and resolves every such comment: the quote still
at its stored lines is **anchored**; the quote appearing exactly once elsewhere is **moved** (the label
shows the new line and a "moved" badge); a quote that is gone or ambiguous is **outdated** (an
"outdated" badge, the original snippet stays shown). The state is derived on read and never changes
`status` or `sentAt`; unreadable files keep the stored anchor. Deleted-side diff, artifact, plan and
element anchors are not moved.

### Sent comments and review conversations (row 2056)

A comment with `sentAt` is a read-only record: the Comments pane offers no Edit or Delete for it (only
Resolve / Reopen), and nothing clears `sentAt`. The transcript shows a review delivery as one compact
line rebuilt from the message itself (`summarizeReviewDelivery`): "Sent 3 review comments on file.ts", or
"Sent 3 review comments" when more than one file is involved.

**One review conversation per file.** **Send** groups the chosen comments by the file they are about
(`groupCommentsForDelivery`; plan comments belong to no file and still go to the task the pane belongs to).
For each file the message goes to the chat that last received comments about that file
(`existingReviewChat`, from the comments' `deliveredTo`) while it still accepts the message; otherwise a new
chat of the workspace is created (`createSession`, first input = the message, then `renameSession` to
"Review: <file>") through the workspace's own connection, so a remote workspace's chat lives on its Host.
Delivered comments get `sentAt` and `deliveredTo` (the chat's task id) only after that chat accepts; a refusal
leaves them drafts and shows the reason. The delivered message names the review task and lists each comment id
(`# Review conversation`).

**Resolving.** The agent of a review chat has the tool `ReviewCommentResolve` (`reviewTaskId`, `ids`; at most 50),
registered only where the owning Host keeps review comments. It asks the Host with the reverse request
`interaction/resolveReviewComments` (agent → owning Host, like SearchSessions). The Host
(`IReviewCommentService.resolveDelivered`) resolves a comment only when its `deliveredTo` equals the asking
session; every other id comes back refused ("This comment was not delivered to this chat." or "The comment no
longer exists.") and nothing else is touched. The workspace in the request must equal the runtime's own. The
Comments pane reads the comments again when the window regains focus, so a resolution made while a chat worked
shows up.

### Rejected sends (row 2057)

A comment is marked sent only after the task accepts the message (`accepted` or `duplicate`). When it
does not (no model, no credentials, a detached or leased task), nothing is marked, the comments stay
drafts and the pane shows the reason (`describeSteerRejection` in `lib/diffCommentSteer.ts`: the
acknowledgement's own message when short, otherwise a sentence chosen from its reason code) followed by
"The comments stay unsent." The same reason helper serves the diff-comment and fix-request sends.

### Files and the Review flag (row 2108)

The Comments pane lists the files its comments are about (plan comments belong to none)
(`lib/reviewComments.ts`, `summarizeReviewFiles`; `review/ReviewFilesList.tsx`). Each file has a flag:
accent while an unsent draft is open, muted once only sent comments remain, and an empty ring when all its
comments are resolved. A file whose comments are all resolved stays listed until the viewer ticks **Done**
(kept per task in browser storage); an unresolved file cannot be marked done. A file tab (a code-viewer file tab) shows a **Review** flag with the same states (`review/ReviewFlagContext.tsx`; the side pane provides the active task).

### Markdown selections (row 2077)

Selecting text in a rendered Markdown artifact and commenting saves a `code` anchor with the raw file's
line range and those lines as the quote, instead of an `artifact` quote, when the selection can be found
in the source (`lib/markdownSourceLines.ts`: the selected words, in order, ignoring Markdown syntax; if the
selection ends in a fenced code block or a table, the range ends after the whole block so the card sits
below it). A selection that cannot be found (text from a rendered image alt, for example) keeps the
`artifact` quote anchor. Test: `packages/ui/test/markdownSourceLines.test.ts`. The comment card is drawn in the preview right after the block that ends the range (`artifacts/MarkdownInlineComments.tsx`: rendered top-level blocks are matched to source blocks by order; when the counts differ the cards sit at the end). Text selected inside a code block or table (a shadow root) is read through that root's own selection (`review/SelectionCommentLayer.tsx`).

### Failure semantics and privacy

Paths and counts may be logged; comment bodies, quotes and code are not. Nothing contacts the
network. A host that does not provide the service (an older remote host) hides the comment actions.

## 2. Artifact review policy

A per-project setting decides whether the agent pauses after it writes an artifact file:

- **Always ask me to review artifacts before the agent continues** (`always`)
- **Review only for changes over N lines** (`overLines`, N from 1 to 100,000, default 50)
- **Never** (`never`, the default; existing behavior)

### Storage

The policy is stored with the project's permission rules in the agent's store on the machine that
runs the workspace (the project ruleset's `artifactReview` field: `{ mode, minChangedLines? }`),
read and written through `permissions/rules/get` (result field `artifactReview`) and
`permissions/rules/update` (optional `artifactReview`; the rules digest still guards the rules).
A missing or invalid value reads as `never`. Settings → Command sandbox → **Permission rules** has an
**Artifact review** group (three choices, the line count, **Save**) that edits it for the active
project, with the same digest guard as the rules.

### Runtime pause point

- **Owner:** the tool executor (`core/src/tool/executor/artifact-review-pause.ts`). After a
  successful Write, Edit or MultiEdit whose file is an artifact kind (`.html`, `.htm`, `.svg`, `.md`,
  `.markdown`, `.mmd`, `.mermaid`), after the PostToolUse hooks and before the result is returned to
  the turn loop, the executor reads the project policy. Changed lines are the `+`/`-` lines of the
  tool's `structuredPatch`, or the line count of the content for a new file.
- When the policy asks (`always`, or `overLines` with changed lines above N), the executor emits a
  permission request for the pseudo-tool `ArtifactReview` (input `{ file_path, changedLines }`,
  options policy `artifact-review`) through the same broker as tool approvals and **waits**. The
  model does not get the tool result, and no other tool of the turn runs, until the user answers.
- The prompt reads "Review <file> before Orvlet continues?" with **Continue** and **Request
  changes** (free text) and a link to open the file as an artifact. Continue adds "The user reviewed
  <file> and approved it." to the tool result. Request changes adds "The user reviewed <file> and
  asked for changes: <text>" (the tool result stays a success: the file was written). Declining
  without text, cancelling or a failed request adds "The user did not approve <file>. Stop and wait
  for the user's instructions." and stops the turn after this result.
- Modes do not skip it: Full access, plan mode and automations still pause, because the setting says
  "always". The approval reviewer never answers it, it offers no "always" option and no Full access.
- Subagents and workflow actors ask in the parent task like other approvals.
- ApplyPatch, `ast_edit` and shell commands that write files are not covered (they are not one
  artifact file); the setting says so.

## 3. `/codesearch`

- `/codesearch <pattern>` is a desktop app command (like `/cost`): it searches the task's workspace
  and opens the results in a side-pane tab; nothing is sent to the model.
- **Engine:** the agent's own file system adapter (`FileSystemPort.searchText`, the same bundled
  ripgrep the Grep tool uses, falling back to its JavaScript engine), through the protocol method
  `workspace/codeSearch` routed like other workspace requests, so a remote workspace is searched on
  its host. Params `{ workspace, pattern (1–500), glob?, ignoreCase?, literal? }`; at most 500 matching
  lines, 300 characters of text per line; `.gitignore`/`.orvletignore` rules of ripgrep apply, and
  files that may contain secrets (`isSecretFilePath`) are left out with a count, as for Grep.
- **Results pane:** lines grouped by file (`path:line` and the line text). Each line has
  **Comment**; saving stores a `code` comment on the task (section 1), and the pane shows
  **Send N comments to the agent**. **Search again** re-runs the query; an invalid pattern or a
  failed search shows the error and never retries.
- It needs an open task (the results tab belongs to the task, like artifacts); in a draft it says
  "/codesearch needs an open task." `/comments` opens the task's comments pane the same way. A CLI or
  custom command of the same name wins over both.

## Verification

- `packages/services/test/reviewCommentStore.test.ts`: add/list/update/resolve/remove, limits,
  persistence across instances, corrupt file set aside, task key hashing.
- `tests/artifact-encryption.test.ts`: encrypted review comment files, locked
  access without the key, and ciphertext moved between tasks refused.
- `packages/ui/test/reviewFeedback.test.ts`: feedback message building (notes, then the code
  comment block the transcript parses), unsent selection, `/codesearch` and `/comments` parsing, the
  scope editor offer and recent calls, the step editor model and step statuses, the edited plan in
  the answer, and the review policy's line field.
- `apps/orvlet-cli/packages/core/test/artifact-review-pause.test.ts`: policy parsing, changed-line
  counting, the pause asks and waits (Continue, Request changes, decline stops the turn), `never`
  and small changes do not ask, Full access still asks, non-artifact files never ask.
- `apps/orvlet-cli/packages/bootstrap/test/review-feedback-broker.test.ts`: `/codesearch` results,
  secret files left out, literal and invalid patterns; the artifact review options and "Request
  changes" mapping.
- `packages/shared/test/review-comment-reanchor.test.ts`: anchored, moved, outdated, ambiguous and
  non-movable anchors; status and sent mark untouched (row 2046).
- `packages/ui/test/reviewFeedback.test.ts` also covers delivery summary, read-only sent comments, rejection reasons and the per-file flag (rows 2056, 2057, 2108).
- `packages/ui/test/reviewSendRejected.row2057.test.tsx`, `reviewScopeHook.row2106.test.tsx`; real app: `tests/fixtures/review-comments-real-app.row2046.mjs` (receipt `docs/parity-workstreams/receipts/thinkrail-20261026/electron-comments/`).
- `packages/services/test/reviewCommentResolve.test.ts` (Host rule), `apps/orvlet-cli/packages/core/test/review-comment-resolve-tool.test.ts` (tool, port, registration), `tests/fixtures/review-chats-real-app.row2056.mjs` (real app: per-file chats, resolution, refusal, reuse; receipt `electron-review-chats/`).
