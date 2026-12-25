# Voice conversation mode

## Goal

The user can talk with the open task hands-free. `/voice` or the composer's **Voice mode** button
starts a mode in which Orvlet listens continuously, sends what the user said when they pause,
speaks the reply sentence by sentence while it streams, and stops speaking when the user talks over
it. An optional wake word ("Hey Orvlet") starts the mode without touching the Mac.

Speech in and out run on this Mac: Apple's on-device recognition through the voice helper
(`specs/voice-input.md`) or the bundled Orvlet Engine, and local system voices or Orvlet Engine
voices for speech (`specs/task-quick-actions.md` §7, `specs/orvlet-engine.md` "Voice"). Nothing
leaves the Mac except the transcript of each utterance, which is sent to the task's chosen model as
an ordinary message, exactly as if it had been typed. The mode works with every provider because it
only uses the normal send path.

References: Codex "Realtime voice" (`/voice`), Goose "Live voice mode", Hermes "Wake word". Orvlet
keeps everything local; there is no realtime vendor API.

## Scope and non-goals

- Desktop, macOS 14 or later, with the voice helper built (the same support rules as dictation).
- One conversation per window, bound to the task that was open when it started. It needs an existing
  task: on the new-task page `/voice` and the button explain "Send a first message, then start voice
  mode." Switching to another task, closing the task or the window ends the mode.
- Not in scope: voice for Quick Entry, voice answers to questions (`userInput`), plan approvals or
  workspace hook reviews, and speaking tool output. Those stay on screen.

## Ownership

```
renderer (task pane: voice mode panel, conversation state, speech queue)
   │ IPlatformService: startVoiceConversation, stopVoiceConversation, onVoiceConversationEvent,
   │                   getVoiceMicState, onVoiceMicState, onVoiceWake
   ▼ runtime-validated IPC
Electron Main ── voice controller: the one microphone session (dictation, conversation or wake word),
   │             voice activity detection, utterance commits, wake word gating and detection
   ▼ stdin/stdout JSON lines
orvlet-voice helper: capture, levels, on-device recognition (or recording), commits
```

- **Main** (`packages/desktop/src/main/voice/`) owns the microphone session. At most one session
  runs: a dictation, a conversation or the wake-word listener. An explicit start (dictation or
  conversation) supersedes the other explicit kind (the old owner receives `ended` with
  `superseded`) and pauses the wake-word listener until it ends. Main runs voice activity detection
  on the helper's level events (`voiceActivity.ts`, pure), commits an utterance when the user
  pauses, and sends the conversation's events only to the window that started it. It keeps no task
  or transcript state beyond the utterance in flight and never logs transcripts.
- **Renderer** owns the conversation state (`packages/ui/src/lib/voiceConversationState.ts`, pure),
  the reply speech queue, and every task action: sending an utterance through the task pane's normal
  send path, answering an approval with the `resolveInteraction` command, and stopping a turn with
  the pane's Stop. It reads the task through the conversation snapshot like the rest of the pane.
- **Helper** captures audio, reports levels and recognizes (or records) speech. It never decides
  when an utterance ends.

## Helper additions (added in protocol version 1; version 2 in `specs/voice-input.md`)

- `start` accepts `mode: "conversation"` with `recognize` (default `true`). The helper captures
  exactly as in dictation (same permission rules; never starts the audio engine unless microphone
  access is `granted`, or with a test `audioFile`) and emits, about every 100 ms,
  `{"type":"event","session","event":"level","db"}` (RMS level of the last frame in dBFS, clamped
  to -100…0) and, when `Speech.SpeechDetector` ANE VAD emits activity results on macOS 26+,
  `{"type":"event","session","event":"activity","speaking":true|false,"source":"speechDetector","atMs"}`.
  With `recognize: true` it recognizes on device (`SpeechTranscriber` or `DictationTranscriber`
  with the contextual string "Orvlet", or `SFSpeechRecognizer` on macOS 14–25) and its
  `transcript` events carry the text since the last commit. With `recognize: false` (Orvlet Engine
  transcription) it only records 16 kHz mono PCM since the last commit (at most 2 minutes; older
  audio is dropped). When `voiceProcessingEnabled` is on (or `--voice-processing` is passed),
  `start` enables hardware voice processing (AEC/beamforming) on `MicrophoneSource` with automatic
  format renegotiation and fallback so speaker Voice Mode runs full-duplex without TTS echo
  feedback.
- `commit {session}` → `{text, audio?}`: ends the current utterance. Recognizing: finalizes the
  audio received so far (`finalize(through: nil)`; on macOS 14–25 the request is ended and a new
  one begins on the same capture) and returns the text since the previous commit. Recording: returns
  the audio since the previous commit as a base64 WAV file and `text: ""`. The next utterance starts
  empty. `no_session` for any other session.
- `stop` and `cancel` end a conversation session; `stop` behaves like `cancel` (nothing is pending).
  The 10-minute session limit does not apply to conversation sessions; they run until stopped.

## Voice activity and turn taking (Main)

`voiceActivity.ts` is a pure detector fed with `(db, atMs)` frames (and synced when native ANE
`SpeechDetector` `activity` events arrive):

- When a native `speechDetector` `activity` event reports `speaking: true`, Main starts the active
  speech turn immediately if not already speaking; when it reports `speaking: false` while a turn is
  active, Main commits the utterance immediately and resets the dBFS detector so silence-tail
  waiting is bypassed without double-committing. Otherwise the dBFS baseline continues:

- Noise floor: starts at -60 dBFS; a quieter frame lowers it at once (not below -100), otherwise it
  rises by 0.05 dB per frame (0.5 dB/s).
- A frame is voiced when `db > clamp(floor + 15, -60, -30)`.
- **Speech start**: 2 consecutive voiced frames (about 200 ms). The start time is the first voiced
  frame.
- **Speech end** (the user paused): 8 consecutive unvoiced frames (about 800 ms) after a start, or
  60 seconds of continuous speech.
- Frames that never reach a start are ignored.

On speech start Main sends `activity {speaking: true, at}`. On speech end it sends
`activity {speaking: false, at}`, calls `commit`, and when the text is not empty sends
`utterance {text, startedAt, endedAt}`. With `recognize: false` Main first transcribes the committed
audio with the Orvlet Engine (`OrvletEngineMediaService.transcribe`, as dictation does); a failed
transcription sends `notice {code: "transcription_failed", message}` and the conversation keeps
listening. Commits run one at a time in order; a commit of a session that ended is dropped.

## Wake word

- Setting `voiceWakeWordEnabled` (Settings → Voice → **Wake word "Hey Orvlet"**), off by default.
- Main listens for it only when all of these hold (`voiceWakeWord.ts`, `shouldListenForWakeWord`,
  pure): the setting is on; voice is supported; the microphone permission is already `granted` (the
  wake word never causes a permission prompt), or `notRequired`, which only a test-audio helper
  (`--allow-test-audio`, an unpackaged test build playing `ORVLET_VOICE_TEST_AUDIO_FILE`) reports
  because it never opens a microphone; when the on-device recognizer hears the phrase,
  wake word never causes a permission prompt), or `notRequired`, which only an unpackaged test-audio
  helper reports because it reads a file instead of the microphone; when the on-device recognizer hears the phrase,
  on-device recognition is `installed` for the language; at least one main window is open;
  the screen is not locked and the Mac is not going to sleep; no dictation or conversation is running;
  and at least 2 seconds passed since the last detection. Main re-evaluates on setting changes,
  window open and close, lock, unlock, suspend and resume, and when a session ends.
- Listening is a conversation-mode helper session owned by Main. At every speech end Main commits,
  checks the text for the phrase and drops it. Partial transcripts are checked as they arrive. Nothing
  is sent anywhere, stored or logged.
- What hears the phrase follows Settings → Voice → transcription engine (`voiceHearingRoute.ts`,
  `wakeWordRoute`, pure). **On-device** (the default): the helper's recognizer, with live partial
  transcripts. **Orvlet Engine** or **Local Whisper**: the helper only records (`recognize: false`,
  so no speech-recognition permission is involved), Main's level-based detection makes the turns, and
  each committed utterance is transcribed in memory by the engine exactly like an engine dictation,
  with the chosen Whisper checkpoint for Local Whisper (no Silero VAD model is needed for the wake
  word). Local Whisper without a checkpoint, or an engine route in a build without the engine, does
  not listen (logged as `model_missing` / `not_supported`). Only the on-device route needs the
  language's speech model, so the gate skips that check for the engine routes
  (`wakeWordRecognizer`). The audio passes through Main's memory to the engine, which deletes its
  temporary file, as for engine dictation.
- The phrase matches when a greeting (`hey`, `hi`, `okay`, `ok`) is directly followed by the name,
  accepting the spellings a recognizer produces for it: `orvlet`, `orvlets`, `orvelet`, `orvlette`,
  `orv let`, `orb let`, `or let`, and `orblet` (what local Whisper `faster-whisper-base` wrote for a
  macOS system voice saying the name in the row 248 run) (lowercase, punctuation removed). This list
  is a heuristic and has not been checked against every voice or a human speaker.
- On a match Main ends the listening session, shows and focuses the focused (else last focused) main
  window and sends it `orvlet:voice-wake`. That window starts voice mode on its open task exactly as
  the button does. Without an open task it shows "Open a task to talk with Orvlet." and nothing
  starts; wake listening resumes after the cooldown.
- The wake word runs only while Orvlet is running with a window; quitting or closing the last window
  stops it.

## Microphone indicator

Main broadcasts `orvlet:voice-mic-state` `{live, purpose}` (`purpose`: `dictation`,
`conversation`, `wakeWord` or null) to every window whenever it changes; `orvlet:voice-mic-state-get`
returns the current value. The workspace shell (`VoiceMicIndicator`, `data-testid="voice-mic-indicator"`)
shows a microphone pill at the top center of the window whenever `live` is true: "Listening for "Hey Orvlet"" for the wake word, "Voice mode" for a conversation and
"Dictating" for dictation. It is visible in every window, whichever window owns the session.
macOS shows its own microphone indicator as well.

## Renderer

### Entry points

- `/voice` in a task's composer (an app slash command, listed in the `/` menu; a CLI or custom
  command with the same name wins). Sent while voice mode runs, it ends it.
- The composer's **Voice mode** button (audio-lines icon, accessible name "Live voice",
  `data-testid="v4-composer-voice-mode"`), shown in an existing task on the desktop. At rest it is the
  "Voice conversation" row of the composer's Options panel (Workspace section,
  `specs/composer-controls.md` "Control grouping"); while the mode runs it sits in the primary row next
  to the dictation mic as "End live voice". Pressed again, it ends the mode. On the new-task page there is no button and `/voice` says "Send a first message, then
  start voice mode."
- The wake word (above).
- The **Start or stop voice mode** shortcut (`toggleVoiceMode`, window channel, default ⌥⌘; /
  Ctrl+Alt+;, rebindable in Settings → Shortcuts): stops voice mode in the pane where it runs,
  otherwise starts it in the focused task pane, else the most recently registered one
  (`toggleVoiceModeFromShortcut` in `voiceModeRegistry.ts`). With no task pane it shows "Open a task
  to talk with Orvlet."
- **Voice mode from any app** (Settings → Voice → Shortcuts, `voiceModeGlobalShortcutEnabled`,
  default off; accelerator `voiceModeGlobalShortcut`, default `CmdOrCtrl+Alt+;`): Main registers a
  system-wide shortcut (`voiceModeShortcut.ts`, the Quick Entry registration: validated, never a
  macOS system combination, unregistered while a shortcut is being recorded and on quit). Pressed in
  any app, it restores, shows and focuses the front main window (focused, else most recently
  focused) and sends it `orvlet:voice-mode-toggle`; that window toggles voice mode exactly like the
  in-app shortcut. Main never opens the microphone for it: the pane starts voice mode through the
  usual path and its permission checks. `orvlet:voice-mode-shortcut-status` reports whether it is
  registered, or taken by another app ("in-use"), for the Settings row. macOS only.

Starting checks voice status like dictation (`resolveDictationReadiness`): a `notDetermined`
microphone shows the macOS prompt (this is the user's explicit action); denied, unavailable and
error states show the same messages as dictation in a toast and the mode does not start.

### State machine (`voiceConversationState.ts`, pure, unit tested)

```
off ──start──▶ starting ──started──▶ listening ──utterance(send)──▶ thinking
                  │                     ▲  ▲                          │ reply text
                  └──failed──▶ error    │  └──────turn settled, queue drained───── speaking
                                        └──barge-in────────────────────────────────┘
any ──stop / ended / task changed──▶ off
```

- `listening`: the mic is open and nothing is pending. `userSpeaking` follows `activity`; the live
  caption shows the transcript since the last utterance.
- `thinking`: an utterance was sent; the task is working and nothing has been spoken yet.
- `speaking`: reply sentences are being spoken.
- `approvalPending` (a flag in any active phase): the task waits for an approval or answer. The panel
  says "Waiting for your approval on screen" and, when voice may answer it, "Say "approve" or
  "deny"". Each request is announced once: "Approval needed. Say approve or deny." or "Approval
  needed. Please answer it on screen." (no tool details are spoken).
- `error`: start failed or the session ended with an error; the message stays until dismissed or
  voice mode starts again.

### Utterance decisions (`decideUtterance`)

1. An utterance that began while a reply was spoken (from 300 ms before it started until 300 ms
   after it ended), without a barge-in, is the reply's own echo and is dropped, unless the user kept
   talking more than 1 second after the reply ended; then the leading words that match the spoken
   reply are removed and the rest is used. Echo is checked first, so the spoken prompt "Say approve
   or deny." can never answer a request.
2. While an approval or question is pending: "approve" / "deny" commands answer a permission request
   when voice may answer it (below); anything else is not sent to the model and "Please answer it on
   screen." is spoken (at most once per request).
3. Otherwise the text (trimmed, with a leading echo removed after a barge-in) is sent. In `thinking`
   it is sent like a typed follow-up while the task runs (the composer's normal delivery). When the
   send is refused (for example the task asks how to deliver a message while it runs), "I couldn't
   send that." is spoken and the panel says so.

### Speaking the reply (sentence chunking)

- After an utterance is sent, the assistant text rows that appear after the rows present at send time
  are the reply. `voiceSpeechChunker.ts` (pure) receives each row's whole text as it streams and
  returns the sentences that are complete: text up to `.`, `!`, `?` or `…` followed by whitespace, a
  blank line or a list item; decimals, common abbreviations (e.g., i.e., Mr., Dr., vs., etc.) and
  ellipses inside a sentence do not end it. A sentence longer than 220 characters is cut at the last
  `,`/`;`/`:` or space before the limit. When the row stops streaming (or the turn settles) the rest
  is flushed.
- Before speaking, Markdown is reduced to speech: fenced code blocks and tables are replaced by
  "(code on screen)" / "(table on screen)" once each, inline code, emphasis, heading and list
  markers are removed, links become their text, and bare URLs become "(link)".
- The speech queue speaks sentences in order with the Read aloud voice (`speechRenderer`, the same
  function Read aloud uses): Kokoro or a consented voice profile when Voice type is `kokoro` /
  `voiceProfile` (rendered by Main through `orvlet speech`, `synthesizeLocalSpeech`,
  `specs/local-speech-routes.md`, "Desktop"; a sentence includes the model load, and a Kokoro result
  with `espeakFallback: false` puts "Kokoro is skipping words outside its dictionary …" on the panel
  once), the Orvlet Engine voice when `readAloudEngineVoice` or the neural voice is chosen (rendered by
  Main, `synthesizeEngineSpeech`, at normal speed `1`), otherwise a local system voice
  (`speechSynthesis`, `localService` voices only). Starting voice speech stops Read
  aloud. Without any local voice the reply is shown but not spoken, and the panel says "No local
  voice: replies are not spoken."
- The mode returns to `listening` when the turn has settled (not running, nothing streaming, no
  pending approval) and the queue is empty.

### Barge-in (`decideBargeIn`)

While `speaking`, the user interrupts when:

- with live transcripts (on-device recognition): speech activity is on and the caption heard since the
  reply started has at least one word, and at least half of its words do not occur in the recently
  spoken text (so the reply's own echo does not interrupt it);
- without live transcripts (Orvlet Engine transcription): speech activity has lasted 600 ms.

A barge-in stops speaking at once, drops the queued sentences and the rest of the reply, stops the
task's turn when it is still running (the pane's Stop), and returns to `listening`. The utterance
that follows is sent normally.

### Approval by voice (`voiceApproval.ts`)

- Setting `voiceConversationApprovals` (Settings → Voice → **Let voice answer approvals**), off by
  default.
- Voice may answer a pending request only when the setting is on, the request is a tool permission
  request (`kind: "permission"`), and it is not Full-access-class or security-sensitive. That uses the
  remote-control rule (`resolveRemoteApproval`, `specs/remote-control.md`): only the one-time allow and
  deny options; never Full access, "always" rules or custom options; never a sandbox escape, a high or
  critical risk request, a request marked high risk, Computer Use or secret files, and never a
  request without a one-time allow. For those, neither "approve" nor "deny" is accepted by voice.
- Commands (lowercase, punctuation removed, whole utterance): approve: `approve`, `approve it`,
  `approve once`, `yes approve`, `i approve`; deny: `deny`, `deny it`, `reject`, `decline`,
  `no deny`. "Yes" and "no" alone are not commands.
- An accepted command sends `resolveInteraction` with the chosen one-time option id and says
  "Approved." or "Denied.". The approval card on screen is unchanged and can always be used.

### Coordinate other tasks (ledger row 1891)

While voice mode listens, the user can start a new task, ask about another task and steer one, by
sentences that name a *task* (`packages/ui/src/lib/voiceTaskCommands.ts`, pure, English):

| Say | Does |
| --- | --- |
| "Start a new task to fix the login bug" (also "create a task for …", "new task: …") | Starts a task in the open task's project with that text as its first message, in **Ask before changes** (the `createSession` command the composer and the messaging channels send). Says "Started a new task." |
| "What's the status of the build task?" (also "how is the build task going", "check on the build task", "which tasks are running") | Says one sentence from the Agents page's task list: working (and on what), waiting for your approval or answer, done with the start of its last reply, stopped with an error. Sends nothing to any task. |
| "Tell the build task to also run the linter" (also "ask the docs task to …", "steer the refactor task toward …") | Sends that text as a message to the named task through the same `sendText` command: a running task takes it as guidance for its current turn (`requestedDelivery: "guide"`), a settled one starts a turn. The task keeps its own mode and model. Says "Told <task>." |

- **Only explicit sentences.** Every pattern contains the word "task" and the whole utterance must
  match, so "tell me about the build", "start the dev server" or "what's the status of the build" are
  ordinary messages to the open task. While an approval or question is pending only approve/deny are
  taken, as before.
- **Naming a task.** The spoken name's words must all appear in exactly one task title of the window
  (any project, the Agents page's list); "this" means the open task. Several matches are asked back
  ("Which task do you mean: A or B?") and nothing is sent; no match says "I couldn't find a task called
  X." An exact title wins over longer titles containing its words.
- **Safety.** A started task always asks before changes. A task waiting for an approval is not steered
  ("That task is waiting for your approval. Answer it first."), so a spoken message never stacks on a
  prompt. Nothing is sent to a task that was not found. The approval, mode and tool rules of the target
  task are unchanged; the voice command only sends a message.
- Implementation: `decideUtterance` returns `taskCommand` when the pane can run commands;
  `useVoiceConversation` calls `runTaskCommand` and speaks its answer; `useVoiceTaskCommands`
  (`packages/ui/src/v4/voice/useVoiceTaskCommands.tsx`) subscribes to the task list only while voice mode
  is on and mounts a start or steer worker in the target task's own project scope, like
  `MessagingChannelsHost`.

Tests: `packages/ui/test/voiceTaskCommands.test.tsx` (parser and refusals, name resolution, spoken
status, utterance decision, the command runner against a task list, steer decisions, and the start and
steer workers sending `createSession` / `sendText` to the right task through the conversation context in
jsdom).

### Panel

Above the composer while the mode is on (`data-testid="voice-conversation-panel"`,
`data-voice-phase` = the phase, `data-voice-input` and `data-voice-hearing` = the route below): a large state indicator (Listening, Hearing you, Thinking,
Speaking, Waiting for approval, Starting, the error text), the live caption, a short hint
(`data-testid="voice-conversation-hint"`: a notice when there is one; "Say "approve" or "deny""
while the first pending request is one voice may answer, with `data-voice-approval-by-voice="true"`
on the panel; otherwise "Speak naturally; pause to send. Talk over the reply to interrupt."), the
route line, the spoken
background-job notes, and a large **Stop** button
(`data-testid="voice-conversation-stop"`) that ends the mode: the mic closes and speech stops; the
task itself is not stopped. An **Avatar** button shows an on-device face in place of the state icon
that moves its mouth with the synthesized speech and shows each sentence's expression
(`specs/voice-avatar.md`, row 1629); off by default, and off leaves the panel as described here.

### Route line (row 1491)

The start result carries `hearing` (the route Main actually started: `onDevice`, `orvletEngine`,
`localWhisper` with the checkpoint folder's name, or `testScript` for scripted test transcripts) and
`input` (`microphone` or `testAudio`); an older Main omits both. While the mode listens, thinks or
speaks, the panel shows one line (`data-testid="voice-conversation-route"`, `describeVoiceRoute`,
pure) built only from those reports, the task snapshot's `config.model` and the speech backend the
attempt created: for example "Microphone on · hearing with local Whisper (faster-whisper-base) ·
replies from qwen3-8b · replies spoken with Orvlet Engine voice" (or "the neural voice (Qwen3-TTS)"
when the Read aloud voice type is Neural voice, "Kokoro (local model)", "a voice profile (local
model)", "system voice"). Parts that were not reported are
left out, never guessed. Stop closes the panel; Main then holds no microphone session
(`micPurpose` null) and speech is cancelled.

### Timed source captions (rows 1065, 1491, 1492)

The panel distinguishes what is still being heard from what was finalized:

- The live caption is the current partial segment. A finalized utterance that the mode acted on
  (sent to the task, or taken as an approval answer or an answer-on-screen prompt) is retained as
  one timed caption with the speech start and end Main reported for it (`startedAt`/`endedAt` of
  the utterance event). Echo and empty utterances caption nothing, so the reply's own voice never
  appears as the user's words. The post-echo-strip text is what is captioned for a sent utterance.
- Both come from the one incremental transcription session of the attempt
  (`specs/incremental-transcription-session.md`): transcript events replace the partial segment,
  acted-on utterances close it. The session lives in renderer memory only and is cleared when
  the mode ends, errors or is stopped; captions are never stored, sent or logged. The utterance
  itself is still sent as an ordinary task message, exactly as before.
- The panel shows the last three timed captions (`data-testid="voice-conversation-captions"`)
  with their offsets from the first caption's start (`mm:ss–mm:ss`). Captions stay visible while
  the task thinks, runs tools in the background and speaks, so an interruption or a follow-up
  sent during `thinking` never loses what was already said.
- Captions are source-language only. Live translation is not implemented: no translation model
  or provider route is wired into voice mode, nothing is translated silently or by a stand-in,
  and the interface language stays English. Row 1492 therefore remains open for its translated
  track, licensed two-language media and measured latency; only its timed source-caption half
  is provided here. The translated-track domain contract lives in
  `specs/timed-translated-captions.md`.

### Background jobs (row 1491)

Approved tool and reasoning jobs keep running in the task while voice mode listens, thinks and
speaks; voice mode never starts, stops or replays them. The snapshot's `backgroundWorks` list is
the one owner of job state (`packages/shared/src/orvlet-protocol-v4/snapshot.ts`); the renderer
only announces transitions of that list:

- A job this voice attempt first saw as `running` is announced at most twice: once when it has
  been running for at least one minute ("<title> is still running."), and once when it leaves
  `running` ("<title> finished." / "failed." / "was cancelled."). A job that was already finished
  when voice mode started, and a job that disappears without a finished state, are never
  announced: history is not replayed into speech.
- The decision is pure (`packages/ui/src/lib/voiceBackgroundJobs.ts`): given the previous and the
  next `backgroundWorks` list, the attempt's announced set and the current time, it returns the
  announcements to speak. Each announcement carries the job's `anchorRowId`, the transcript row
  the job belongs to, so the spoken completion is linked to the visible transcript (the finished
  job's result itself arrives as the usual `backgroundResult` row).
- Announcements go through the same speech queue as replies and approval prompts, so a barge-in
  or Stop drops unsaid ones with the rest of the queue; the announced set is per attempt and is
  cleared when speech is released. Nothing about a job is spoken from any second source.
- The panel lists the attempt's last three spoken announcements (`data-testid="voice-background-jobs"`,
  each with `data-anchor-row-id`) and, when the job has an anchor row, a **Show in transcript**
  button that scrolls that row (`[data-row-id]`) into view.

## Settings → Voice

Two rows are added under the dictation rows, in a **Voice mode** subsection:

- **Let voice answer approvals** (`voiceConversationApprovals`, default off): "Say "approve" or
  "deny" for ordinary tool approvals. Full access, high-risk and security-sensitive requests always
  need the screen."
- **Wake word "Hey Orvlet"** (`voiceWakeWordEnabled`, default off): "Listens on this Mac while Orvlet
  is open. Nothing is recorded or sent." with a status line: "Listening", "Paused while voice is in
  use", "Needs microphone access", "Needs the on-device speech model for <language>" or "Not
  available".

## Privacy

- The microphone opens only on an explicit user action (dictation, `/voice`, the Voice mode button)
  or while the wake word is enabled; the microphone pill is visible whenever it is open.
- Audio stays in the helper's memory (and, for Orvlet Engine transcription, passes through Main's
  memory to the engine, which deletes its temporary file). Nothing is written to disk and nothing is
  sent anywhere; only the text of an utterance is sent to the chosen model, as with typing.
- Wake-word transcripts are checked in Main's memory and dropped.
- Logs contain session ids, phases and error codes only.

## Test mode (unpackaged builds only)

On top of the dictation test switches (`specs/voice-input.md`):
`ORVLET_VOICE_TEST_TRANSCRIPTS="first|second|…"`, together with `ORVLET_VOICE_TEST_AUDIO_FILE`,
makes conversation and wake-word sessions record (no recognizer, so no speech-recognition
authorization) and return these texts, in order, as the transcripts of successive utterances; the
voice activity detection still runs on the file's real audio levels. A packaged app ignores it.
With `ORVLET_VOICE_TEST_AUDIO_FILE` alone (no scripted transcripts) the wake listener hears the file
through the chosen route's real recognizer: the gate accepts the test-audio helper's `notRequired`
microphone and, for the on-device route, still requires the language's speech model to be installed.

## Verification

- Unit (`packages/ui/test/voiceConversation.test.ts`): the state machine, utterance decisions,
  echo handling, barge-in, sentence chunking and Markdown reduction, approval-by-voice rules.
- Background jobs (`packages/ui/test/voiceBackgroundJobs.test.ts`): a job seen running is
  announced once when long-running and once when it finishes, fails or is cancelled, linked by
  its `anchorRowId`; jobs already finished at start, and repeated snapshots, announce nothing.
- Wake word through the engine (`tests/voice-wake-engine.row248.test.ts`): route and gate rules,
  the manager skipping the language check for engine routes, a local Whisper wake listener with a
  fake helper; and, with `ORVLET_ENGINE_TEST_BINARY` and `ORVLET_VOICE_TEST_WHISPER_CT2`, the built
  helper on `say` files with the real engine's local Whisper: "Hey Orvlet" after another utterance
  wakes, "Hey Arthur" does not.
- Wake word through the on-device recognizer (`tests/voice-wake-ondevice.row248.test.ts`): the
  built test-audio helper with `recognize: true` plays `say` files into Main's real voice controller,
  driven by Main's real wake manager on the on-device route (`readRecognizer` from the default
  engine, `testInput: false`, so the language gate runs): "Good morning. … Hey Orvlet!" must wake,
  "Hey Arthur, good morning." must not, and the second file must be heard (a non-empty transcript).
  It runs with `ORVLET_VOICE_RECOGNITION_TESTS=1` only, and then skips with a message (never passes)
  unless the helper's `status` (read without prompting) reports Speech Recognition `authorized` or
  `notRequired` and the language `installed`. On macOS 26 and later the SpeechAnalyzer path of a
  test-audio helper needs no Speech Recognition authorization and opens no microphone (see
  `specs/voice-input.md`, "Dictionary with the real recognizer on a test file").
- On-device conversation recognizer (`tests/desktop-voice-conversation.test.ts`, same switch): skips
  with a message, instead of returning as a pass, when the language is not `installed`.
- Wake word through the on-device recognizer (`tests/voice-wake-ondevice.row248.test.ts`): the skip
  rules and, with a fake test-audio helper, Main's real wake manager listening on the on-device route
  (`recognize: true`) only when the model is installed. With the recognizer switch
  `ORVLET_VOICE_RECOGNITION_TESTS=1`, Main's real wake manager and controller, wired as Main wires
  them for an unpackaged test-audio run, hear `say` files through the built helper's on-device
  recognizer: "Good morning. … Hey Orvlet!" must wake, "Hey Arthur, good morning." must not. The
  listener must reach `listening` and the recognizer must return text for each file, so a silent run
  fails rather than passes.
- Recognizer tests and their skips: the root tests that run Apple's real on-device recognizer (this
  wake test and the conversation utterance test in `tests/desktop-voice-conversation.test.ts`) run
  only with `ORVLET_VOICE_RECOGNITION_TESTS=1`. Before the recognizer starts, each reads the helper's
  `status`, which only reads state and never prompts, and is skipped with the reason, never passed,
  unless speech recognition is `granted` or `notRequired` and the en-US speech model is `installed`.
  Like the row 876 dictionary test (`specs/voice-input.md`, "Verification"), they may be run by
  agents on macOS 26 and later, where SpeechAnalyzer needs no Speech Recognition authorization and
  the test-audio helper never opens the microphone; on macOS 14–25 they run only when speech
  recognition is already authorized. The owner's live-microphone session
  (`scripts/voice-owner-live-mic.mjs`) runs both first and records their TAP pass, fail and skip
  counts in its receipt.
- Local loop (`tests/voice-local-loop.row1491.test.tsx`, run with the UI tsconfig): the built
  helper plays one `say` recording into Main's real controller, whose events drive the real hook
  and panel in JSDOM with a scripted task and a fake system voice: listening → thinking → speaking
  → barge-in (synthesis cancelled mid-sentence, the rest of the reply never spoken, the turn
  stopped once) → the next utterance → listening; the long background job's completion spoken once
  with its anchor row; nothing approved or re-sent; the route line; Stop releases capture. With
  `ORVLET_ENGINE_TEST_BINARY`, `ORVLET_VOICE_TEST_WHISPER_CT2` and `ORVLET_VOICE_TEST_SILERO_VAD` the
  same loop hears through the engine's streaming local Whisper with Silero VAD instead of scripted
  transcripts.
- Main (`tests/desktop-voice-conversation.test.ts`): the detector on `say`-generated audio files
  (decoded levels), conversation commits and routing with a fake helper, supersede and owner rules,
  engine transcription of committed audio, wake-word phrase matching and gating, the IPC schemas;
  and the built helper in conversation mode on a `say`-generated file with `recognize: false`
  (level events, commits returning WAV). The recognizing path runs only with the recognizer switch,
  speech recognition already authorized or not required, and the en-US model installed (all checked
  without prompting); otherwise it is skipped with a message (above).
- Swift (`protocol-tests.swift`): level computation, commit result encoding.
- Voice mode shortcuts (`packages/ui/test/voiceConversation.test.ts`, `tests/desktop-voice-conversation.test.ts`):
  the registry toggles the running pane off, else starts the focused (else latest) pane, and reports
  no pane; the default binding does not conflict; Main's system-wide registration applies the
  setting, uses the default accelerator, reports "in-use", never registers off macOS, and a press
  brings the window forward and sends the toggle event (fake globalShortcut and window).
- Voice mode shortcuts in the real app (`tests/voice-mode-hotkey-row968.electron.mjs`, exclusive lane
  because it changes the frontmost app): one isolated unpackaged Electron in voice test mode (a `say`
  recording, scripted transcripts, a loopback scripted model whose voice replies are held until voice
  mode is off, so nothing is spoken), and ⌥⌘; posted at the macOS HID event tap
  (`tests/fixtures/voice-hotkey-other-app.swift`; it posts only while the expected app is in front and
  only when the process may already post events, never asking for a permission). Checked: the in-app
  shortcut starts and stops voice mode with Orvlet in front; turned on in Settings → Voice, the
  system-wide shortcut pressed while a disposable AppKit app is in front brings Orvlet forward and
  starts, then stops, voice mode, and the other app never receives the key; with Orvlet in front a
  press toggles once; turned off, the key reaches the app in front and Orvlet stays in the background.
  The live microphone and a real voice are not part of it (owner check).
- Real app (`tests/fixtures/voice-conversation-real-app.row815.mjs`, app lane; one isolated
  Electron, unpackaged, `--mute-audio` and muted media elements, a `say` recording that talks over
  the first reply, scripted transcripts, a loopback scripted OpenAI-compatible model whose first reply
  streams slowly and which asks one Write approval, replies rendered by an Orvlet Engine Apple voice):
  `/voice` → listening → thinking → speaking → barge-in (the sentence being played is cut, no later
  sentence of that reply starts, the running turn's model stream is closed once) → the next
  utterance is sent and spoken → listening; "approve" spoken while the Write approval is pending
  resolves it once (one tool result, "Approval needed. Say approve or deny." and "Approved." each
  spoken once); the microphone pill reads "Voice mode" while capturing and is gone after Stop, when
  Main reports no live microphone; the route line; no renderer request leaves the machine. Live microphone use, the real recognizer
  on live speech, echo on real speakers and the wake word on a real voice need a person and are
  reported as unverified when not done.
- Real app (`tests/fixtures/voice-conversation-real-app.row815.mjs`, app lane): one isolated
  unpackaged Electron (disposable home, `--use-mock-keychain`, `--mute-audio`) in voice test mode: a
  `say` recording whose second utterance talks over the reply, scripted transcripts, and a loopback
  scripted OpenAI-compatible model that streams a long reply and keeps the turn open, then asks for
  one ordinary Write approval. Replies are spoken by the system voice at volume 0 (each utterance is
  observed in the page). Checked: `/voice` → listening → thinking → speaking → barge-in (the
  sentence being spoken is cancelled, the rest of the reply is never spoken, the open turn is stopped
  once and its request is not retried) → the next utterance is sent; the spoken approval prompt and
  the panel's "Say "approve" or "deny"" hint; "Approve." resolves the pending approval exactly once
  (one tool result, the file written once, "approve" never sent to the model); the microphone pill
  while capturing and gone after Stop (Main reports no microphone session); the route line; no
  renderer request and no socket of the app's processes leaves the machine. Live microphone use,
  the real recognizer on live speech, echo on real speakers and the wake word on a real voice need
  a person and are reported as unverified when not done.

## Start attempt cancellation

Each explicit Start owns a renderer attempt generation. Stop, a native ended event, task/platform
replacement and pane disposal retire that generation. Readiness and permission replies are checked
before any further permission request or native Start; a late acknowledgement cannot resume an
abandoned attempt merely because a later Start is also in the `starting` phase. If an abandoned
native Start succeeds, its original platform receives Stop for that returned voice session only.
The new attempt retains its own readiness, events, speech queue and errors.

Delayed approval feedback is spoken only in the same active voice attempt and session that admitted
the answer. This does not retract an already admitted approval decision or grant a new decision.
Disposed event subscriptions discard callbacks even if a native bridge had queued them before
unsubscribe. These are renderer lifecycle fences; microphone permission, real recognition,
shortcut delivery, visual context and full voice quality remain separate acceptance gates.

## Streaming tool-call gating (ledger row 1970)

Product rule: a tool call or voice action that is launched while the transcript is still partial
never acts on speech the user may still change. `packages/ui/src/lib/voiceCallGate.ts` (pure, with an
injected clock and timers) decides when a launch may run.

- Risk classes: `read_only` (for example a task status question), `reversible` (starting or steering
  a task, sending a message) and `irreversible` (answering a permission request by voice, anything
  high risk or unknown). Unknown is irreversible.
- Launch from a final transcript runs at once.
- Launch from a partial transcript: `read_only` runs per the existing policy; `reversible` waits until
  the transcript is quiet (no new partial for `VOICE_GATE_QUIET_MS`, 700 ms) or the final transcript
  arrives; `irreversible` waits for the final transcript only, the quiet window never releases it.
- On stabilization the stabilized text is compared (case, punctuation and spacing ignored) with the
  text the call was launched from. If it differs the pending call is cancelled and never runs. A
  `reversible` call that already ran after a quiet window and is then contradicted by the final
  transcript is reported stale through its optional `onStale`.
- Ending the conversation cancels every pending call.
- Approvals are untouched: the gate only delays or cancels a launch; permission requests, the
  approve/deny rules in "Approval by voice" and the pane's send path still decide everything else.
  The hook feeds it transcript, utterance and end events; complete reversible task commands are a
  production early launch from live partials (below).

State ownership: the renderer's voice hook owns the gate for the conversation; Main is unchanged.

Production early launch: while listening (or thinking) the hook parses each live partial with the task-command parser. A complete `start` or `steer` command is submitted to the gate as `reversible`, keyed by its normalized text so the same partial is offered once. A `read_only` status question stays on the final-utterance path, and nothing early-launches while an approval is pending or while the reply is being spoken. When the quiet window releases it, the command runs through the normal voice task-command runner and its spoken answer. When the final transcript arrives with the same normalized text, the hook does not run the command again; when the gate reports the text changed after it ran, the hook shows and speaks "That changed after I acted on it." and does not repeat the action. Stop and conversation end cancel every pending early call and clear the utterance's offered state.

Acceptance: partial then final with the same text runs once after the final; a correction in the final
cancels the pending call; an irreversible call is not released by the quiet window; a read-only call
runs immediately. Test: `tests/voice-call-gate.row1970.test.ts` (scripted transcript stream, no
microphone) and `packages/ui/test/voiceConversationEarlyLaunch.row1970.test.tsx` (the real hook: a
quiet partial runs one reversible command, the matching final does not repeat it, and a changed final
is reported without a second action).

### Clause-sized fragments and time to first audio (row 2413)

- **Fragments.** The reply chunker is created with `clauses: true` for voice mode: while a sentence is still streaming, text up to a
  comma, semicolon, colon or dash followed by a space is spoken once it holds at least 28 characters, so audio can start before the
  model has finished the sentence. A shorter clause waits for the next boundary; decimals and thousands separators (no space after the
  comma) never cut. The chunker without the option (Read aloud) is unchanged.
- **Measured.** For each reply the hook stores when the utterance was sent, when the first reply words arrived and when the first
  fragment started to play. The panel shows "First audio N s after you spoke (M s after the first words[, while the reply was still being
  written])" (`data-testid="voice-conversation-first-audio"`, `data-while-generating`), and the log line `[voice-mode] first audio` carries the numbers.
- Tests: `packages/ui/test/voiceClauseChunks.row2413.test.ts`; real app: `tests/fixtures/voice-streaming-first-audio-real-app.row2413.mjs`.

## Hardware and global shortcut settings

An explicit Voice Mode session carries the helper’s hardware echo cancellation result. When
the requested hardware processing falls back to standard capture, the active session displays
a neutral notice. Settings read Personal Voice authorization on entry and window focus. Enabling
the preference saves first, then checks authorization and asks macOS only if needed. Failed saves
end the action before an authorization request.

Changing the wake listener’s language, microphone or recognition route reconciles its capture
on the manager’s serialized queue. Only a wake-owned capture can be stopped by this refresh.
Explicit dictation and Voice Mode retain priority. The Voice Mode global shortcut uses the
same binding, reset, conflict and registration-status controls as global dictation.
