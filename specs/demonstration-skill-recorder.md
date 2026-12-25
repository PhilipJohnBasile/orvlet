# Record a demonstration into a skill

Parity row 779. The user shows Orvlet how they do something in other apps; Orvlet records which
windows were used, the text that was on screen and the user's narration, and hands the recording to
the agent, which writes a skill from it. The earlier work-in-progress simulation (an in-memory event
list) was removed on 2026-09-29.

## Recording

- Start: Settings → Computer Use → **Record a demonstration** → **Start recording**, or the
  title-bar recorder once a recording runs. Only one recording at a time per app.
- While recording, Main (`packages/desktop/src/main/demonstration/demonstrationRecorder.ts`) reads
  the frontmost window of another app every 3 seconds with the same pipeline as Chronicle
  (`specs/chronicle-screen-memory.md`): the Computer Use capture helper takes a screenshot of
  that window in memory, Vision reads its text on Chronicle's text recognition helper, and the
  screenshot is discarded at once. Orvlet,
  forbidden apps, apps on Chronicle's **Never record** list and browser windows (unless **Record web
  browsers** is on; then private windows by title) are skipped, secrets are redacted, and nothing
  is captured while the Mac is locked or asleep. A **step** is recorded when the app or window changes, or when the window's text
  changes by more than a few lines (`{ at, app, bundleId?, windowTitle?, text }`, text at most
  2 000 characters, only the lines that are new since the previous step of that window).
- **Narration.** The recorder popover has a textarea bounded to 2 000 characters: each note the
  user adds is a narration entry `{ at, text }` placed between the steps by time. On macOS, an
  explicit microphone button uses the existing on-device dictation interface and its readiness,
  permission and cursor-insertion controls (`specs/voice-input.md`). It never starts from opening
  the recorder. Finish dictation before **Add note**; only that explicit action submits the draft
  to the existing Main recorder. Closing the popover, stopping or ending the recording, retiring
  its platform service or unmounting cancels active or pending dictation. Late startup replies
  are cancelled through their original platform owner. Permission and availability problems use
  the existing visible dictation notice; typed narration remains available without dictation.
- Limits: at most 30 minutes, 200 steps and 100 notes; the recording stops by itself at the limit
  and says so. Everything stays in Main's memory; nothing is written to disk.
- A title-bar indicator **Recording a demonstration** (red dot) is shown in every window while it
  runs, with the step count, the note field and **Stop**. Stop is also in Settings.
- Screen Recording is only preflighted (never requested). Without it the recording does not start
  and Settings says to grant it in Settings → Computer Use.

## Screenshots (opt-in keyframes)

- Off by default and not remembered: Settings → Computer Use → Demonstrations → **Include screenshots**
  is asked again for every recording and is locked while recording. The start request carries
  `{ includeScreenshots: true }` only when the switch is on; Main treats anything but an explicit
  `true` as off (`parseDemonstrationStartOptions`).
- When on, a recorded **step** also keeps the window image the recorder already captured for OCR
  (no extra capture, no new permission). Chronicle's skip rules run before OCR, so a skipped window
  never contributes an image. Images are not redacted: the setting says so and the Markdown header
  tells the agent they are untrusted and may show secrets.
- Bounds: at most 20 images, each at most 1 500 000 base64 characters, 12 000 000 in total, PNG or
  JPEG only. A step whose image is over a bound still records its text; the count of such steps is
  stated in the Markdown. Images live in Main's memory only and are never written to disk by the
  recorder.
- On Stop the Markdown refers to each kept image as `demonstration-step-NN.png|jpg` (NN is the step
  number) and the renderer adds those files to the same composer, as pasted images, right after the
  Markdown. Nothing is sent until the user sends the message. **Attach the last recording** attaches
  the same images.
- This is keyframe capture, not a video: it is the screen-image part of the row's "record the
  screen". A continuous screen video file is not implemented.

## Manual actions

- Start is the only way to start input observation. There is no background monitor. Main asks the
  Computer Use helper to preflight Accessibility and Input Monitoring without showing a system
  prompt. If either permission is missing, recording does not start and Settings gives the exact
  System Settings destination. Screen Recording, Accessibility and Input Monitoring are all
  checked again before the first observation.
- The helper observes mouse, keyboard and scroll events only while this recording is active. It keeps
  a bounded in-memory queue and Main drains it over the existing stdio protocol. Stop drains the
  final queue before rendering; a stale result after Stop or a pause is discarded.
- The Main demonstration recorder is the single owner of accepted recording state, action count and
  timeline order. The helper owns only the short-lived event queue required to bridge native event
  callbacks to stdio; it does not persist or render a second recording. Renderer status is a
  projection. Start is accepted once, drains are serialized by the helper protocol, and Stop closes
  observation before its final drain and increments the recorder generation so late replies cannot
  append to a completed or paused recording.
- A click or scroll records its position as a fraction of the active window. A non-printable
  key records only its key name and modifiers. A printable key sequence becomes one generic
  “typed text (value withheld)” action; no character, clipboard content, field value or key code is
  retained. Backspace and other edits in a secure field are skipped too. The helper reads only the
  focused element's accessibility role/subrole to identify secure fields and never reads its value.
  If the focused element cannot be inspected, keyboard input is skipped.
- Key and click events from Orvlet and the protected Computer Use apps are discarded in the helper.
  Main applies Chronicle's current Never record list and browser/private-window rules before adding
  any remaining event to the recording. The same lock/sleep pause discards pending events and stops
  the monitor until the session is usable again.
- The recording stops when it reaches the action limit. Each retained action is placed in the
  Markdown timeline next to the OCR steps and notes. Screen text stays untrusted and fenced. The
  user reviews the attached Markdown by sending it to the agent; writing a skill still uses the
  ordinary file tool and its approval. Values that the generic action omits can be explained in a
  narration note if the user chooses.
- Event capture is never simulated in tests: recorder tests inject an event source and native
  protocol tests exercise pure validation. An owner acceptance check with the required permissions
  remains separate from those tests.

## Turning it into a skill

- **Stop** ends the recording and renders it as Markdown (`renderDemonstrationMarkdown`,
  `@orvlet/shared/demonstration`): a header that asks the agent to write a reusable skill
  (`.orvlet/skills/<name>/SKILL.md` with `name` and `description` frontmatter and numbered steps,
  generalized from this one run, asking the user about anything ambiguous and never copying
  secrets), then the timeline: `### Step n — <App>: <window title> (mm:ss)` with the new text in a
  `text` fence, `### Action n — <App> (<window title>) (mm:ss)` rows with click/key/text-entry/scroll
  metadata, and `> Narration (mm:ss): …` lines.
- The Markdown is attached to the focused task's composer as `demonstration-<time>.md` (the same
  add-to-chat path window capture uses). Nothing is sent until the user sends the message; with no
  composer open, the window says "Open a task to attach the demonstration." and keeps it for
  **Attach again**. When a limit ends the recording, the focused Orvlet window attaches it; when no
  Orvlet window has focus, Main keeps the finished recording (in memory, the latest one only) and
  Settings → Computer Use → Demonstrations offers **Attach the last recording**, which attaches it
  to the task open in that window.
- The agent writes the skill with the ordinary Write tool and its approvals. Screen text is
  untrusted content; the header says so.

## Verification

`tests/demonstration-recorder.test.ts` with fake screen and action sources: steps on app, window and
text changes (not on unchanged text), only new lines kept, skipped Orvlet / forbidden / private
windows, redaction, action filtering and ordering, printable and secure-field values withheld,
permission preflight failure (and never a permission request), action and duration limits, stop
flush/idempotence, lock/sleep pause, and rendered Markdown (header, action/step/narration lines,
fences that cannot be closed by screen text), opt-in screenshots (kept only when asked, count, size
and type bounds, file names matching step numbers, option parsing, header and skipped count).

Observed 2026-09-29 in an isolated source-built app without the Computer Use helper: the
Demonstrations and Screen memory groups render in Settings → Computer Use; **Start recording**
reports that recording needs the helper (the group stays visible with that message) and starts
no capture.

Real-component acceptance (`tests/fixtures/demonstration-recorder-real-app.row779.mjs`, run next to
`tests/demonstration-recorder.test.ts`): the production recorder with Include screenshots on records
a TextEdit and a Notes window, with real Apple Vision text recognition through the Computer Use
text recognition helper (guarded to `recognizeText` only), two narration notes dictated from `say`
recordings by the built voice helper's test-audio input (on-device recognizer, never the microphone),
Stop, and a local MLX model on the Orvlet Engine writing SKILL.md from the rendered Markdown. The
window capture is the recorder's injectable `capture()` with offscreen-drawn window images
(`tests/fixtures/demonstration-window-frames.row779.swift`) and manual actions are an injected
source, because a dev build has no Screen Recording grant and Start also needs Accessibility and
Input Monitoring; the real-capture leg is the owner check below.

**Owner check:** with Screen Recording, Accessibility and Input Monitoring granted, record a short
demonstration in two apps with two notes and several clicks/key actions, including a text entry;
confirm the text value is absent and secure-field events are skipped, stop, send the attached file
with "turn this into a skill", and check the skill the agent writes. Do not request permissions
automatically. Separately exercise explicit spoken narration with the configured on-device voice
backend and Microphone permission: finish a transcript, add it, and inspect the narrated Markdown.
Stopping, closing and service retirement must release the owned session. These real microphone
checks are separate from mounted controls. Also with Include screenshots on, confirm the step images arrive in the composer with the
Markdown and that the file names match the steps. Recording video from another app is not
implemented.

## Renderer status and action ordering

The initial status read is only a bootstrap projection. Subscribe before reading; once a newer
status event has arrived, a delayed bootstrap reply cannot restore an older recording or count.
A projection belongs to its committed platform demonstration service. Retiring that service or
unmounting discards late status events and start, stop, note and attach-last UI completions. A
retired stop result stays recoverable through Main's existing last-recording action; it must not
attach to the replacement service's composer by asynchronous completion. Automatic finished events
retain the focused-window rule and the same committed-service fence.

A successful narration-note acknowledgement clears only the submitted text if it is still in the
field. Text typed while the note is pending remains available. Errors from current actions are
visible in English; stale failures cannot replace current status or show a replacement-service
notice. These fences do not start observation, request permissions or save screen images. Spoken
narration reuses the separate explicit dictation action and existing Main voice owner; it does not
create a second accepted recording owner. Main remains the single accepted recording owner and
the helper uses stdio.
