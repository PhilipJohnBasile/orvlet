# Elicitation answer attachments (row 3142)

Status: implementation specification for `ElicitationDialog`. This file states the behavior
before the change and separates what the current application can prove from what it cannot.

## Behavior

An agent `AskUserQuestion` custom answer can carry files. The answer surface shows **Attach
files** and accepts pasted files or images. Files with a host path are referenced where they are;
pasted bytes are stored through the existing `IPlatformService.createTempTextAttachment` operation
with the file's name and MIME type. Each question keeps its own attachments, up to 100, and the
answer text the agent receives ends with:

```text
Attached files:
- /stored/path/one
- /stored/path/two
```

The same 20 MB per-file limit as the composer applies. A file over the limit is shown as refused
with the composer's reason; it does not become a stored path. Submitting is blocked while any
attachment is still uploading. A storage failure keeps the whole draft (the typed answer and the
other attachments), shows the failure reason, and offers Remove and, while the picked/pasted source
is still available in this dialog, Retry. A failed entry is never silently omitted from a submitted
answer.

## Question capability and choice-only surfaces

`OrvletElicitationRequest`/`OrvletElicitationQuestion` have no `allowCustom`/`freeText` flag. A
native `AskUserQuestion` option set still accepts a custom answer, so having options is not
choice-only. `ElicitationDialog` is the custom-answer surface; plan approval is an approval and
shows no attachment control.

Genuine schema choice-only forms (MCP and ACP elicitations) are routed separately by
`renderMcpElicitationInteraction` to `McpElicitationForm`/`McpElicitationUrl` before
`ElicitationDialog` is considered. Those surfaces have no attachment control. The shared protocol
and question schemas are not changed and no renderer-only capability flag is invented.

## Limits and admission ordering

- The limit is 100 attachments per question. Admission is computed against the current draft inside
  the state transition, not against a render-time snapshot, so two picks or pastes in one turn
  cannot pass the limit. Overflow extras are not added; overflow known from the rendered count is reported.
- Pasting and picking both call the same admission path. Pasted images use the stored-bytes path.
- A pending upload is part of the draft state (`uploading`). Submission checks every question, not
  only the visible one. An `uploading` entry blocks submission with a wait message.
- A `failed` entry also blocks submission. The draft is not discarded and the entry offers an
  explicit Remove; Retry is offered only while the source `File` is still retained by this dialog.
- Upload start and completion are side effects of the draft state. A completion patches only an
  attachment id that still exists under the current question key and request identity; a stale
  completion after Remove, question replacement, or request change does nothing.

## Ownership

The dialog's draft state is the single owner of the answers and their attachments for the live
request. Draft changes are saved through the existing `onFormDraftChange`/session-store draft path
and are removed through that path when the request is no longer pending. The component keeps only
transient references to the picked/pasted `File` objects needed to start/retry an upload; these are
not a second attachment store and are cleared on removal, question replacement, and unmount.

No new API, schema, service, runtime import, renderer cache, filesystem deletion, or upload route is
introduced.

## Revert semantics

Reverting the task through public conversation rewind removes discarded answers and their stored
paths from the active transcript and from the provider context assembled after a cold reload. The
local draft for a request that is no longer pending is likewise removed. The original picked file
is user-owned and is never deleted. Managed temporary bytes are not physically deleted here because
this UI does not own their lifecycle; the requirement is proven as active answer/reference/context
removal, not byte cleanup. A locally stored pathname is not a claim that a remote workspace can read
the file.

## Failure and migration boundary

- No attachment control on plan approval or on MCP/ACP choice-only forms.
- No submission while an attachment is uploading or failed.
- No arbitrary renderer pathname is used to delete anything.
- No retry of a source that is no longer retained; the remaining path is Remove and attach again.
- Existing question navigation, keyboard handling, permission arming, and plan-approval answers are
  unchanged.

## Verification

Mounted tests cover picked files and pasted images, two-question isolation, a controlled unresolved
store blocking submission, a rejected store preserving the draft with Remove/Retry, the per-question
100 limit including same-turn batches, the composer size limit, choice-only/plan-approval absence,
and stale completion after removal or request replacement. The standalone Electron fixture uses a
disposable profile, a scripted `AskUserQuestion` loopback, the actual provider tool result, original
file bytes, a pasted image, two questions, a public conversation rewind, a cold reload of the same
task, and the next provider request excluding the discarded answer and paths. The fixture records
the choice-only MCP branch as a mounted proof rather than faking an MCP server; plan approval is the
public no-attachment control.

## Root corrections after independent review

Explicit single-choice selection preserves that question's attachment list while switching the selected answer. Pending and failed attachments still block final submission; ready paths accompany the selected option. Selecting an option does not silently remove files.

Transient upload/retry source refs are reconciled against the committed admitted attachment IDs after each draft commit, before upload effects start. Overflow files excluded by atomic100admission are released rather than retained outside the singular draft owner. React state updater functions stay pure.
