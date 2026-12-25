# Failed turn notice with Try again

Ledger row 2165 (ThinkRail gap audit, clean-room from the behaviour in `apps/web/src/chat/SPEC.md`).

A turn that fails (the provider rejects the request, the reply is cut off by length, or the send is rejected)
leaves a notice in the transcript, inside the turn, so it is never folded into the worked history. The notice
says the turn failed and offers **Try again**.

## Behaviour

- The notice is shown for a turn whose header state is `failed` and that is not running. It sits inside the
  turn group, after its content, before the completion time.
- **Try again** appears only on the latest turn of the conversation. An older failed turn shows the notice
  without a button.
- Try again re-sends that turn's own prompt (its user input row and text) once through the existing
  `editUserQuery` rerun on the same branch; the button is disabled after the first press, so one press never
  sends twice. The rerun replaces the failed attempt, so a failed attempt already superseded by a later
  reply is gone after the transcript reloads.
- The notice says why the turn failed when the turn header carries a `failure` record. When a turn ends
  failed, the CLI projection writes `failure: { code, message }` on the turn header, taken from the same
  values it puts in `control.lastError`. Because the header is persisted in the transcript (and can be
  exported or shared), only these two fields are kept, and the message is redacted and bounded first:
  credential shapes, authorization headers, `key=value` secrets, home-folder paths and URL query strings
  are replaced by markers, whitespace is collapsed and the text is cut to 300 characters. `detail`,
  `underlyingErrorMessage` and the rest of `lastError` are never persisted. `code` is a free string, not
  a closed set.
- The UI shows the reason as a second line under the notice sentence: a short hint for a recognized code
  family (usage or rate limit, authentication, context too long, model unavailable, network) followed by
  the redacted message. An unrecognized code shows the message alone. A turn header without `failure`
  (older transcripts, or an older CLI) keeps the generic sentence only.
- Nothing changes for tool permissions, attachments (the rerun keeps the original attachments) or the
  composer's own error banner (`ChatErrorBanner`), which stays as it was.

## One recovery block

- The latest failed turn's notice also offers **Continue**, which sends the same single ordinary follow-up
  as the stopped-run banner (`STOPPED_RUN_CONTINUE_TEXT`, `specs/queued-prompts.md`, "Held queue"). Nothing is
  replayed and no retry is added.
- When both actions show, one line under the reason says what each does: Try again reruns the prompt from the
  start; Continue keeps the work so far and carries on. Each button carries the same meaning as a tooltip.
  When only Continue shows (the prompt cannot be edited), the line names Continue alone.
- Continue is offered under the same conditions as the stopped-run banner: not read-only, nothing running,
  no interrupted turn waiting, an empty queue, an empty composer and no usage-limit failure (the resume-at-reset banner owns
  that case). An older failed turn shows neither Continue nor the meaning line.
- While the latest turn shows its failure notice, the composer's stopped-run Continue banner is not shown, so
  the recovery choice appears once. The pane decides this from the loaded rows: the latest turn header is
  `failed`, not `controlOnly`, and the turn is not a marker-only timeline entry.

## Wording

Recovery labels name what they act on, so no two buttons read a bare "Resume": the held-queue banner says
**Resume queue**, the interrupted-turn banner **Resume turn**, the session picker **Resume session** and the
task list **Resume task**; the stopped-run banner and the failure notice say **Continue**. Context compaction
strings (`chat.contextCompaction.*`) use "compact" and "compaction" throughout, matching `/compact`. The
error-boundary fallbacks say that details stay in the local log, and the desktop restart button label comes
from the message catalog (`appError.restart`).

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2165/README.md` (provider
rejection) and `docs/parity-workstreams/receipts/w57-20261030/2165/` (a reply cut off by the output
limit after the three bounded continuations, a later failed turn that keeps the earlier notice without
a button, Try again once, and a reload that hides the superseded attempt).
Not run: a rejected-send failure separate from a provider rejection.
