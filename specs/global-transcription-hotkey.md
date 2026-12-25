# Global dictation shortcut (dictate into any app)

## Goal

A system-wide shortcut dictates into whatever app is in front: press it, speak, press it again, and
the text appears where the cursor is. Speech is recognized on this Mac with the transcription engine
chosen in Settings → Voice, exactly as for the composer (`specs/voice-input.md`): Apple's on-device
recognizer, the Orvlet Engine, or local Whisper with Silero VAD
(`specs/voice-silero-whisper-v153-row1124.md`). Nothing leaves the Mac, and the transcript goes to no
model, task, log or other app's model context: only into the app the user dictated into, or the
clipboard. Off by default. Replaces the earlier planned "Global Audio Transcription & Streaming
Sessions" design, whose simulated implementation was removed on 2026-09-29.

## Settings

Settings → Voice → **Dictate into any app** (desktop, macOS only):

- `globalDictationShortcutEnabled` (default `false`) and `globalDictationShortcut` (an Electron
  accelerator, default `CmdOrCtrl+Alt+'`). Registered with the same global shortcut registration as
  Quick Entry and the voice mode shortcut (`createQuickEntryShortcutRegistration`): suspended while
  a shortcut is being recorded, and a shortcut macOS or another app already owns is reported as
  unavailable ("That shortcut is in use").
- When enabled, the setting includes a recorder for changing the accelerator. It rejects invalid
  combinations and conflicts with Orvlet window shortcuts or another enabled global shortcut before
  saving. Main reports whether this exact shortcut is registered, in use, invalid or unsupported on
  this platform.
- The section explains: "Press <shortcut> anywhere to start dictating, again to stop, or Esc to
  cancel. The text is typed into the text field you were in when Orvlet may control this Mac
  (Accessibility, granted in Computer Use); otherwise it is copied so you can paste it with ⌘V."

## Owner and order

Main owns the global dictation (`packages/desktop/src/main/voice/globalDictation.ts`): it is a
session of the one voice controller with a Main-owned session owner (id `-2`, like the wake-word
listener), so it never runs at the same time as a composer dictation or voice mode (a new session
cancels the older one, as today). No window or task is involved.

1. First press: `controller.start(GLOBAL_DICTATION_OWNER)` with the usual preferences (language,
   punctuation, dictionary, microphone, engine). A refusal is shown as a notification with the
   helper's message (for example "Microphone access is needed …") — the microphone permission is
   never requested from here; the macOS prompt can only come from Settings → Voice.
   The microphone indicator shows "Dictation". At the same press Main notes the app in front
   (`frontmostAppForDictation`, the Computer Use helper's `frontmostWindow`, which needs no
   permission): the text may only be typed into that app.
2. Second press (or the ten-minute limit): `controller.stop(...)`. A press while startup or result
   delivery is in progress is ignored; no second global dictation session starts before delivery
   settles.
3. **Esc cancels.** While the dictation listens, Main registers Esc as a system-wide shortcut
   (`globalShortcut`, released as soon as the dictation stops, is cancelled or fails; if Esc cannot
   be registered, only the second press ends it). Esc cancels the helper's session: the recording
   is dropped and nothing is typed, copied or reported.
4. On `ended` with text: the text is delivered (below). A cancelled or empty session delivers
   nothing ("Nothing was heard."). An `error` ends it with the error's message as a notification
   and delivers nothing, the partial text included: a lost microphone (helper protocol 5,
   `audio_device_lost`: "The microphone was disconnected or changed, so voice input stopped."), a
   helper that stopped, or a failed engine transcription.

## Delivery

Through the Computer Use helper's existing methods (`specs/computer-use.md`), with the same policy
as window capture (`specs/appshots.md`):

- `permissions` is a **preflight** (`AXIsProcessTrusted`): it never shows a prompt.
- When Accessibility is granted, `frontmostWindow` names the app in front. If it is Orvlet itself,
  or an app Computer Use never touches (password managers, Keychain Access and the rest of the
  forbidden list), nothing is typed. Nothing is typed either when it is not the app that was in
  front at the first press (the user switched apps while speaking).
- **Only into a focused text field.** `focusedTextInput { app: "pid:<pid>" }` (Computer Use helper
  protocol 5, Main only, Accessibility read only; it never focuses, clicks or types) classifies the
  app's focused element: `editable` (an enabled text field, text area, combo box or search field
  with a text selection or a settable value, or a web or custom editor that keeps a text selection
  and lets it or its value be set), `secure` (a password field) or `none` (nothing focused, a list,
  a canvas, a button…). Only `editable` is typed into; elsewhere typed characters could act as
  shortcuts. A password field is never typed into.
- Then `insertFocusedText { app: "pid:<pid>", text }` (Computer Use helper, Main only, additive to
  protocol 5) puts the text into the focused element (at most 10,000 characters). Line breaks become
  spaces, so dictation never presses Return in the app in front.
  1. It measures the element first: its character count (`AXNumberOfCharacters`, or the length of
     its value) and its selected range, in UTF-16 units.
  2. When the element's `AXSelectedText` is settable, it sets it to the text: the selection is
     replaced at the cursor without any key event. The insertion has landed when, within 400 ms, the
     count grew by the text's length minus the replaced selection and the cursor sits right after
     the text (when the app leaves the inserted text selected, the helper moves the cursor after
     it). Nothing changed means the element ignored it, and step 3 types instead. Any other change
     is `unverified` and nothing is inserted again on top of it.
  3. Otherwise it types the text as keystrokes into the app in front, which Main has just checked is
     the dictation's app. It raises the app only when it is not active, and then waits 250 ms for
     the window to settle; it does not raise an already active window, which could move the focus
     while the first keys arrive. The helper stops when another app comes to the front. Afterwards
     it measures again (up to 1.5 s): a count that did not grow by exactly the text is `unverified`.
  An `unverified` result is copied as well ("Dictated text copied. Press ⌘V to paste if any of it
  is missing. (Orvlet could not confirm that all of it arrived in <app>.)", code
  `typing_unverified`), so text that did not arrive is not reported as typed. Background: in the
  owner check of 2026-10-18 Notes received "…otes works too" for "Dictation into Notes works too.":
  the first 16-character keystroke chunk was lost, and the delivery still reported it as typed.
  An older helper without the method answers `unknown_method`, and Main then uses `typeText`
  (keystrokes, unmeasured) as before.
- **Revocation.** Accessibility is checked again after typing. Keystrokes posted without it are
  dropped silently, so when it was turned off meanwhile the text is copied as well ("Accessibility
  was turned off while typing, so the text may not have arrived.").
- Otherwise (no Accessibility, Orvlet, a forbidden app or another app in front, no text field or a
  password field selected, no helper, a typing error), the text is **copied** to the clipboard and
  a notification says "Dictated text copied. Press ⌘V to paste." with why it was not typed. The
  transcript is never logged.
- **Voice test mode.** An unpackaged build reading `ORVLET_VOICE_TEST_AUDIO_FILE`
  (`specs/voice-input.md`) never types into another app: global dictation only copies and does not
  start the Computer Use helper. One exception, for acceptance runs that prove typing into real apps:
  the same unpackaged build with `ORVLET_VOICE_TEST_DICTATION_TYPING=1` as well delivers exactly as a
  normal run does (`isGlobalDictationTypingSuppressed`, `voiceTestMode.ts`). A packaged app ignores
  both switches.
- **Log.** Main logs each outcome, never the text: `[global-dictation] listening`, `typed into
  <app>`, `copied (<code>)` with the typing result's code (`accessibility_missing`, `app_changed`,
  `no_text_field`, `secure_field`, `typing_unverified`, …), `start refused (<code>)`, `ended (cancelled)`, `nothing
  heard` and `ended with an error (<code>)`.

## Verification

`tests/desktop-global-dictation.test.ts`: the Main global dictation with the real voice controller
and a fake voice helper process speaking protocol version 2 with a scripted audio source
(`tests/fixtures/fake-voice-helper.mjs`) — press/press delivers the final text, a missing microphone
permission notifies without any permission request, cancel and empty results deliver nothing — and
the delivery with a fake Computer Use helper client: typed into the frontmost app when
Accessibility is granted (preflight only, no `requestPermission`), copied when it is not, when
Orvlet or a forbidden app is in front, or when typing fails; the shortcut registration applies the
setting and is macOS only.

Real app, two apps (`tests/fixtures/global-dictation-two-apps-real-app.row335.mjs`, macOS, run
deliberately through the exclusive lane because it brings other apps to the front): the source-built
desktop app on a disposable home with the shortcut turned on, Settings → Voice on Local Whisper with
Silero VAD, the bundled Orvlet Engine, and `say` recordings fed through the voice test mode with
`ORVLET_VOICE_TEST_DICTATION_TYPING=1` (never the microphone). The shortcut and Esc are pressed as
system-wide key events (`global-dictation-keys.row335.py`, CoreGraphics; the running terminal's
Accessibility permission, never asked for). The run checks: the transcript is typed into a TextEdit
document and into a Script Editor document at the cursor, read back through the Accessibility API;
switching to the other app while speaking copies instead (`app_changed`) and leaves the first
document unchanged; Esc while listening types and copies nothing; a second launch with
`ORVLET_VOICE_TEST_MICROPHONE=denied` refuses the first press with a notification and starts no
session and no helper. Clipboard contents are restored afterwards.

Owner check (not run: it needs the microphone and a revoked Accessibility permission): with the
packaged app, turn the shortcut on, press it in TextEdit, speak, press again, and confirm the text is
typed; revoke Accessibility and confirm it is copied instead (the copy-on-denial path is covered by
the unit test with the fake helper).
