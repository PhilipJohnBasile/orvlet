# Claude data-export ZIP import

## Scope and compatibility evidence

The existing **Import task…** dialog accepts a user-selected Claude conversation export ZIP and
creates selected conversations as ordinary local tasks. No Claude account, download request or
provider is required. [Claude's export documentation](https://support.claude.com/en/articles/9450526-export-your-claude-data)
(8 July 2026; checked 27 September 2026) confirms that exports contain conversation and account
data, but does not publish a stable archive/JSON schema. Compatibility is therefore defined by the
recognized data shapes below. Synthetic fixtures prove those shapes; they do not establish support
for every historical or future Claude export. Unknown layouts are refused with an actionable error.

The recognized archive contains exactly one file named `conversations.json`, at its root or below
one wrapper directory. Its JSON value is an array of conversations with a unique nonempty `uuid`,
optional `name`, optional `created_at`/`updated_at`, and `chat_messages`. Each message has a unique
nonempty `uuid`, a `sender` of `human` or `assistant`, and textual `text` or `content` text blocks.
Recognized attachment extracted text is imported as labeled text, never as a local file or URL to
fetch. Tools, reasoning and unsupported content are reported in the preview; no tool is replayed and
no artifact is claimed reconstructed. Account information, project settings and other archive
entries are not applied or extracted.

Flat conversations preserve message array order. When parent pointers are present, all non-root
messages must have a resolvable parent. Empty/null and the all-zero UUID represent a root. Cycles,
duplicate IDs, orphaned parents and mixed ambiguous layouts reject that conversation. Each leaf is
an independently selectable branch, with a branch label when there is more than one. Alternative
assistant answers are never silently joined into one history. Invalid conversations remain visible
as unavailable preview entries; the user may choose other valid conversations. There is no automatic
choice of a supposedly newest or preferred branch.

## Ownership and flow

`Import task… → selected archive → owning Local Host inspection → immutable preview token →
explicit selection → existing importTaskBundle → imported-history session/create → task index/UI`

- The window's existing `IOrvletTaskService` owns inspection and commit through runtime-validated
  methods. The UI uses its normal hook and platform file picker, not filesystem APIs.
- Inspection reads a bounded snapshot of the selected local file, validates it, and stages converted
  bundles in that Host. A random token, SHA-256 and canonical workspace key bind the review to its
  original immutable input and destination. A read-only loaded-source lease from the window Local Host must match the exact
  admitted local project; inspection never starts an Agent or opens a workspace. The source lease
  is checked again after reading and before each task creation; changed owners require new review.
  This admission does not require a provider or an already running Agent. On explicit Import only,
  task-bundle history creation may start the existing Agent storage owner through its read-only client
  path. It does not enable model execution; ordinary new-task creation and turns keep their existing
  provider/model readiness gates. No parallel storage implementation is introduced. Changing or deleting the file afterwards cannot change
  what Import creates. A token cannot be applied to another workspace or Host.
- Staging lasts 15 minutes, at most two previews per Host and a bounded total text size. Disposal
  clears staging. Replacing the selected file releases its old preview. The UI shows an expired or
  disconnected preview as an error and requires inspection again.
- Commit accepts only the selected branch IDs of that preview. A synchronous admission guard stops
  double submission. Each branch runs through the existing `importTaskBundle` implementation, which
  revalidates the bundle and creates an inert `importedHistory.source = "taskBundle"` task. No second
  task persistence path, renderer-created transcript or alternative session owner is introduced.
- Successful results are retained on the preview for the current Host lifetime. Retrying the same
  selection returns those existing task IDs rather than duplicates. Individual failures remain
  retryable and are displayed alongside successful imports. The trusted owner records each task ID
  immediately after durable session creation, before task-index projection or UI notifications, so a
  later projection failure cannot make a retry create another task. An admitted batch may finish after
  its preview deadline; new submissions must still have an unexpired preview. Host shutdown can interrupt a commit;
  created tasks remain ordinary persisted tasks, and the next process does not resume importing.
- The destination is a currently selected local project. Remote identities/sessions are unsupported
  for this import flow; they are never reduced to a filesystem path. The existing model-selection
  choice for a new task may be supplied by the caller, but nothing in the export selects a model,
  permission mode, profile, hook, MCP server, project instruction or approval.
- Every imported task starts with the existing untrusted-history notice, identifying Claude's
  conversation export. Text uses the existing import redaction. The source kind `claude-web` is an
  additive task-bundle value; old task bundles retain their meaning.

## Archive and content limits

All reads are asynchronous. Inspection reads no more than 100 MiB from the chosen file, even if it
changes during reading. ZIP validation reuses the existing read-only central-directory validation;
no entry is extracted. Refuse encrypted, multi-volume, ZIP64, duplicate, symlink/special-file,
unsupported-compression and unsafe absolute/traversal entries. The archive has at most 10,000 entries
and at most 500 MiB declared total uncompressed content. Only the selected conversations JSON entry
is decompressed, asynchronously, with a 20 MiB output limit, actual length and CRC validation and
fatal UTF-8 decoding. Multiple candidate files, unsupported wrapper depth or a non-array JSON root
are explicit errors. A malformed entry cannot become an empty successful import.

The converter caps conversations at 1,000, messages at 5,000 per conversation, branches at 128 per
conversation, total preview rows at 1,000 across the archive, and total staged bundle text at 40 MiB.
The serialized preview payload is at most 2 MiB. Each row exposes at most 16 deduplicated warning
categories with counts, a 256-character clearly labeled text excerpt and bounded metadata; the
UI paginates rows in groups of 50. Exceeding any aggregate limit rejects inspection visibly, never
silently drops branches or rows. Consecutive messages with the same role must fit the existing
100,000-character imported-message limit after merging, so this flow never silently invokes that
older import path's truncation fallback. Individual messages and titles obey task-bundle
limits. Oversized or malformed conversations are reported rather than silently truncated. A message
with both nonempty legacy text and text blocks must agree, or the conversation is ambiguous. Empty
messages and unsupported blocks are counted as warnings; an entirely empty/unsupported conversation
cannot be imported. Inspection errors contain categories/indices, not private message bodies or
credential values. No private archive content is logged.

## User interface

The file picker in **Import task…** continues to support existing JSON/JSONL formats. A selected ZIP
shows its filename, archive hash, compatible conversation/branch rows, message counts and warnings.
Rows start unselected; Select all applies only to compatible branches. Each compatible branch has an
expandable 256-character excerpt and omission notes, not a complete transcript preview. **Import selected** is explicit and disabled with no valid selection,
while an operation is active, or when the destination changed. Results expose which task was created
or which branch failed; opening a created task is explicit. Closing the dialog does not delete tasks.

## Acceptance

1. Parser fixtures cover flat/text-block variants, Unicode, timestamps, branching, reordered tree
   input, cycles/orphans/duplicate IDs, unknown content, ambiguous text, limits and redaction.
2. ZIP fixtures cover stored/deflated data, CRC failure, bounds/expansion abuse, malformed UTF-8,
   duplicate candidates, traversal and symlinks. No extraction or external request occurs.
3. Host tests prove immutable review, workspace/token isolation, expiration/disposal, double-submit
   admission, retry receipts, partial failures and delegation to the existing inert import owner.
4. Actual Electron acceptance selects a ZIP through the real dialog, reviews/selects branches,
   imports through the real Host, observes the resulting task histories, and reopens them in a new
   application process with no configured provider. Verify no model request or tool execution during
   inspection/import, unchanged original archive and no unexpected extracted files.
5. Existing single-task bundle import tests remain passing. Report fixture provenance and exact
   supported shapes separately from an actual vendor-generated export, if one is available.


## Qualified evidence — 27 September 2026

The source desktop acceptance runner is `node --import tsx scripts/verify-claude-data-export-ui.mjs`.
The final receipt is `orvlet-acp-test-evpEc4/receipt.json` in the disposable system temporary directory.
It passed all five acceptance groups, with two distinct Electron process IDs (34844 and 35165), zero
model turns, and no renderer errors. The source archive SHA-256 was
`f18420bd8fb62c53a213f0bdcd221d49b9a3cc1ceffb10eaf7728fd310a74b96`.

The actual project menu, platform file-selection route, Host ZIP inspection, branch selection,
ordinary task creation, and transcript views were exercised. Rapid double submission and a later
explicit retry retained exactly two task IDs. One unsupported conversation remained visibly
unavailable. A traversal archive was refused. The read-only original archive bytes stayed unchanged;
no archive files were extracted and the inert tool record did not create its marker. A genuinely
new application process reopened the same task IDs and the other branch's independent transcript.
No provider was configured in either application process. The fixture controls only the native
file-picker result; it does not replace task services, storage or UI components.

An earlier run (`E6RHOX`) failed because inspection incorrectly required an Agent runtime, and the
existing task-bundle creation path required a ready model. The fix uses the loaded Local Host source
lease for inspection and the existing read-only Agent storage path for explicit inert history
creation. A focused regression separately proves that ordinary task creation still requires model
readiness and does not start a storage process when unready.

The focused service/parser/archive suite passes 40 tests, including existing task-bundle and MCP
bundle regressions. The UI hook suite passes two tests covering StrictMode, rapid submission,
owner changes, stale completion, preview release and unmount. The focused parser fixtures qualify
the recognized synthetic flat/tree shapes; the desktop receipt qualifies the parent-linked branch
import and durable task flow. No authentic vendor-generated
account export was supplied; unknown historical/future export formats, remote import and packaged
release qualification remain outside this receipt. This is not a claim that every possible Claude
export or unsupported content block can be reconstructed.
