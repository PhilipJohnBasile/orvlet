# Live camera context for voice conversation

## Goal

During a desktop voice conversation, a user can explicitly turn on the camera so the model can
receive recent visual context with the user's next spoken request. Microphone voice mode remains
usable without camera access. This is a local camera capture and ordinary task image-attachment
flow; it does not add a real-time vendor endpoint or a vendor SDK.

## User flow

1. The user starts voice mode as today. Camera capture is off for every new conversation.
2. While voice mode is active, the user presses **Use camera**. Main verifies that the IPC sender
   owns the active conversation, asks macOS for Camera access on this explicit action, and grants
   that app window temporary video-only media access for that voice session.
3. The renderer opens the camera, shows an active camera state, and samples a bounded set of small
   JPEG frames in memory. It does not retain audio or upload frames while the user is silent.
4. When voice mode commits a spoken utterance, the task pane attaches the recent frames to that
   utterance through the existing attachment upload and `sendText` path. The selected model's normal
   image support and provider-neutral fallback apply.
5. **Turn camera off** stops the camera track immediately and clears the frame buffer. Stopping voice,
   changing/closing the task, renderer navigation, or window destruction also stops the track and
   revokes the temporary Main permission. A stale session or another window cannot start or keep a
   camera grant.

If macOS denies or cannot open the camera, voice mode continues with microphone audio. The panel
shows why camera context is unavailable, and the spoken text still follows the normal send path with
no camera images.

## Ownership and boundaries

- Main is authoritative for the camera permission lease. It binds the lease to the WebContents owner
  and active voice session id. Only a request for video (without audio) from the Orvlet app renderer
  can use that lease. Embedded browser pages and unrelated app windows remain denied.
- The voice hook owns the renderer camera track, sampler and bounded in-memory frame buffer. The
  stream is never placed in task state, settings, storage, logs, or a second IPC event queue.
- The task pane owns image attachment creation and associates the frames with the exact voice
  utterance sent through its normal task command. Main does not receive camera pixels.
- Audio capture/transcription ownership, microphone indicator behavior, utterance ordering and stale
  run defenses remain unchanged. Camera failure cannot end or delay voice admission.
- The OS may remember that the user granted camera access to Orvlet. Orvlet's renderer permission
  lease is session-scoped and always starts off.

## Frame bounds

- Capture only while the camera toggle is on and the same voice session is active.
- Resize to a longest edge of at most 640 px, encode as JPEG, and keep at most three frames, each no
  larger than 300 KiB, with at least 750 ms between admitted samples.
- On an utterance, send at most the three most recent frames; send no stale buffer after camera stop.
- Do not persist, log, retry, or upload frames independently of a user-spoken utterance.

## Failure and recovery

- A denied camera request or missing platform capability leaves the microphone active and reports an
  actionable panel message. A later explicit camera attempt can re-check OS permission.
- A `getUserMedia`, frame encode, or attachment upload failure stops or skips camera context as
  appropriate; it never drops the voice utterance. The next turn may use camera again only after a
  visible camera action.
- A live track that delivers no picture within 10 s (`VOICE_CAMERA_FIRST_FRAME_TIMEOUT_MS`) fails the
  start with "Camera could not start. Voice mode is still listening." and releases the track and lease;
  it never leaves the panel in `starting`. (Diagnosed 2026-10-24: Chromium's synthetic camera on macOS
  delivers no frames while the GPU process is disabled, `--disable-gpu` or Settings' hardware
  acceleration off; the real-app acceptance therefore runs with hardware acceleration on.)
- Camera stop is idempotent. Voice stop, owner loss, app navigation, and renderer destruction revoke
  Main's grant and release all media tracks and buffered frame bytes.

## Acceptance cases

- Default: starting voice makes no camera request and captures no frames.
- Opt-in: camera API is invoked only after the user activates **Use camera** while voice mode is
  active; Main requests OS access, the preview/active indicator appears, and bounded samples enter
  memory.
- Paired send: a spoken utterance gets at most the three latest frames as ordinary image attachments
  on the same task send. Another window/session cannot use or receive them.
- Permission failure: microphone remains active, the panel explains the failure, and the utterance
  sends with no image.
- Stop and stale owner: stopping camera, voice mode, changing task, navigating, or closing the owner
  releases tracks, clears buffered data and revokes permission; stale session IPC is refused.
- Attachment failure: voice text sends once with no images and camera remains controllable.
- Renderer security: app camera access is allowed only for a currently granted voice session and
  video-only requests; audio+video requests, embedded browser requests and null owners remain denied.

## Persistence boundary

There is no camera preference, saved frame, background camera access, or migration. Every voice
conversation starts with camera off. The user must turn it on again after stopping voice mode or
restarting Orvlet.

## Implementation (2026-10-18)

- **Platform route.** `startVoiceCamera(sessionId)` and `stopVoiceCamera(sessionId)` on
  `IPlatformService` (desktop only) use `orvlet:voice-camera-start` and `orvlet:voice-camera-stop`
  (`VoiceSessionRequest` → `VoiceCommandResult`). Web and phone platforms omit them, so the panel
  shows no camera control there.
- **Main.** `registerVoiceIpcHandlers` (`voice/voiceMain.ts`) builds `createVoiceCameraCommands`
  (`voice/voiceCameraAccessV153Row1216.ts`). Start checks `ownsActiveConversation(sender, session)`,
  reads `systemPreferences.getMediaAccessStatus("camera")`, asks only when it is `not-determined`,
  re-checks ownership after the prompt and then grants the in-memory lease
  (`voiceCameraPermissionsV153Row1216.ts`). Stop revokes only the named session's lease. Main also
  revokes the window's lease when that window's conversation sends `ended`, and when the window is
  destroyed, its renderer exits or its main frame navigates. The permission handler in
  `desktopRendererSecurityPolicy.ts` allows an app `media` request only for a main-frame,
  video-only request while that window holds a lease.
- **Renderer.** `useVoiceConversation` owns one `useVoiceCameraContext` bound to the voice session
  id and the task id; voice mode ending, a task change or unmount stops it. On a `send` decision the
  hook passes `camera.readFrames()` (empty unless the camera is active for the same task) to the
  pane's `send(text, voiceSessionId, cameraFrames)`. `SessionPane` uploads them with
  `prepareVoiceCameraAttachments` through the composer attachment upload and adds them to the same
  `handleSendText` call as the screen-context image; a failed upload shows a warning and sends the
  words without camera images.
- **Panel.** `VoiceConversationPanel` takes an optional `camera` control: **Use camera** /
  **Turn camera off** (`voice-camera-toggle`, `data-voice-camera-action`), a small muted live
  preview (`voice-camera-preview`), an active note and the camera message (`voice-camera-message`).
  The panel's `data-voice-camera` reports the camera phase.
- **Test mode.** An unpackaged build in voice test-audio mode honors
  `ORVLET_VOICE_TEST_CAMERA=granted|denied` in place of the macOS authorization status, so an
  acceptance run never shows the Camera prompt. The packaged app ignores it. The camera itself
  stays Chromium's; fixtures use `--use-fake-device-for-media-stream`.
- **Verification.** `packages/ui/test/voiceCameraPanelRenderedV153Row1216.test.tsx` (rendered hook
  and panel), `tests/voiceCameraCommandsV153Row1216.test.ts` (Main commands), and the real-app
  fixture `tests/fixtures/voice-camera-context-real-app.row1216.mjs` (synthetic camera, test audio).
  A real camera and the macOS Camera prompt are not exercised by these runs.
