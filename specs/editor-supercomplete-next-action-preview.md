# Predictive inline next-action preview (row 1246)

> Status: implemented; real Electron acceptance with a scripted local model recorded in docs/parity-workstreams/receipts/partial-desktop/1246.md. This document extends the existing edit-flow owner and
> the inline tab-completion projection without adding another model request or action executor.

## Goal

After edit-flow synthesis succeeds, show the first actionable prediction directly below the cursor's
line (a block inside that line, at most 60 characters wide and never wider than the editor, so its
controls stay visible in a narrow pane) with
a concrete, multi-line preview when the model can provide one. A prediction is categorized as an
edit, test, or build action. The sample helps the developer judge the next step before doing it.

The existing `IEditorCompletionService.synthesizeEditFlow` request remains the only prediction
request. Its existing consent, secret-file checks, request cancellation and revision rules continue to
apply. The descriptive sample does not change text, write another file, run a command, start a task, or
grant consent. The optional anchored edit below enters the existing explicit diff review.

## Owner and event order

```
FileEditor saves → useEditFlowStore → one existing synthesizeEditFlow request
                                      → validated structured step
                                      → inlineNextActionSource current revision/draft check
                                      → CodeMirror inline projection
```

- `useEditFlowStore` remains the single owner of edit-flow results and revisions.
- The shared `editFlowStepSchema` and `parseEditFlow` own validation of optional action kind and
  preview text. The synthesis prompt asks for these fields in the same answer as the current intent
  and remaining steps.
- The renderer projects only the first step of a current successful synthesis. Existing saved-text
  equality, workspace key, guest-edit, selection, completion-priority, request/revision, dismissal,
  and disposal conditions remain in force.
- Opening a suggested path remains an explicit click and must pass the existing Local Host real-path
  check before navigation.
- The preview is model output and is rendered as text. It is never interpreted as HTML or executed.
  A build preview is descriptive shell text only; there is no run button. Anchored edits offer the
separate explicit review control defined below.

## Edit history as intent and revert guard

The synthesis prompt states that the tracked diffs are deliberate: `+` lines are what the developer
wants and `-` lines are what they chose to remove, and the model must never suggest undoing,
reverting or restoring them. The sentence deliberately gives no example next steps: in the quality
runs below, a version that listed examples ("after a rename update the remaining uses") primed a
30B model to invent "update the callers" steps for edits that had no callers.

The Host also enforces this after parsing (`dropRevertingEditFlowSteps` in
`packages/shared/src/editorEditFlow.ts`, applied in `synthesizeEditFlow`). A step is dropped when it
has an anchored edit whose meaningful changed lines (trimmed; lines without a letter or digit are
ignored) only remove lines the developer added and only add lines the developer removed, in the
step's file or, for a step without a path, in any tracked file. Guest-typed files are not the
developer's own edits and never count. Steps without an anchored edit are not judged. When every
step is dropped the result is `empty`, so no widget appears. The guard sends no request and keeps
the existing single-request rule.

## Prediction quality

`tests/fixtures/edit-flow-prediction-quality.row1246.mjs` runs realistic hand-edit flows (rename then
callers, new parameter then call sites, new function then test, new field then construction site,
callback to async then caller, half-finished parameter rename, and the editor fixture's own edits)
through the product prompt, parser and guard against a real local model on llama-server, beside the
previous prompt without the guard. Each flow states what a useful first step is; results are recorded
with the raw answers and reviewed by hand. Receipts record useful and not-useful counts per model.

## Result fields and bounds

An edit-flow step may include:

- `kind`: `edit`, `test`, or `build`; optional for compatibility with older persisted/in-flight
  answers. The default presentation is a general next action.
- `preview`: optional plain text sample, up to 2,000 characters and 60 lines. Edit and test previews
  are code samples; build previews are command samples. The preview may be absent when the model
  cannot give a useful, grounded sample.

Existing title, detail and path limits and parsing rules are unchanged. An invalid kind is omitted.
Oversized previews are bounded before they enter renderer state. Empty previews are omitted.

## Interface

The inline widget keeps the "Suggested next action" label and title. When present, kind is shown as a
small text label and the preview is shown in a bounded, multiline `pre` block below it. Optional
detail and explicitly checked path navigation remain available. **Dismiss** dismisses the current
request as before. The preview uses text-only DOM APIs so model text cannot introduce markup. The
widget remains hidden in all cases where the existing source reports no current action.

## Failure and compatibility

Older model answers without `kind` or `preview` continue to produce the current title/detail/path
preview. Invalid optional fields do not discard an otherwise valid step. No new failure state,
retry, model call, host operation, persistence format, or migration is introduced.

## Verification

- Shared pure tests cover prompt shape, kind validation, preview trimming/bounds, empty/missing fields,
  and compatibility with existing answers.
- The editor completion service test confirms one existing synthesis answer returns its validated
  kind and multi-line preview without a second model request.
- A real CodeMirror view test confirms a multi-line sample is rendered as text, the title/path and
  dismissal behavior remain correct, stale and blocked actions stay hidden, and no command is
  executed.

- Real app with a real model: `ORVLET_TEST_NEXT_GGUF=<local .gguf> node --import tsx
  tests/fixtures/editor-real-app.mjs` runs the next phase against llama.cpp's `llama-server` on its
  own loopback port with reasoning off. Saves in two files must produce the model's first step
  beside the cursor; an anchored edit, when the model returns one, must open the diff review and
  Accept must change only the draft. The model's answer is recorded, not pinned.

## Anchored edit review

The existing synthesis may return an optional `edit: { original, replacement }` on an edit or test
step for the currently tracked file. Each string is bounded to 2,000 characters and 60 lines;
original must be nonempty, replacement may be empty for deletion. Invalid or oversized edit fields
are omitted as a whole, never truncated into a different patch. Line endings are normalized to LF,
while indentation and trailing whitespace are preserved.

The renderer offers **Review edit** only when the original occurs exactly once in the unchanged saved
editor text, the path names this tracked file, and the current synthesis is eligible under the
existing owner, revision, guest and sent guards. Review opens the existing inline edit diff panel
with a captured draft and replacement. It sends no model request and changes no file. Explicit
Accept replaces that range through the existing editor handle as one undoable draft change; Reject
leaves the draft unchanged. The panel rechecks captured draft identity and the originating synthesis
on Accept. A newer synthesis/revision, disposal, edit/undo, save or reload refuses acceptance.
The model sample alone cannot identify a replacement range. Build actions and other-file steps
have no Review edit control. This supports bounded snippet replacements, not whole-file prediction
or insertion into an ambiguous/empty anchor. Existing optional previews remain text-only.
