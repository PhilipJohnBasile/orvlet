# SpeakerKit voiceprint diarization and identity labels (row 1190)

**Status: implemented in the Orvlet Engine and in Settings → Voice → Speaker identification.** Runtime qualification on labelled recordings is recorded in
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1190/README.md`. The legacy
specification `specs/speakerkit-voiceprint-diarization.md` names renderer files that do not exist; this
document is the authority.

## Behavior

The local Engine identifies distinct speakers in a user-provided recording with on-device acoustic
voiceprints, and no external API. It returns timestamped speaker turns with per-recording IDs
(`speaker_0`, `speaker_1`, …), overlapping turns where two people talk at once, and the total
overlapped time. The user may save a detected speaker as a named **voiceprint**, a biometric profile,
after confirming that the named person consented. Later recordings then show a suggested identity for
a matching speaker, always with its distance. A suggestion is reviewable, never proof of identity.
Unknown or ambiguous speakers stay unnamed.

When transcribing, a client may opt in to speakers. The response then contains the speaker turns
plus transcript segments whose speaker always comes from the diarization, never from the words:

- With the on-device Apple model, each word is assigned to the speaker whose turn overlaps it most.
  Words without timing, or outside every turn, form explicit unassigned segments.
- With a local Whisper checkpoint, which reports no word timings, the recording is diarized with one
  speaker per instant (`exclusive`). Consecutive turns of one speaker separated by at most 1 s are
  joined into runs of at most 30 s (longer runs are split), runs shorter than 0.4 s are dropped,
  and each run's audio is transcribed on its own. The first detected language is kept for later runs,
  and runs with no recognized words are omitted. Overlapped speech is transcribed only within the
  run of the speaker the diarizer kept for that instant.

The response's `speaker_assignment` says which method was used: `word_timings` or `speaker_runs`.

## One owner and request path

```text
authenticated owner POST /v1/audio/diarizations            (multipart audio)
authenticated owner POST /v1/audio/transcriptions diarize=true response_format=verbose_json
  → bounded multipart parsing; one private staged upload, removed on every path
  → EngineSpeechHost: one speech job at a time (diarization, transcription, voiceprint changes);
    with a Whisper checkpoint the diarization is one such job, then the runs are transcribed in one
    EngineWhisperHost model turn (SpeakerTurnTranscription)
  → EngineSpeakerDiarization: installed model, loaded SpeakerKit pipeline, recent results
  → SpeakerKit 1.1.0 pyannote pipeline on Core ML (download disabled, local folder only)
  → SpeakerVoiceprintStore: suggestions from saved voiceprints
```

`EngineSpeechHost` is the only owner of the SpeakerKit instance and the voiceprint store. The
renderer and services do not load SpeakerKit or keep a second voiceprint cache. There is no new
microphone path.

## Engine API

Every route is owner-only. A request forwarded by the API-key or LAN gateway is refused with 403,
because results and voiceprints are biometric data. None of these routes is offered through LAN sharing.

| Route | Behavior |
| --- | --- |
| `GET /v1/audio/speaker-diarization` | Model state (`not_installed`, `downloading`, `installed`, `failed`), pinned repository/revision, size and licence. |
| `POST /v1/audio/speaker-diarization/install` | The user's Download action. Returns 202. |
| `POST /v1/audio/speaker-diarization/cancel` | Cancels a download; staging files are deleted. |
| `DELETE /v1/audio/speaker-diarization` | Unloads and deletes the model. Voiceprints are kept. |
| `POST /v1/audio/diarizations` | Multipart `file`; optional `speakers` (1–20, exact count), `exclusive` (`true` gives one speaker per instant; default `false` keeps overlap), `response_format` (`json` or `rttm`), `stream` (`true` streams each speaker's talk time and turn count, then the report; json only). |
| `GET /v1/audio/voiceprints` | Saved voiceprints: ID, name, dimension, creation time and consent record. Never vectors. |
| `POST /v1/audio/voiceprints` | JSON `diarization_id`, `speaker`, `name`, `consent: true`, `consent_person`. |
| `POST /v1/audio/voiceprints/<id>` | JSON `name`: rename. |
| `DELETE /v1/audio/voiceprints/<id>` | Delete one voiceprint. |
| `DELETE /v1/audio/voiceprints` | Delete all voiceprints, including an unreadable file. |

A diarization JSON response has `id`, `duration`, `overlap_seconds`, `suggestions_available`,
`segments` (`start`, `end`, `speaker`) and `speakers`. Each speaker has `speaking_seconds`, `turn_count`,
`suggestion` (`voiceprint_id`, `name`, `distance`, `maximum_distance`, or null for unknown) and
`candidates`, every saved voiceprint's ID and distance, nearest first, without names.

The transcription opt-in requires `response_format=verbose_json`, `srt` or `vtt` (row 2647) and either the on-device model ID
or an absolute local Whisper checkpoint folder. It adds `diarization` (the same speaker data, with
`turns`), `segments` (`start`, `end`, `speaker` or null, `text`) and `speaker_assignment`.
`speakers` is accepted only with `diarize=true`. Without the opt-in, transcription responses are
unchanged.

## Desktop entry point

Settings → Voice → Speaker identification (`SpeakerIdentificationRows.tsx`) is the user's entry
point. Nothing reaches the engine until the user presses Open; the panel then shows the model's
state with Download, Cancel download and Remove, and nothing downloads until Download.

- **Speakers only…** and **Transcribe with speakers…** ask Main (`speakerIdentification.ts`,
  `speakerIdentificationMain.ts`) to show the open panel for one WAV, MP3, M4A, AIFF, FLAC or CAF
  recording of at most 25 MiB. Main reads it and sends it to the engine with the per-process token.
  Transcription uses the Voice transcription setting: the user's local Whisper folder when the
  transcriber is Local Whisper, otherwise on-device recognition, with the Voice language unless it
  is "system". The recording's path and bytes stay in Main and are never copied, stored or logged.
- One identification runs at a time. **Stop**, or closing the window, aborts the request; the engine
  then cancels the job and removes its staged upload, and the renderer shows no result.
- The result lists each speaker with speaking time and either "Possibly <name>" with the distance
  and the threshold, or "Unknown speaker", plus overlapped time and, when transcribed, the
  timestamped transcript with speaker labels and the assignment method.
- **Copy transcript** (row 1043) puts the on-screen transcript on the clipboard as plain text, one
  line per segment: `[mm:ss-mm:ss] Speaker 1 (possibly Ada): text`. The range uses the segment's
  start and end; a missing end shows `[mm:ss]` and a segment with no timing shows `[--:--]`. A
  segment with no speaker is labelled `Unassigned`. A suggestion is repeated as "possibly <name>"
  only when the panel shows it; unknown speakers stay unnamed. The text is built by
  `formatSpeakerTranscript` in `@orvlet/shared/speaker-identification` from the validated
  transcript, goes through `IPlatformService.writeClipboardText` when present (otherwise the
  browser clipboard) only on the user's click, and is never stored, logged or sent anywhere.
- **Save voiceprint…** asks for the person's name and a confirmation that this person agreed,
  explaining that it saves a voiceprint of their voice. Save stays disabled until both are given.
  Main and the services client refuse a request whose consent person differs from the name.
- Saved voiceprints are listed with their consent record, and can be renamed, deleted one by one or
  all at once. An unreadable voiceprint file disables saving and offers Delete all.
- Renderer ↔ Main types and validation live in `@orvlet/shared/speaker-identification`; the engine
  client is `orvletEngineSpeakers.ts`, part of `OrvletEngineMediaService`. Every engine answer is
  validated. Responses to the renderer never carry vectors, paths or audio.

## Model and failure boundary

The model is Argmax's Core ML conversion of the pyannote segmenter, WeSpeaker embedder and PLDA
projector: `argmaxinc/speakerkit-coreml`, pinned to commit
`556fc52a13327837688f02289457cded017802e9`, licence CC BY 4.0. Orvlet downloads only the variants
SpeakerKit 1.1.0 uses on macOS 15 and later: segmenter `pyannote-v3/W8A16`, embedder
`pyannote-v3/W8A16` and clusterer `pyannote-v4/W32A32`, about 12 MB. Each file is verified against the
listing's checksum. The install lives in `<state>/speaker-diarization/speakerkit-pyannote/installed`.

Only the user's Download action contacts Hugging Face, through the engine's own client and network
settings. A diarization request never downloads. SpeakerKit is given the local folder with downloading
disabled. A missing or incomplete model returns HTTP 503 with code `diarization_model_unavailable`;
nothing falls back to invented labels or a silent flat transcript. A failed download is reported
in one plain sentence (for example that the connection to Hugging Face was blocked), never as a
raw system error dump. Unsupported audio, the 10-minute and
25 MiB upload bounds, a full speech queue and cancellation keep their existing errors. A client
disconnect cancels the job, and the staged recording is removed on every path.

## Voiceprints and privacy

- Audio, transcripts and voiceprints stay on this Mac. There is no remote matching, telemetry or sync.
- Results use transient IDs. The engine keeps a recording's centroid voiceprints in memory for 30
  minutes (at most 8 recordings) so the user can save one. Responses never contain vectors.
- Saving needs `consent: true` and `consent_person` naming the same person as `name`
  (case-insensitive). The UI must say plainly that this saves a voiceprint of that person's voice.
- The store `<state>/speaker-diarization/voiceprints.json` is a `LocalVoiceprintRegistry`
  (`SpeakerKitVoiceprint-v153-row-1190.swift`): format version, then for each voiceprint a UUID,
  name, unit-length centroid, sample count and the consent record (person and confirmation time).
  The consent record is optional only so that older files stay readable; the engine API always
  writes it. The file never holds audio, transcripts, inferred attributes or unconfirmed suggestions.
  `LocalVoiceprintProfileFileStore` writes it as mode 0600 in a 0700 folder, through a private
  temporary file that is synced and then swapped in. It is not included in exports, diagnostics,
  logs or sync. `SpeakerVoiceprintStore` is its only owner.
- An unreadable, wrong-version, non-finite or mixed-dimension file disables suggestions and saving
  without being rewritten. The user can then delete all voiceprints.
- Deleting a voiceprint rewrites the file without it and clears every in-memory recording voiceprint.
  Nothing derived from that voice stays in the engine. Existing transcripts are not rewritten.

## Identity matching

Distances are cosine distances between unit-length centroids (`LocalVoiceprintRegistry.suggestion`).
A voiceprint is suggested only if it is the nearest, its distance is at most `0.5`, and the runner-up is at least `0.1` farther away.
Otherwise the speaker is unknown. These values were calibrated on AMI meetings (see the receipt).
Other microphones, rooms or languages may need recalibration. The UI must show the distance with
every suggestion.

## Compatibility

Default transcription requests and `text` / `json` responses are unchanged. Existing settings,
transcripts, audio and user files are not migrated or rewritten. SpeakerKit comes from the existing
`argmax-oss-swift` 1.1.0 package pin, which already supplied TTSKit; WhisperKit is linked only because
SpeakerKit depends on it.

## Not covered

- `diarize=true` with real Apple on-device recognition was not run unattended: doing so from an
  unbundled process can raise a Speech Recognition privacy prompt. It is unit-tested; the local
  Whisper path was run for real.
- With the diarization alone (about 1 s per 10-minute clip in a release build), a client disconnect
  withholds the result and removes the staged upload, but SpeakerKit's pass is not interrupted midway.
  The Whisper speaker-run transcription checks for cancellation between runs and stops early.
- The engine logs a cancelled transcription with status 502 and outcome `cancelled` (the existing
  transcription error mapping); diarizations log 499.

## Verification

2026-10-10 (engine API): 19 Swift tests; a real debug engine installed the pinned model and diarized
five AMI clips (DER 0.111–0.234 with overlap, 0.059–0.172 without), matched four consented
voiceprints across meetings (15 of 16 named correctly, 0 wrong), deleted one, cancelled by client
disconnect and ran offline under a network-denying sandbox.

2026-10-11 (Whisper speakers and desktop entry point), executed: 22 Swift tests
(`SpeakerDiarizationTests`, `SpeakerKitVoiceprintRow1190Tests`); `tests/speaker-identification.test.ts`
(6) and `packages/ui/test/speakerIdentificationSettings.test.tsx` (2); `pnpm typecheck`, `pnpm lint`
(0 errors), `pnpm architecture:check`. A release engine transcribed five AMI clips with
`diarize=true` and the faster-whisper-base checkpoint (3.3–9.6 s per clip, segment-time attribution to
the reference speaker 0.957–0.968, 14 suggestions correct, 0 wrong), and the Electron fixture
`tests/fixtures/speaker-identification-real-app.row1190.mjs` passed in the real app: Download,
Transcribe with speakers, consented save, suggestion in a second meeting, Stop and Delete. Details:
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1190/README.md`.

2026-10-13 (row 1043, Copy transcript), executed: `tests/speaker-identification.test.ts` (7),
`speakerIdentificationSettings.test.tsx` (2), `pnpm typecheck`, `pnpm lint` (0 errors),
`pnpm architecture:check`, and `tests/fixtures/speaker-identification-real-app.row1043.mjs` in the real
app (synthetic two-voice 40 s recording, local Whisper base, 10 timestamped lines, clipboard checked).
Receipt: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1043/README.md`.

Not run: real Apple recognition with `diarize=true`, a packaged or notarized app.

## Streamed diarized transcription (row 2633)

`POST /v1/audio/transcriptions` with `diarize=true`, `response_format=verbose_json` and `stream=true` answers with Server-Sent Events instead of
one body. `stream=true` without `diarize` is refused (400), and `stream` accepts only `true` or `false`. Events: `transcript.diarization`
(`speakers`, `turns`) once the recording is diarized; `transcript.segment` (`segment`: start, end, speaker, text) for each speaker run as soon as
its text is ready (Whisper checkpoints transcribe run by run, so segments arrive while later runs are still being decoded; the on-device model
returns all its segments together, so they arrive after it finishes); then `transcript.text.done` with `response`, the same object the blocking
reply returns. A failure after the stream began is an `error` event and the stream ends with no `transcript.text.done`. Same owner-only rule as
the blocking reply.

The separate speaker-analysis route has the same streamed form: `POST /v1/audio/diarizations` with
`stream=true` and `response_format=json` answers with `diarization.speaker` events (one per speaker:
`index`, `speakers`, and the same `speaker` object with `speaking_seconds` and `turn_count`) and ends
with `diarization.done` whose `response` is the blocking report. `stream=true` with `rttm` is refused
(400). Settings → Voice → Speaker identification subscribes to both streams: speakers appear with
their talk time and turn counts as they are known, and transcript segments appear with their speaker
label while a Whisper run is still being decoded. The result is replaced by the blocking report at the
end; nothing from the stream is stored.
