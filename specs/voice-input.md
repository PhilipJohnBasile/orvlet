# Voice input (on-device dictation)

## Goal

The user can dictate into the composer and into Quick Entry. Speech is recognized on this Mac by
Apple's on-device speech recognition. Audio and transcripts never leave the Mac: there is no cloud
recognition, no vendor service, no telemetry and no fallback to a server. When on-device
recognition is not available for the chosen language, Orvlet says so and does not dictate.

Voice input is macOS only (macOS 14 or later) in the desktop app. Everywhere else the mic button is
not shown and Settings → Voice says "Voice input is available on macOS only."

## Processes and ownership

```
renderer (composer, Quick Entry, Settings → Voice)
   │ IPlatformService: getVoiceStatus, requestVoicePermission, startVoiceDictation, …
   ▼ runtime-validated IPC (orvlet:voice-*)
Electron Main ── voice controller: helper process, the one dictation session, its owner window
   │ stdin/stdout JSON lines
   ▼
orvlet-voice (Swift helper): microphone capture, Speech framework, permission state
```

- **Main** owns the helper process and at most one dictation session (one microphone). It records
  which `webContents` started the session and sends that session's events only to it. It holds no
  task, draft or transcript state beyond the session in flight, and never logs transcripts.
- **Helper** owns audio capture and recognition. It performs requests in order, runs at most one
  session, and exits when stdin closes (the Computer Use pattern, `specs/process-lifecycle.md`).
- **Renderer** owns the dictation UI state (`packages/ui/src/lib/dictationState.ts`) and the text it
  inserted into its own editor. It reads settings through `useSettings`, and platform operations
  through `IPlatformService`. It never touches the microphone: the renderer permission policy keeps
  denying `media` (`desktopRendererSecurityPolicy.ts`, `specs/standalone-desktop.md`).
- Language and punctuation are read by Main from the settings file at the start of each session
  (`voiceLanguage`, `voiceInsertPunctuation`), so the composer and Quick Entry use the same values
  without the Quick Entry panel reading settings itself.

## Recognition engine

- macOS 26 or later: `SpeechAnalyzer` prefers `SpeechTranscriber` (covering pre-installed English
  regional locales `en-AU`, `en-CA`, `en-GB`, `en-IE`, `en-IN`, `en-NZ`, `en-SG`, `en-US`, `en-ZA`
  when installed, with fast/volatile results on and automatic punctuation preserved/stripped per
  setting) and falls back cleanly to `DictationTranscriber` when a locale is only available or
  preferred there. Live sessions also attach an optional on-device `Speech.SpeechDetector` ANE VAD
  module (`reportResults: true`, `.medium` sensitivity) alongside the transcriber to gate silence
  and emit `activity` events when available (retrying cleanly without `SpeechDetector` if a device
  or configuration refuses it). It runs on device by design and needs no speech-recognition
  authorization; only the microphone permission applies.
- macOS 14–25: `SFSpeechRecognizer` with `requiresOnDeviceRecognition = true`,
  `shouldReportPartialResults = true` and `addsPunctuation` from the setting. When the recognizer
  reports `supportsOnDeviceRecognition == false` for the language, dictation fails with
  `language_unavailable`; it never runs with on-device off. This engine needs the speech-recognition
  permission as well as the microphone.
- Language: `voiceLanguage` is a BCP-47 tag or `"system"` (the Mac's current locale). The helper
  resolves it to a supported locale (`supportedLocale(equivalentTo:)`). Availability is
  `installed` (usable now), `downloadable` (macOS has a model but it is not on this Mac) or
  `unsupported`.
- `downloadable`: Settings → Voice offers **Download for on-device use**. That asks macOS
  (`AssetInventory`) to download Apple's speech model once; it is an explicit, user-requested
  download done by the operating system, never automatic, and recognition then runs on the Mac.
  Pressing the mic with a language that is not installed shows the unavailable error with a link to
  Settings → Voice.

## Transcription engine

`voiceDictationEngine` (Settings → Voice → **Transcription**) chooses how speech becomes text:

- `onDevice` (default): the helper recognizes while the user speaks (above); partial text streams
  into the draft.
- `orvletEngine`: the helper only **records**; after **Stop** Main sends the recording to the bundled
  Orvlet Engine (`POST /v1/audio/transcriptions`, `specs/orvlet-engine.md`, "Voice") and inserts
  the transcript. Nothing is shown while recording; after Stop the mic button stays in its "Finishing
  dictation" state until the text arrives. The engine uses the same on-device Apple models, so the language must be installed
  (Settings → Voice); it never downloads one. This is the path later engine speech models
  (Qwen3-ASR) will use.

Engine-mode flow (one owner at each step):

1. Renderer → `startVoiceDictation` (unchanged). Main reads `voiceDictationEngine` with the other
   preferences and sends `start` with `mode: "record"`.
2. Helper: captures the microphone exactly as in recognition mode (same permission rules: never
   starts the audio engine unless access is `granted`), converts to 16 kHz mono 16-bit PCM and keeps
   it in memory, at most the 10-minute session limit. No transcript events.
3. **Stop** (or the time limit): the helper emits `ended` with `text: ""` and `audio` (the recording
   as a base64 WAV file), then answers `stop`. **Cancel** discards the recording and emits `ended`
   without audio.
4. Main receives `ended` with audio, keeps the session in `transcribing`, and calls
   `OrvletEngineMediaService.transcribe` with the WAV and the resolved dictation language (`system`
   sends none; the engine uses the Mac's locale). It starts the engine when needed. Then it sends the
   owner `transcript` (`final: true`) and `ended` (`stopped`) with the text, or `ended` (`error`,
   code `transcription_failed` and the engine's message). A superseded or cancelled session's result
   is dropped. `stop` resolves after this (up to 2 minutes).
5. The recording lives in Main only for that call; the engine writes it to a private temporary file
   for decoding and deletes it before answering.

`senseVoice` (Settings → Voice → Transcription → "SenseVoice (local model), after you stop"; rows
414) records exactly like `orvletEngine`, but after Stop Main hands the WAV to
`orvlet speech transcribe --route sensevoice` with the user's Python and SenseVoice folder
(`specs/local-speech-routes.md`, "Desktop"); the Orvlet Engine is not used. A build without the local
speech service refuses the start (`not_supported`) before the microphone opens; the CLI's reason
(for example `model-missing: …`) ends the session as `transcription_failed`. Voice mode and the wake
word keep the on-device recognizer when SenseVoice is the dictation engine.

A voice profile recording (Settings → Voice → Voice profiles → Record) is the same record-mode
session started with `startVoiceProfileRecording`: nothing is transcribed or listed in Recent
dictations; Main keeps the WAV in a private temporary folder for that window and the `ended` event
carries `clip` (`clipId`, file name, `source: "recording"`) instead of text.


## Helper wire protocol (version 6)

Source: `packages/desktop/native/voice/` (`Protocol.swift` pure logic, `main.swift`,
`protocol-tests.swift`). Built by `packages/desktop/scripts/build-voice-helper.mjs` (part of
`prepare:runtime-assets`, macOS only, skipped without a Swift toolchain) into
`packages/desktop/resources/voice/orvlet-voice`, packaged at `Contents/Resources/voice/`. Without
the binary Voice reports "helper missing"; nothing is faked.

- One UTF-8 JSON object per line on stdin/stdout; stderr is diagnostics only (never transcripts).
- Start: `{"type":"ready","protocolVersion":6,"helperVersion","osVersion","engine":"speechAnalyzer"|"sfSpeech","testAudio"}`
  (`testAudio`: the helper was started with `--allow-test-audio`). Also accepts `--voice-processing`
  to default opt-in hardware voice processing to on.
- Versioning: the version changes with every change to a method, a param, a `mode` or an event.
  Main refuses a helper whose `ready` carries another version (`helper_unavailable`, the helper is
  killed) before it sends any request. Version 2 (dictionary, input device, `inputDevices`,
  hermetic test audio, `--exit-after`) replaced version 1 because a stale version-1 binary accepted
  every request shape but refused `mode: "conversation"`; the root tests then failed with a live
  helper child that kept the test process running for minutes (see "Verification").
- Request `{"id","method","params"}`; response `{"type":"response","id","ok":true,"result"}` or
  `{"type":"response","id","ok":false,"error":{"code","message"}}`.
- Session events: `{"type":"event","session","event":"transcript","text","words":[{"text","start","end"}],"final":false}`
  (the whole text and its word ranges so far: finalized segments plus the current volatile segment;
  `start` and `end` are seconds from the start of the audio session and are null when the platform
  recognizer did not provide a word range),
  `{"type":"event","session","event":"ended","reason":"stopped"|"cancelled"|"endOfAudio"|"timeLimit"|"error","text","error"?,"audio"?}`
  (`audio`: record mode only, a base64 WAV file of at most 10 minutes; the line limit Main accepts
  is 32 MiB).

| Method | Params | Result |
| --- | --- | --- |
| `status` | `{language}` | `{engine, microphone, speechRecognition, language:{requested, resolved?, availability}, punctuationSupported}` |
| `languages` | – | `{languages:[{id, installed}]}` |
| `requestPermission` | `{kind:"microphone"\|"speechRecognition"}` | `{status}` (shows the macOS prompt) |
| `installLanguage` | `{language}` | `{availability}` |
| `start` | `{session, language, punctuation, audioFile?, mode?: "recognize"\|"record"\|"conversation", recognize?, stream?, vocabulary?, inputDevice?, voiceProcessing?, testDeviceLossAfterMs?}` | `{resolvedLanguage, input, vocabularyTerms, voiceProcessing?}` |
| `inputDevices` | – | `{devices:[{id, name, isDefault}]}` (Core Audio input devices; opens none) |
| `stop` | `{session}` | `{text}` after the final transcript and `ended` |
| `cancel` | `{session}` | `{}` after `ended` |
| `commit` | `{session}` | `{text, audio?}` (conversation sessions, `specs/voice-conversation.md`) |

`start` params added in version 2 (see "Microphone, dictionary and recent dictations"):
`vocabulary` (array of strings; trimmed, de-duplicated case-insensitively, terms over 256
characters dropped, at most 100 kept; anything else is `invalid_request`) and `inputDevice` (a Core
Audio device UID or exact device name; `""`/`"default"`/absent is the system default input). The
result reports `input` (`"testAudio"`, `"default"` or the UID actually opened) and
`vocabularyTerms` (how many dictionary terms reached a recognizer; 0 in record mode and in
recording conversations, where no recognizer runs).

Version 3 adds the `words` array to transcript events. SpeechAnalyzer uses source audio-time ranges;
SFSpeechRecognizer uses its per-segment source timestamps and durations. Partial updates replace the
whole word list with the revised result, matching the text event's whole-session semantics. The helper
never estimates a word range from a phrase or from wall-clock time. Record-and-transcribe mode in the
Orvlet Engine remains text-only.

Voice conversation mode (`specs/voice-conversation.md`) adds, without changing the rest of this
protocol: `start` with `mode: "conversation"` and `recognize`, the `level` event
(`{"type":"event","session","event":"level","db"}`) and the `commit` method. The controller's one
session can then be a dictation, a conversation or the wake-word listener.

Version 4 adds `stream: true` for recording conversations: the PCM leaves as `audio` events
(`specs/voice-silero-whisper-v153-row1124.md`).

Version 5 ends a session when its microphone goes away. A capture whose input device is unplugged
or replaced (`AVAudioEngineConfigurationChange`, or the capturing device no longer reporting
`kAudioDevicePropertyDeviceIsAlive`) stops at once and ends with
`{"event":"ended","reason":"error","error":{"code":"audio_device_lost","message":"The microphone was disconnected or changed, so voice input stopped."}}`.
A configuration change is a loss unless the engine is still running on the very device the capture
opened, that device is alive and its input format is the one the capture was started with: opening a
chosen (non-default) input switches the engine's input unit to it, and Core Audio may post that
switch's own configuration change just after the engine started. Treating that echo as a loss ended
every dictation from a chosen microphone within 0.1 s (found by the row 876 installed-app run,
2026-10-14), so the helper logs it and keeps capturing (`configurationChangeIsDeviceLoss` in
`Protocol.swift`, unit-tested in `protocol-tests.swift`).
The helper never continues on another device by itself, and a record-mode recording that ends this
way carries no `audio`. A later `stop` or `cancel` for that session answers `no_session`. Every
client treats the error as the session's outcome: no partial transcript is sent anywhere
(`specs/cli-voice.md`, `specs/global-transcription-hotkey.md`). The test-only `start` param
`testDeviceLossAfterMs` (100–600,000) makes a test audio file report the same loss after that much
audio; it is refused (`invalid_request`) without `--allow-test-audio` and a test `audioFile`.

Permission values: `granted`, `denied`, `restricted`, `notDetermined`, `notRequired`.

Error codes: `invalid_request`, `unknown_method`, `busy`, `no_session`,
`microphone_permission_missing`, `speech_permission_missing`, `language_unavailable`,
`language_not_installed`, `audio_input_failed`, `audio_device_lost` (version 5),
`recognition_failed`, `internal`. Main adds
`not_supported`, `helper_unavailable`, `timeout` and `superseded`.

Safety rules in the helper:

- `start` checks the microphone authorization first and fails with
  `microphone_permission_missing` unless it is `granted`; it never starts the audio engine while the
  status is `notDetermined` (starting it would show the macOS prompt). Only `requestPermission`
  shows a prompt, and Main calls it only for the renderer's explicit request.
- `audioFile` is accepted only when the helper was started with `--allow-test-audio`, which Main
  passes only in an unpackaged build with `ORVLET_VOICE_TEST_AUDIO_FILE` set. The file is fed
  through the same conversion and recognizer as the microphone, paced in real time, followed by
  silence until the session is stopped or cancelled, so the test mode exercises the real path.
- A helper started with `--allow-test-audio` is hermetic: `start` without `audioFile` fails with
  `invalid_request` ("runs with test audio only") instead of opening the microphone, and
  `requestPermission`, `installLanguage` and `inputDevices` fail the same way, so a test-audio helper
  never opens or lists an audio device, never shows a macOS prompt and never downloads a model.
  `inputDevice` is ignored for a test file (`input: "testAudio"`).
- `--exit-after <seconds>` (1–3600): the helper exits with status 3 after that long, whatever it is
  doing. An invalid value (missing, not a number, outside 1–3600) makes the helper exit at once with
  status 2 instead of running without a limit. Tests pass it so that no helper outlives its test run;
  Main does not.
- A test-audio helper never reads the microphone permission state: `status` reports
  `microphone: "notRequired"` (a test file needs no permission).
- `vocabularyTerms` counts every dictionary term given to a recognizer, including one that repeats a
  built-in contextual string ("Orvlet").
- A session ends automatically after 10 minutes (`timeLimit`).

## Main (`packages/desktop/src/main/voice/`)

- `voiceHelperClient.ts`: spawns the helper lazily, speaks the protocol, forwards events; a
  request timeout, a protocol mismatch or an oversized line kills the helper. The helper is stopped
  after 3 minutes without a session to release the speech model and restarted on demand.
- `voiceController.ts`: the single session owner.
  - `start(owner)` creates the session id (random UUID), reads language and punctuation, re-checks
    the microphone state (without prompting) and sends `start`. A second `start` while a session
    runs cancels the first one, whose owner receives `ended` with reason `superseded`.
  - `stop(owner, sessionId)` and `cancel(owner, sessionId)` act only when the id matches the
    current session and the caller is its owner; otherwise they return `{ ok: false, code:
    "no_session" }` (stale calls are harmless).
  - When the owner `webContents` is destroyed or navigates, the session is cancelled.
  - Events for any other session id are dropped.
- IPC (all runtime-validated with zod in `@orvlet/shared/voiceInput`, behind the IPC sender gate):
  `orvlet:voice-status` (`{ language? }` → `VoiceStatus`), `orvlet:voice-languages`,
  `orvlet:voice-request-permission` (`"microphone" | "speechRecognition"`),
  `orvlet:voice-open-privacy-settings` (same kinds), `orvlet:voice-install-language`
  (`{ language }`), `orvlet:voice-start` (→ `{ sessionId } | { error }`), `orvlet:voice-stop`
  and `orvlet:voice-cancel` (`{ sessionId }`), `orvlet:voice-preferences` (effective language,
  punctuation and dictation shortcut bindings, for the Quick Entry panel), and Main → renderer
  `orvlet:voice-event` (`{ sessionId, type:"transcript", text, words?, final } | { sessionId,
  type:"ended", reason, text, error? }`, text at most 20000 characters).
- Test mode (unpackaged builds only): `ORVLET_VOICE_TEST_AUDIO_FILE=<absolute path>` feeds that
  file instead of the microphone (status reports `inputSource: "testAudio"` and no microphone
  permission is needed); `ORVLET_VOICE_TEST_MICROPHONE=denied|restricted` makes status and start
  report that microphone state without asking macOS. Both are ignored in a packaged app. In test mode
  `requestPermission` never shows a macOS prompt.

## Renderer

### State machine (`dictationState.ts`, pure, unit tested)

```
idle ──press──▶ preparing ──ready──▶ listening ──stop──▶ processing ──ended──▶ idle
  ▲                │  │                  │  ▲ transcript             │
  │                │  └─needsPermission─▶ requesting ──granted──▶ preparing
  │                ▼                     │
  └──dismiss── error / permissionDenied / unavailable ◀── ended(error) / start failed
listening/preparing/requesting ──cancel (Esc)──▶ idle (inserted text removed)
```

- `preparing`: status check. `requesting`: the macOS permission prompt is up (first press only;
  the status is `notDetermined`). `listening`: the mic is live and partial text streams in.
  `processing`: stop was pressed, waiting for the final transcript.
- `permissionDenied` (`denied` or `restricted`): "Orvlet can't use the microphone. Allow it in
  System Settings → Privacy & Security → Microphone." with **Open System Settings**.
- `unavailable`: "On-device dictation isn't available for <language>." (+ "Download it in
  Settings → Voice" when `downloadable`). Orvlet never sends audio to a server instead.
- `error`: other failures, with the helper's message.

### Inserting text

- At start the target remembers the cursor (the Lexical selection in the composer, the textarea
  selection in Quick Entry; a selection is replaced). Each `transcript` event replaces the text this
  session inserted with the new whole transcript, so partial text appears live at the cursor and
  corrections replace it. A space is added before the text when the character before the cursor is
  not whitespace.
- If the user edits the text this session inserted while dictating, what was inserted so far is
  kept, and the following transcript text continues at the cursor. Moving the cursor without
  editing does not move the dictation.
- While a textarea selection is still tracked, its native length limit reserves capacity to restore
  that selection on cancel. Corrections that shorten the tracked transcript update the reservation;
  committed text restores the normal limit. Concurrent edits that fit both the original draft and
  its existing unused capacity are kept.
- Stop keeps the final text. Cancel (Esc, or the cancel button) removes the text inserted by this
  session and leaves the rest of the draft untouched.
- A textarea target places the caret after each write on the next frame. That deferred caret is
  dropped when the field's text or selection changed in the meantime (the user typed, selected a
  range or started another dictation), so a stale write never overrides a newer selection.
- The composer's mic button sits before the send button; Quick Entry has one in its footer.
- Quick Entry cancels a running dictation when its panel loses focus (the panel hides then) and
  when it is shown again. Its mic button has its own tooltip provider, because the panel renders
  outside the app shell.

### Shortcuts

Two window-channel entries in `SHORTCUT_COMMANDS`, rebindable and conflict-checked in Settings →
Shortcuts like every other command:

| Command | Default (macOS / other) | Behavior |
| --- | --- | --- |
| `toggleDictation` | ⇧⌘. / Ctrl+Shift+. | Starts dictation in the focused dictation target (composer, Quick Entry, or review comment); pressed again, stops it. |
| `pushToTalkDictation` | ⇧⌘, / Ctrl+Shift+, | Hold to dictate; releasing any key of the combination (or the window losing focus) stops. |

- They are dispatched by the dictation controller (`useDictationShortcuts`), which listens to both
  `keydown` and `keyup`; `useAppKeyboard` has no handler for them. On macOS a key released while ⌘
  is held sends no `keyup`, so push-to-talk also stops when ⌘ is released.
- Both commands remain user-rebindable in Settings → Shortcuts. A configured binding is routed to
  the focused comment form as well as the composer and Quick Entry; conflicts are checked against
  the other commands before a binding is saved.
- `Escape` while dictating (preparing, requesting, listening or processing) cancels it and is
  consumed, so it does not also stop the running task or close Quick Entry.
- Quick Entry reads the effective bindings from `orvlet:voice-preferences`.

## Dictating into other apps

A system-wide shortcut (off by default) dictates into the app in front through a Main-owned session
of the same controller; see `specs/global-transcription-hotkey.md`. The terminal CLI speaks the same
helper protocol through the shared client (`specs/cli-voice.md`).

## Settings → Voice

Desktop only (a section beside Computer Use). Rows:

- **Transcription** (`voiceDictationEngine`): "On this Mac, as you speak" (`onDevice`, default) or
  "Orvlet Engine, after you stop" (`orvletEngine`).
- **Language**: "System default (<resolved>)" and the languages the engine supports on device
  (installed first). Saved as `voiceLanguage`.
- **On-device availability**: Installed / Download available / Not available on this Mac, with
  **Download for on-device use** when downloadable.
- **Insert punctuation** (`voiceInsertPunctuation`, default on).
- **Microphone** permission state with **Request access** (only when `notDetermined`; this is the
  only other place that shows the macOS prompt) and **Open System Settings**. **Speech
  recognition** likewise, only for the `sfSpeech` engine.
- **Remove filler words** (`voiceRemoveFillerWords`, default on): see "Filler words".
- **Microphone** (device choice), **Dictation dictionary** and **Recent dictations**: see below.
- **Shortcuts**: the effective bindings of both dictation commands and of **Start or stop voice
  mode**, the **Voice mode from any app** switch (`specs/voice-conversation.md`, "Entry points"), and
  a link to Settings → Shortcuts.
- Status, microphones, recent dictations and the shortcut status are re-read when the section opens
  and when the window regains focus.

## Microphone, dictionary and recent dictations

- **Microphone** (`VoiceMicrophoneRow`, `selectedMicrophone`): "System default microphone" and the
  connected inputs listed by the helper's `inputDevices` (Core Audio: devices with input channels,
  their UID and name; listing opens no device and needs no permission). Main exposes the list as
  `orvlet:voice-input-devices` (`VoiceInputDevicesResult`); the renderer never enumerates devices
  itself. The saved value is the device UID. Main sends it as `inputDevice` with every `start` that
  captures the microphone; the helper opens that device (`kAudioOutputUnitProperty_CurrentDevice` on
  the input node) when it is connected and otherwise uses the system default input, logging that it
  fell back (the result's `input` is then `"default"`). Older saved values (browser device ids)
  match no device and therefore use the default. In test mode (`ORVLET_VOICE_TEST_AUDIO_FILE` or
  `ORVLET_VOICE_TEST_MICROPHONE`) the list is unavailable and says so; no helper is asked for it.
- **Dictation dictionary** (`VoiceDictionaryRow`, `voiceCustomVocabulary`): words and phrases the
  recognizer should expect. Main sends the first 100 as `vocabulary` with every `start`; the helper
  gives them to the on-device recognizer as contextual strings (SpeechAnalyzer `AnalysisContext`
  `.general`, or `SFSpeechAudioBufferRecognitionRequest.contextualStrings`) for dictation,
  conversations and the wake word (after the built-in "Orvlet" strings). Record mode (Orvlet Engine
  transcription) does not use them. Contextual strings bias recognition; they do not guarantee a
  spelling.
- **Recent dictations** (`VoiceRecordingsRow`): Main keeps the final text of the last 20 dictations
  that ended with text (`stopped` or `timeLimit`; never cancelled, superseded or failed ones), newest
  first, with the time and the duration, **in memory only**: nothing is written to disk and the list
  is empty after a restart. Audio is never kept. `orvlet:voice-recent-dictations` returns the list and
  `orvlet:voice-clear-recent-dictations` empties it. Settings → Voice shows them with **Copy** (to
  paste the text again) and **Clear history**. Conversation utterances are not listed (they are
  already messages in the task). The legacy settings key `voiceRecentRecordings` still parses and
  is left untouched.
  The settings hook displays only current reads from that Main-owned list. A successful Clear
  history retires every pending history read started before its acknowledgement, so a delayed focus
  reply cannot restore cleared text. Among concurrent refreshes, only the most recently started
  history read can update the list. A later refresh can show a newly recorded dictation. Failed
  Clear leaves the accepted list and pending current reads intact. Replies from a replaced platform
  or an unmounted section cannot update its successor. Microphone list and shortcut status also
  accept only the most recently started refresh, including refreshes after preference changes;
  a delayed reply cannot restore a disconnected microphone, obsolete device error or stale
  shortcut registration. Retiring an effect invalidates its pending refresh even if that same
  platform remains active. Clear history retires only history reads, leaving current device and
  shortcut results valid. These read-only refreshes never request permissions or start capture.

## Filler words

`voiceRemoveFillerWords` (Settings → Voice → **Remove filler words**, default on): Main removes
hesitation fillers from dictation text before it reaches the window, for live `transcript` events,
the final text and Orvlet Engine transcriptions, and from voice-mode utterances and captions
(`specs/voice-conversation.md`); never from the wake-word check. `removeFillerWords` in
`@orvlet/shared` (pure) removes only "um", "uh", "uhm", "erm", "hmm" and their drawn-out spellings
("ummm", "uhhh"), lower case or capitalized, as whole words: after the start, whitespace or `,;:(`
and before the end, whitespace, `,;:!?)` or a `.`/`…` that is not followed by a letter or digit.
So "um.js", "foo_um", "/usr/um", "uh-huh" and the acronym "UM" are kept, as are real words ("like",
"so", "umbrella", "huh", "mm" as millimetres). Text without a filler is returned exactly as it came.
Only the text around a removed filler is tidied: its following comma and one space go with it; at a
line or sentence start its own trailing punctuation goes too ("Hmm." → "", "wait... um... okay" →
"wait... okay"); a comma left dangling before the end or a period is dropped ("Wait, um. No." →
"Wait. No."). When a capitalized filler started a sentence, the next word is capitalized only if it
is plain lower case ("Um, so" → "So"); mixed-case words are never changed ("Um, iPhone" →
"iPhone"). Text that was only fillers becomes empty. The recent dictations list keeps the cleaned
text.

## Dictation cleanup

Row 1887 extends the filler-word pass: the same switch (`voiceRemoveFillerWords`, Settings → Voice →
**Clean up dictation**, default on) also removes false starts. `cleanDictationText` in `@orvlet/shared`
(`voiceDictationCleanup.ts`) runs `removeFillerWords` and then `removeFalseStarts`, which keeps only the
last copy of a word or phrase of up to four words that is repeated back to back with only spaces
between the copies ("I I want" → "I want", "we should we should go" → "we should go"). Repeats across
punctuation or a line break ("no, no"), words with digits, underscores or hyphens, and legitimately
doubled English words ("had had", "that that", "very very") are kept. Main applies it at the same
places as the filler pass (live and final dictation text, Orvlet Engine transcriptions, voice mode
utterances) and nowhere when the switch is off. Tests: `tests/desktop-voice-input.test.ts`.

## Comment fields

Every review comment field (`ReviewCommentForm`: artifact comments, selection comments on Markdown
and Mermaid artifacts, and the other places that add a review comment, `specs/review-feedback.md`)
has the dictation mic button on the desktop on macOS, like the composer
(`data-testid="review-comment-dictation"`). It uses the same `useDictation` hook and a textarea
target (`useTextareaDictationTarget`, shared with Quick Entry), so text goes in at the cursor, the
toggle and push-to-talk shortcuts reach the focused comment field, Esc cancels the dictation and
restores any selected text it replaced before it would close the field, and saving or cancelling
the comment cancels a running dictation. Problems (permission, language) are shown inline under the field. Starting
dictation in a comment field supersedes one running in the composer (one microphone session per
app).

## Info.plist

- Packaged (`electron-builder.config.js` `mac.extendInfo`): `NSMicrophoneUsageDescription` and
  `NSSpeechRecognitionUsageDescription`.
- Development: the dev Electron bundle (`devElectronAppBundle.mjs`) adds the same keys. Stock
  Electron already declares `NSMicrophoneUsageDescription`.
- macOS attributes the helper's microphone use to the app that spawned it (Orvlet, or Electron in
  development).

## Privacy

- Audio is processed in memory by the helper and discarded; nothing is written to disk. In
  `orvletEngine` mode the recording also passes through Main's memory to the engine, which writes it
  to a private temporary file (0600 in a 0700 folder) only while decoding and deletes it.
- Transcripts go only to the window that started the session, as editable draft text. Nothing is
  sent to a model until the user sends the message.
- Logs contain session ids, states and error codes only.

## Verification

- Swift: `protocol-tests.swift` (envelope parsing, transcript assembly and word ranges, locale normalization,
  status encoding, version 3: `--exit-after`, the ready `testAudio` flag, dictionary and device params,
  device resolution, the start result). Run by the integration gate (`voice-protocol`).
- Root tests that run the built helper (`tests/desktop-voice-input.test.ts`,
  `tests/desktop-voice-conversation.test.ts`) go through `tests/support/voice-helper-harness.ts`:
  the helper always runs with `--allow-test-audio --exit-after 90`; each test first reads the
  helper's `ready` line and fails at once with "stale: rebuild it with pnpm --dir packages/desktop
  prepare:voice" when the protocol differs; each has a 60 s timeout; waits are bounded; and every
  helper is killed in `finally` and in an `after` hook. The tests skip when no helper is built. The
  integration gate builds the helper from the checkout (`voice-helper-build`) before the root tests.
  Root cause of the earlier hang: the stale version-1 binary answered `start` with
  `mode: "conversation"` with `invalid_request`; the test threw before `client.terminate()`, and
  the live helper (waiting on its open stdin) kept the test file's process from ever exiting, which
  a per-test timeout cannot end.
- Unit: `packages/ui/test/voiceInput.test.ts` (state machine, textarea insertion, shortcut
  defaults and conflicts), `tests/desktop-voice-input.test.ts` (IPC schemas, controller ownership
  and stale-session rules with a fake helper, helper client protocol, test-mode gating).
- Engine mode: `tests/desktop-voice-input.test.ts` (record-mode `start`, `ended` with audio sent to
  a fake transcriber, the transcript and `ended` reaching only the owner, a failed transcription,
  cancel and supersede dropping the result, the preference parsing) and `protocol-tests.swift`
  (WAV framing of the recording), and the built helper in record mode on a `say`-generated file
  (a 16 kHz WAV comes back in `ended`; no transcript events, no recognizer, no microphone; the
  start result reports `input: "testAudio"` and no dictionary terms). Real
  microphone recording in engine mode needs a person to press the mic and is not verified by tests;
  the engine transcription of the recording is verified only as far as `specs/orvlet-engine.md`
  states.
- Real app (isolated profile, unpackaged, `ORVLET_VOICE_TEST_AUDIO_FILE` with a `say`-generated
  file): mic button → listening → live partial text in the composer → stop → final text; Esc
  cancel; toggle and push-to-talk shortcuts; Quick Entry; Settings → Voice; and the
  permission-denied UI with `ORVLET_VOICE_TEST_MICROPHONE=denied`. Live microphone capture needs
  a person to grant the permission and is reported as not tested when it was not.
- Microphone, dictionary and recent dictations: `tests/desktop-voice-input.test.ts` (Main sends the
  dictionary and the chosen device with `start`, never the device for a test file; the device
  list IPC; recent dictations kept in memory for stopped dictations only, newest first, at most 20,
  and cleared on request) with a fake helper, the built test-audio helper refusing the microphone,
  device listing, prompts and downloads, and `protocol-tests.swift`.
- Filler words and comment fields: `tests/desktop-voice-input.test.ts` (the cleanup rules; Main
  cleans live and final dictation text and engine transcriptions when on, leaves them when off,
  and the recent list keeps the cleaned text), `packages/ui/test/voiceInput.test.ts` (the textarea
  target inserts at the cursor and reverts on cancel within the comment length limit), and
  `packages/ui/test/reviewCommentDictation.test.tsx` (the mounted comment form exposes the mic,
  routes the configured shortcut to its focused field, replaces selected text with the active
  session's cleaned transcript, ignores a stale session, preserves concurrent edits outside the
  tracked range, restores replaced text on Escape, and cancels before form cancellation or saving).
  It also checks that a selected range reserves capacity near the comment limit, shorter partials
  update that reservation, concurrent edits within the original unused capacity survive rollback,
  and the normal limit returns after cancellation.
  This mounted test uses a fake platform bridge; the separate running-app test-audio
  check proves the visible control is connected to the desktop bridge, not real microphone capture.
- Artifact comment field in the running app (`scripts/verify-voice-comment-dictation-ui.mjs`, run
  2026-10-06; source desktop, disposable profile, scripted loopback model,
  `ORVLET_VOICE_TEST_MICROPHONE=denied`, so no microphone, no recognizer and no macOS prompt): a
  Markdown file written by a task opens with **Open as artifact**; **Comment on artifact** shows its
  own mic beside the composer's; the mic, ⇧⌘. and a Ctrl+M binding recorded in Settings → Keyboard
  Shortcuts (after **Rebind anyway**, because ⌃M is Open Model Menu by default; stored as
  `["Ctrl+m"]`) each start dictation for the focused comment field, which Main refuses as
  microphone denied, shown inline under that field only; the comment then saves. Text recognition
  into the field is not exercised: the real recognizer runs only as an owner check
  (`ORVLET_VOICE_RECOGNITION_TESTS=1`), and live capture needs the owner's microphone.
- Settings history ordering: `packages/ui/test/useVoiceSettingsExtras.row876.test.tsx` mounts
  the actual hook with controlled platform promises for Clear/read ordering, legitimate later
  refreshes, failed Clear, platform replacement and disposal. These source checks neither open a
  microphone nor qualify real Electron focus/IPC acceptance.
- This Mac's devices: `tests/desktop-voice-devices-and-dictionary.row876.test.ts` with
  `ORVLET_VOICE_DEVICE_LIST_TESTS=1` starts the built helper without test audio, sends only
  `inputDevices`, and compares the names and the default flag with macOS's own list
  (`system_profiler SPAudioDataType`). Listing opens no device and needs no permission, so agents may
  run it; it is agent-verified on this Mac (2026-10-06, challenge c8: the iPhone, MacBook Pro and
  Microsoft Teams Audio inputs, identical to `system_profiler`), so the device list is no longer an
  owner check. The real app check (`tests/fixtures/challenge-c8-real-app-ui.mjs`) opens Settings → Voice
  in an unpackaged build without test audio and finds the same names in the Microphone list. The same
  test file holds the owner's dictionary check (below).
- Dictionary with the real recognizer on a test file: the dictionary test in
  `tests/desktop-voice-devices-and-dictionary.row876.test.ts` (`ORVLET_VOICE_RECOGNITION_TESTS=1`)
  feeds a `say`-generated sentence to the built test-audio helper twice; it fails unless the word
  comes back differently without the dictionary and spelled as entered with it, so it cannot pass
  vacuously (`ORVLET_VOICE_DICTIONARY_WORD` picks another word). A test-audio helper never opens
  the microphone, and on macOS 26 and later the SpeechAnalyzer path needs no Speech Recognition
  authorization: a `tccd` log captured during the run (2026-10-14, macOS 27.0.1, row 876 receipt)
  shows no TCC request at all from the helper. On macOS 14–25 the SFSpeechRecognizer path refuses
  to start (`speech_permission_missing`) unless speech recognition is already authorized, and
  never asks. So agents may run this test; it is agent-verified on macOS 27 ("Zorc" without the
  dictionary, "Zorvexa" with it).
- Non-default input in the installed app: `tests/fixtures/row876-installed-app-microphone-choice.mjs`
  starts the installed, signed `/Applications/Orvlet.app` with `open -n` (so macOS credits the
  microphone to Orvlet, which must already be allowed; the fixture aborts before any capture
  otherwise) on a disposable home, chooses a virtual loopback input (default "Microsoft Teams
  Audio") in Settings → Voice → Microphone, adds a dictionary word, presses the composer mic, plays
  a `say` sentence into that device and checks the composer text, the saved Core Audio UID, the
  helper's `input` and Recent dictations. It never selects or captures the built-in microphone and
  never clicks Copy (that would replace the owner's clipboard). With `ORVLET_ROW876_APP=worktree`
  the same flow runs in the checkout's unpackaged Electron build (so a helper change can be checked
  before the installed app is rebuilt); macOS then credits the capture to the process that started
  it, and the same "Allowed" precondition applies.
- Configuration-change echo on a chosen input: a built helper started without test audio is asked
  for `inputDevices`, then `start` with `inputDevice` set to the virtual loopback device, and a `say`
  sentence is played into that device; it must answer with that device's UID as `input` (anything
  else is cancelled at once) and return the sentence on `stop`. Recorded in the row 876 receipt
  (`helper-loopback/`): the helper from the 2026.10.11 app ended 2 of 3 such sessions with
  `audio_device_lost` within 0.1 s, the fixed helper finished all 3 with the dictionary word spelled
  as entered.
- Owner checks (need a person and real speech): dictating into a physical non-default
  microphone (for example an iPhone Continuity microphone) captures from it; the other root
  recognizer tests with `ORVLET_VOICE_RECOGNITION_TESTS=1` that need speech recognition already
  authorized.

## Live meetings

The existing signed voice helper also implements `meetingStart`, `meetingRead` and `meetingStop` for the [Meetings](meetings.md) capture lease. This is separate from dictation sessions: Main owns the window-bound audio process, and the Local Host owns meeting pages. Meeting capture uses bounded PCM batches, microphone and optional ScreenCaptureKit Mac audio, with a four-hour deadline. The renderer receives validated transcript segments, never audio bytes. Hermetic test mode requires an audio file and refuses system capture or permission prompts. The dictation ten-minute recording limit remains unchanged.

## Hold to dictate

Holding the mouse button in any text field can start this dictation; see `specs/voice-hold-to-dictate-row2674.md` (setting `voiceHoldToDictate`, default off).

## Hardware voice processing & protocol version 6

Version 6 adds:

- Opt-in hardware voice processing (beamforming & acoustic echo cancellation via
  `AVAudioInputNode.setVoiceProcessingEnabled(true)` in `MicrophoneSource`) enabled by setting
  `voiceProcessingEnabled` (**Settings → Voice** → **Hardware echo cancellation & voice isolation**,
  default `false`), CLI `--voice-processing`, and `start` param `voiceProcessing`.
  When enabling voice processing fails or yields an invalid format, the helper logs a diagnostic,
  disables voice processing, renegotiates the input format, and falls back to standard capture. When
  enabling voice processing produces multi-channel deinterleaved input (e.g. 9-channel Float32),
  mono channel 0 is extracted cleanly before resampling/converting to the recognizer target format.
- `SpeechTranscriber` + `Speech.SpeechDetector` ANE VAD support on macOS 26+ (all 9 pre-installed
  English locales alongside `DictationTranscriber`) and the `activity` session event:
  `{"type":"event","session","event":"activity","speaking":true|false,"source":"speechDetector","atMs":number}`.

## Native macOS shell (`OrvletMac`) voice capability honesty (MAC-17)

- **Capability probe (`voiceCapabilities`).** `packages/web/src/nativeMacBridge.ts` and
  `packages/web/src/nativeMacBridgeProtocol.ts` wire Swift's `voiceCapabilities` (`{}` ->
  `{ nativeHelperAvailable, webSpeechFallback }`) into `IPlatformService.getVoiceStatus` (and
  `getVoiceCapabilities` on `NativeMacPlatformService`).
- **Staged helper vs absent helper.**
  - When `orvlet-voice` is not bundled (`nativeHelperAvailable: false`), `getVoiceStatus` honestly
    reports `{ supported: false, unsupportedReason: "helper-missing", microphone: null,
    speechRecognition: null, inputSource: "microphone" }` with a plain-English message noting
    whether local Web Speech read-aloud remains available.
  - When `orvlet-voice` is staged in `OrvletMac.app` (`nativeHelperAvailable: true`),
    `getVoiceStatus` reports `supported: true` with `microphone: null` and
    `speechRecognition: null` (never fabricating granted permissions or installed language models).
  - Bridge errors or malformed responses fail closed to `nativeHelperAvailable: false` and preserve
    honest runtime `window.speechSynthesis` availability detection.
- **Preserved Web Speech read-aloud and honest capture gates.** `nativeMacBridge.ts` leaves
  `startVoiceDictation`, `listEngineVoices`, and `synthesizeEngineSpeech` undefined while those
  native session RPCs are not wired in `OrvletMac`, so composer/comment mic buttons stay hidden
  rather than failing on click and `ReadAloudAction` preserves shared local Web Speech
  (`window.speechSynthesis`) read-aloud without network fallback.
- **Verification.** `packages/web/test/nativeMacBridge.test.ts` verifies `voiceCapabilities` and
  `getVoiceStatus` both with and without a staged `orvlet-voice` helper, Web Speech fallback
  preservation, and fail-closed bridge errors. Live microphone capture via `orvlet-voice` and
  WKWebView `speechSynthesis` audio output remain live macOS checks.
