# Hold-to-dictate in any text input (ledger row 2674)

## Goal

Holding the primary mouse button still in a text field starts the app's existing on-device dictation
(`specs/voice-input.md`); releasing it stops dictation and inserts the transcript at the caret. It
works in every enabled, writable text `<input>`, `<textarea>` and contenteditable editor of the
app, including the composer. No new speech engine, helper, permission or network path is added.

## Audit of what already existed (before this row)

- Dictation (row 3, `specs/voice-input.md`): Main owns the helper and one session; the renderer's
  `useDictation` hook drives `begin(pushToTalk)` / `stop()` / `cancel()` through `IPlatformService`.
  It was bound only to specific fields (composer, Quick Entry, review comment) and to keyboard
  shortcuts and mic buttons. Audio is never kept (`specs/voice-input.md`, "Recent dictations").
- Missing: a pointer gesture, and a dictation target for an arbitrary field. This row adds both.

## Behavior

- Setting: Settings -> Voice -> **Hold to dictate** (`voiceHoldToDictate`). **Default off.** Decision:
  a press-and-hold in text fields is a new gesture that could surprise users who hold the button for
  other reasons (selecting, long-press menus), so it needs an explicit opt in even when dictation
  works. macOS desktop only, like all voice input (`Root.tsx` mounts the host only there).
- Gesture (`lib/holdToDictate.ts`, pure): the primary button held for 600 ms with at most 4 px of
  drift starts a hold. A click released earlier, a drag-select (movement beyond 4 px), a non-primary
  button, a modifier chord, an IME composition, a password/checkbox/number input, a disabled or
  read-only field and any element under `data-hold-dictate="off"` never start one.
- Start: `HoldToDictateHost` calls `useDictation().begin(true)`; permission, language and error
  handling are the existing ones (a problem shows the existing notice). A visible indicator
  ("Listening... release to insert", then "Transcribing...") is shown at the bottom of the window.
- Release: `stop()`. The final transcript is inserted once at the caret (or replacing the selection)
  remembered when the hold began; a space is added unless the caret follows whitespace
  (`dictationPrefix`). Partial results are not written mid-gesture, so controlled and Lexical editors
  see one real `input` event (`execCommand("insertText")`, with a native-setter fallback).
- Escape, window blur, pointer cancel or a new press during a hold cancels dictation and inserts
  nothing. The click that follows a hold is swallowed. Releasing before the helper has started cancels
  the session (nothing is inserted).
- Privacy: only the transcript string reaches the page; the host and target write nothing to
  storage and keep no audio. The helper holds audio in memory only for the session and Main keeps
  text, never audio (`specs/voice-input.md`).

## Executed / Not run

Executed in this change (see the row receipt for exit codes): unit tests for the gesture
(`packages/ui/test/holdToDictate.test.ts`), jsdom tests for the mounted host with a fake voice
platform (`packages/ui/test/holdToDictateHost.test.tsx`, including a no-storage assertion), the
real-app fixture `tests/fixtures/hold-to-dictate-real-app.row2674.mjs` (source Electron on a
disposable profile; the unpackaged test switches feed a synthetic audio file and scripted transcript,
so no microphone or TCC prompt is used), typecheck, lint, architecture check, English check.

Not run: a real microphone with real speech (owner hardware and TCC grant); real Apple speech
recognition of the held audio; hold-to-dictate inside a Lexical composer with rich formatting.
