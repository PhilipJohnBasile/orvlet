# Screen context for voice mode

## Goal

In voice mode (`specs/voice-conversation.md`) the user can say "look at my screen" and the model
sees the window they are looking at. The window is captured on this Mac with the window capture
(`specs/appshots.md`) and sent with that one utterance as an ordinary image attachment. Off by
default; it never asks macOS for a permission. Replaces the earlier planned design whose simulated
implementation was removed on 2026-09-29.

## Setting

Settings → Voice → **Let voice mode see your screen when you ask** (`voiceScreenContextEnabled`,
default `false`, desktop macOS only). The row explains: "When an utterance asks about your screen
('look at my screen', 'what's on my screen', 'see this window'), the window of the app in front is
captured and sent with it. Needs the Screen Recording permission, which Orvlet never requests from
here."

## When the screen is attached

Only when the setting is on **and** the utterance asks for it with an explicit phrase. The decision
is a pure function (`voiceUtteranceWantsScreen` in `packages/ui/src/lib/voiceScreenContext.ts`):
case-insensitive English phrases — "on my screen", "on the screen", "on screen" after "what's" or
"what is", "look at my screen", "see my screen", "at my screen", "this window", "what am I looking
at", "what's in front of me". The word "screen" alone ("the login screen is broken", "screen reader")
never attaches anything.

## Order (one owner at each step)

1. The task pane's voice mode decides to send an utterance (unchanged `decideUtterance`).
2. If the screen is wanted, the renderer asks Main once with the exact voice session ID:
   `captureVoiceScreenContext(sessionId)` (`orvlet:voice-screen-context`). Main accepts requests
   only from top-level Orvlet main and task renderers, and only while that same renderer owns that
   exact active conversation session. Main validates the session ID and the persisted opt-in before
   capture, then checks both again before returning an image; a closed window, ended/replaced voice
   session, or opt-out during capture drops the image. The window capture path preflights Screen Recording
   only (`CGPreflightScreenCaptureAccess`), never prompts, refuses Orvlet's own windows and forbidden
   apps, and caps the longer edge at 2048 pixels. Main keeps nothing.
3. The renderer uploads the image as an attachment of that task through the same attachment path
   as the composer (`uploadComposerAttachment` with the pane's `attachmentPut`) and sends the
   utterance with it (`handleSendText(text, { submission, attachments })`). The image is part of
   that one message only; the model's own image rules apply (a model without image input gets the
   provider-neutral image fallback of `specs/provider-neutral-models.md`).
4. When the capture or the upload fails, the utterance is sent **without** an image and a warning
   toast gives the reason, for example "The screen was not attached: Window capture needs the Screen
   Recording permission. …" (the window capture failure text).

Remote tasks: the capture runs on this Mac and the upload goes to the task's host like any
attachment; nothing else changes.

## Verification

`packages/ui/test/voiceScreenContext.test.ts`: the phrase decision; the orchestration
(`prepareVoiceScreenAttachment`) with a fake screen source and a fake upload — off, not asked,
captured and uploaded with the same voice session ID, capture refused (text still sent, notice),
upload failure — and that the capture function is the only screen access (no permission request
exists in its port). `tests/voice-screen-context-ipc.row967.test.ts` covers sender, opt-in, session
identity, and stale-capture rejection. `tests/desktop-voice-conversation.test.ts` covers the
controller's exact active-conversation owner/session predicate. `tests/appshots.test.ts` covers
`captureFrontmostWindow` (preflight only, Orvlet and forbidden apps refused).

Real-app acceptance without Screen Recording or a microphone:
`tests/fixtures/voice-screen-context-real-app.row967.mjs` runs the source-built app on a disposable
home with the voice test audio file (`ORVLET_VOICE_TEST_AUDIO_FILE`, a `say` recording read by the
built helper with `--allow-test-audio` and the real on-device recognizer) and the voice screen
test image. Test mode, unpackaged builds only and only together with the test audio file:
`ORVLET_VOICE_TEST_SCREEN_IMAGE` (absolute path, PNG only) is returned as the window in front in
place of the window capture, after `ORVLET_VOICE_TEST_SCREEN_DELAY_MS` (clamped to 0-30 000 ms);
Main logs that test mode is on. Main's sender, opt-in and exact voice-session checks run unchanged
before and after this capture (`packages/desktop/src/main/appshots/voiceTestScreen.ts`,
`tests/voice-test-screen.row967.test.ts`). The fixture checks that an opted-in utterance attaches
the image to the owning task's message, and that stopping and restarting voice mode while a capture
is delayed drops that capture's image (the old session no longer owns the conversation) while the
restarted session's own utterance attaches its image.

Owner check (not run: it needs Screen Recording and a microphone): turn the setting on, start
voice mode, switch to another app, say "look at my screen and describe it", and confirm the image
arrives with the message.
