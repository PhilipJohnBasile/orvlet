# Edit suggestions in the file editor (additions and deletions around the cursor)

> Status: implemented for the file editor. Builds on AI completions (`specs/inline-tab-completion.md`),
> which only insert text at the cursor.

## Goal

While the user edits a file, the model proposes an **edit of the lines around the cursor**, not only
text to insert: it can add lines, delete lines and rewrite lines above or below the cursor (for
example, finishing a rename the user started on one line, or updating a call after its signature
changed a few lines up). The proposal is a preview: deleted lines are struck through in place and
new lines appear as ghost text below them. **Tab** applies the whole edit as one undoable change;
Escape or any other change dismisses it. Nothing is sent unless the user turned it on.

## Settings (Settings → Appearance → File editor, renderer-local)

- **Edit suggestions**: off by default. It has an effect only while **AI completions** is on and uses
  the same model, the same disclosure of which provider and model receive code, and the same
  per-provider consent for a remote endpoint (`specs/inline-tab-completion.md`, "Settings"). The
  row says "Also suggests changes to the lines around the cursor, from your recent edits in this
  file."

Multi-file Edit Flow project diffs have a separate provider grant. The explicit Edit Flow prompt
stores its provider id in `editFlowConsentProviderIds`; this broader grant also permits inline
completions and edit suggestions for that provider. Pre-split `completionConsentProviderIds` values
are ambiguous because older versions wrote both cursor-only and Edit Flow approvals there. They stay
available to inline completions for compatibility, but they are not migrated to the broader list;
Edit Flow asks the user before sending project diffs until its separate grant is recorded.

## Ownership and event order

```
renderer: ghostText extension (codemirror/ghostText.ts) + editSuggestions (codemirror/editSuggestions.ts)
  owns: the edit history of this editor (last 5 typed changes), the one in-flight edit request, the
        shown edit suggestion
    │ IEditorCompletionService.suggestEdit({ requestId, workspace, fileName, languageId, before,
    │                                        region, after, cursor, recentEdits, … })
    ▼
Local Host: EditorCompletionService
  owns: model resolution, consent check, the prompt, the request, cancellation, parsing
    └─ chat path only: IOrvletAgentService.generateWorkspaceText (the agent runtime's model layer), so
       it works with the Orvlet Engine, any OpenAI-compatible endpoint (local or remote) and cloud
       providers alike; provider credentials, the privacy filter, headers and proxies apply as for chat.
```

1. A change made by the user (typing or deleting, `input.*` or `delete.*`, not undo, a remote change
   or a change with several cursors) at a single cursor records the change in the edit history and
   resets the edit timer to the **Completion delay** plus 150 ms. When it fires and no ghost text is
   shown, the extension sends one edit request. Moving the cursor without editing, a selection,
   Escape, blur, a composition (IME) or Vim normal mode clears the timer. There is never more than
   one edit request per editor in flight; a new one cancels the previous one.
   - **Never alongside a completion.** While a completion request of the same editor is in flight,
     the edit request waits: the timer is re-armed for half the delay, at most 3 times, after which
     this pause sends no edit request. A completion shown meanwhile also stops it.
   - **Typing or moving cancels.** A user change or a cursor move while an edit request is in flight
     cancels it at once (`cancel({ requestId })`, which aborts the model request); its answer is
     never shown.
   - **Rate limit.** An editor sends at most one edit request per 1.5 s; a timer that fires sooner
     is re-armed for the remaining time.
   - **Secret files.** An editor whose file the Host refuses (the real-path check of
     `specs/inline-tab-completion.md`, "Files that may contain secrets") attaches neither completions
     nor edit suggestions, and the toolbar says "AI completions are off for files that may contain
     secrets." `suggestEdit` requests carry the absolute `path` and the Host checks it before sending.
2. The region is the cursor's line with up to 5 lines above and 10 below (at most 3,000
   characters, cut at line boundaries). `before` is up to 4,000 characters above the region and
   `after` up to 2,000 characters below it (both cut at line boundaries). `cursor` is the offset of
   the cursor in the region.
3. `recentEdits` are up to 5 of this editor's own recent changes, newest last, each as the changed
   lines before and after (at most 400 characters each side). Only edits typed in this editor since
   it was opened are sent; they are kept in renderer memory and dropped with the editor.
4. **Stale-result rule.** A suggestion is shown only when the document is exactly the one it was
   requested for (the same document and cursor). Any later change drops it; an arriving result for
   an older request id is ignored. The same request-id ownership check applies to promise rejection:
   a cancelled, replaced or destroyed request cannot publish an error or clear a newer request's busy
   state. Only the current in-flight request may clear its busy state and show a failure reason once
   in the editor's status row; there is no retry.
5. A completion (insert-at-cursor ghost text) that is showing wins: an edit suggestion that arrives
   while ghost text is shown is dropped.

## Host operation `suggestEdit` (`IEditorCompletionService`, channel `editor-completions`)

- Runtime-validated (`packages/shared/src/editorEditSuggestions.ts`): `requestId`, `workspacePath`,
  `workspaceIdentity?`, `fileName` (a base name), `languageId`, `before` ≤ 4,000, `region` 1–3,000,
  `after` ≤ 2,000 characters, `cursor` 0…region length, `recentEdits` ≤ 5 of `{ before ≤ 400,
after ≤ 400 }`, `remoteConsentProviderId?`.
- Results: `{ status: "ok", region, providerId, modelId, latencyMs }` (the rewritten region, which
  differs from the original), `{ status: "empty", latencyMs }` (the model kept the region), `{ status:
"cancelled" }`, `{ status: "unavailable" | "needs-consent" | "failed", message }`.
- The request's `path` is checked by the Host before anything is sent (real path inside the project, a
  regular file, not a hard link, no secret name on the path or real path); a refused file answers
  `{ status: "unavailable", message: "AI completions are off for files that may contain secrets." }`
  (the same rule for `complete`).
- A provider whose endpoint is not on this Mac or the local network is refused unless the request
  carries its id as `remoteConsentProviderId`, after explicit project-diff consent in Edit Flow.
- One `generateWorkspaceText` call, `querySource: "editor_edit_suggestion"`, `maxOutputTokens`
  1,024, a 20 s deadline, the request's abort signal. The prompt contains the file's base name, its
  language, `before`, the region between `<|editable_region_start|>` and `<|editable_region_end|>`
  with `<|cursor|>` at the cursor, `after`, and the recent edits as small before/after blocks. The
  instruction: rewrite only the editable region to make the edit the user is most likely to make
  next, consistent with their recent edits; keep everything else unchanged; answer with the
  rewritten region between the same two markers and nothing else; if no change is needed, answer
  with the region unchanged.
- Parsing (`parseEditSuggestion`, pure): the text between the markers (a missing end marker takes
  the rest; no start marker takes the whole answer), without a surrounding code fence and without
  `<|cursor|>`. Line endings are normalized to `\n`. An answer longer than 3 times the region plus
  2,000 characters, or equal to the region, is no suggestion. A rewrite that deletes more than
  half of a region of 4 or more lines and adds nothing is refused as "empty" (a model that lost
  the region must not delete the user's code). Collapse guard: a rewrite that keeps fewer than half
  the lines of a region of 8 or more lines is no suggestion (answered as "empty") unless one of the
  request's recent edits itself removed lines (its `after` has fewer lines than its `before`). A model
  that lost track of a long region (row 1066: 7 lines kept of 49) must not offer to delete most of it.
- Code and suggestions are never logged; request ids, sizes, latency and outcomes may be.

## Preview and keys (`codemirror/editSuggestions.ts`, an original CodeMirror extension)

- The suggestion is shown as the minimal set of changed lines (`diffEditRegion`, pure: a line diff
  of the region and its rewrite with the common first and last lines trimmed). Each removed line gets
  the `cm-edit-suggestion-removed` line decoration (struck through, the error color at low
  opacity). The added lines of a hunk are one block widget below its last removed line (or above
  the next kept line for a pure addition), in the editor font with the success color at low opacity
  and a leading `+`. A small label "⇥ Apply edit" is shown at the end of the first changed line.
  Everything is `aria-hidden`; a polite live region announces "Edit suggestion available, Tab to
  apply".
- **Tab** replaces the region with the rewrite in one undoable change (`userEvent:
"input.complete"`) and puts the cursor at the end of the last changed line. **Escape** dismisses it.
  Typing, deleting, moving the cursor off the region or any other change dismisses it.
- The Tab priority in the editor is: completion ghost text, edit suggestion, the import or jump
  hint (`specs/inline-tab-completion.md`), a next-edit location (`specs/next-edit-suggestions.md`),
  the delimiter jump, indentation.

## Speculative decoding

Edit suggestions are one model request per pause; when the chosen model is an Orvlet Engine MLX
model loaded with a draft model (`specs/orvlet-engine-runtime-parity.md`, "Draft models"), the
engine drafts and verifies the rewritten region's tokens like any other request. See
`specs/speculative-edits.md` for what is and is not implemented.

## Verification

- `tests/editor-edit-suggestions.test.ts`: request validation and limits, the prompt (markers,
  cursor, recent edits, no path), `parseEditSuggestion` (markers, fences, cursor marker, unchanged,
  runaway and region-losing answers), `diffEditRegion` (additions, deletions, replacements, common
  lines trimmed).
- `packages/services/test/editorCompletionService.test.ts`: `suggestEdit` through a fake text
  generator: consent for remote providers, cancellation, timeout without retry, empty and failed
  answers.
- `tests/editor-edit-suggestions-runtime.test.ts`: the Host service's `suggestEdit` wired to the
  agent runtime's real `generateWorkspaceText` and the real OpenAI-compatible model adapter against
  a scripted fake model server on `127.0.0.1` (chat completions), checking the request the server
  received and the suggestion returned.
- `packages/ui/test/editSuggestions.test.ts` (jsdom, real CodeMirror): the request after a typing
  pause with the recent edit, removed-line decorations and the added-lines widget, Tab applies one
  undoable change, Escape and typing dismiss, the stale-result rule, ghost text wins. Deterministic
  delayed-rejection controls cover cancelled, replaced and destroyed requests, preserve a newer busy
  owner, and retain the current request's error feedback.
- Real app: the isolated Electron run with a scripted fake model on `127.0.0.1` shows an edit
  suggestion that deletes and adds lines, and Tab applies it.
