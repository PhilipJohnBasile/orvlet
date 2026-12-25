# Draft GitHub pull request review comments

## Goal

Let a user compose line-specific comments privately, then submit them in the same GitHub review as
the selected decision and optional review body. Drafting a line comment does not create a pending
review or notify GitHub; the only write is the explicit Submit action.

## Ownership and data flow

- The renderer draft store owns the decision, summary and staged comments for each workspace
  identity, canonical pull request URL and pull request number. Closing the dialog or reloading restores
  validated local drafts. Each draft retains the reviewed head so reopened inline targets and
  decisions require explicit reconfirmation against the loaded diff on a new revision. Successful submission clears matching
  submitted content only. Unstaged line input is transient. No draft content is logged.
- The owning Host's GitHub service reads the pull request's changed-file patches through the
  repository's existing GitHub CLI or saved-token transport. The renderer receives only file paths,
  status, and patch text; the GitHub token stays in the Host.
- The dialog parses unified diff hunks and offers comments only on lines that GitHub returned in a
  hunk. Added and context lines use the right side; deleted lines use the left side. Binary files,
  files without a patch, and lines outside the returned hunks do not offer a line-comment action.
- Each draft is `{ path, line, side, body }`. The UI sends all drafts with the review decision,
  review body, and the head commit captured when the dialog opened.
- The Host accepts at most 100 inline comments per review, each with a non-empty body no longer
  than 65,536 characters. Diff reads page through changed files; when the 3,000-file ceiling or a
  16 MiB patch-data safety bound is reached, the read fails visibly rather than showing a partial
  set as complete.

## Confirmation and ordering

1. Opening **Review…** captures the displayed head commit and reads changed-file patches for that
   pull request. A late result from a closed or reopened dialog is ignored.
2. Adding or removing a line comment updates only the local draft. No service write occurs.
3. **Review before posting** shows the decision, the body and the staged comments for confirmation (`specs/github.md`, "Submitting a review"); pressing the decision-specific posting button there is the confirmation that sends. The Host validates the event,
   review body, comment shapes, and head commit; re-reads the pull request; and refuses a moved head
   or a closed pull request before writing.
4. The Host sends one GitHub `POST /pulls/{number}/reviews` with `event`, `commit_id`, `body`, and
   the complete `comments` array. The GitHub CLI receives the JSON body over standard input; no
   shell is used. No line comment is posted separately and nothing is retried.
5. On failure, the dialog remains open and retains the body and all drafts. On success, it closes
   and the caller refreshes the pull request.

The review body rules remain unchanged: Comment and Request changes require a non-empty body;
Approve may have an empty body. Inline comments do not satisfy the review-body requirement.

## Bounds and failure behavior

- Diff reads paginate rather than silently omitting later files. A response that reaches the
  service's 3,000-file or 16 MiB safety bound fails as a whole; the UI reports the error and still
  permits a general review without inline comments.
- A file with no patch remains visible as non-commentable context when returned by GitHub.
- Inline comment bodies use the existing 65,536-character review-body limit. Invalid paths, line
  numbers, sides, empty comment bodies, or more than 100 comments are rejected by the Host before
  submission.
- A `head-moved` response keeps every draft and explains that the user must refresh and review the
  new commits. The Host never changes the user’s selected review event to compensate for a moved
  head.

## Migration boundary

This feature adds no database migration or Host storage. Existing GitHub credentials,
transport selection, owner/workspace routing, review body rules, and successful-review refresh
behavior remain authoritative.

## Host target validation and owner lifetime

The public inline-comment schema is strict and rejects extra properties, unsafe repository-relative
paths, non-positive or unsafe line numbers, unknown sides, and empty or oversized bodies. Before
posting inline comments, the Host fetches the bounded current changed-file patches and checks each
exact path, side, and line against the returned hunk ranges. It rechecks head and open state after
the diff read. Missing or truncated patches cannot authorize a target. Both transports use the same
validation and payload; a write transport is selected once and a failed write is never retried on
the other transport. Read-only transport fallback retains the existing authentication behavior.

The dialog freezes the owning service, workspace reference, pull request, and displayed head for
each opening. Workspace or pull-request replacement switches the private form to its own draft; background head
refreshes do not. Closed, replaced, or reopened forms ignore late reads and submit completions.
An unstaged inline body must be staged or discarded before submission. Draft removal is local.
Diff response JSON has a separate 24 MiB transport bound; decoded patches remain below 16 MiB
and the complete file list below 3,000 entries. Boundary hits refuse the whole read.

A target is authorized only after every hunk in its complete returned patch consumes exactly its
declared old/new line counts. An early visible target does not excuse a truncated or malformed
later hunk. The final successful head/open read supplies the authenticated transport for the one
POST, including a saved-token read fallback when installed gh is unauthenticated. The write itself
never falls back or retries. Transport/token evidence remains internal to the Host.

Changed files begin collapsed. A file's returned patch is parsed and its diff rows mounted only
when its ordinary details disclosure is open. Parsed rows are memoized by that patch and expansion
state, so typing private comments does not reparse all returned patches. Closing a file removes
its rendered rows. This adds no arbitrary patch/line truncation and changes no Host read bounds.
