# Timed source and translated captions (row 1492)

## Goal

From incoming speech or a selected media file, produce time-aligned source captions and
translated captions in a user-chosen language, with latency and unsupported-language states
shown; the interface language stays English. Translated speech audio (dubbing) is not claimed
here; `specs/timed-dialogue-dubbing.md` owns that.

## What exists, and what this spec adds

- Timed **source** captions for voice conversation are implemented
  (`specs/voice-conversation.md`, "Timed source captions"): finalized utterances carry the
  start/end Main reported, and the panel shows them with offsets.
- This spec adds the **translated-track domain contract** in
  `packages/shared/src/timed-captions.ts` (pure; no model, no I/O): given timed source segments
  and per-segment translations produced by whichever local/provider model route the caller
  chose, it builds the pair of tracks, or says exactly why a segment or the whole track cannot
  be shown as translated. Callers own transcription, translation and timing measurement; this
  module invents none of them.
- Media-file intake, the translation step and export live in
  `packages/services/src/captions/` (see "Production pipeline" below): a PCM WAV media file is
  transcribed and translated through injected ports (the caller's selected local/provider routes
  in production; deterministic fakes in tests), and the resulting track pair is exported as
  SRT + WebVTT per track plus a JSON manifest. No model is downloaded or invoked by this
  module itself; a route that needs an absent model fails at its port, visibly.
- Real routes for both ports live in `packages/services/src/captions/timedCaptionRoutes.ts`
  (see "Real routes").
- In the app (second slice, 2026-10-20): the audio studio's **Captions** tab (see "In the app")
  produces and shows both tracks with latency and the unsupported-language state, and video
  containers are admitted by extracting their audio first (see "Media intake").

## Contract

Input (`buildTranslatedCaptionTrack`):

- `sourceSegments`: `{ id, startMs, endMs, text }` in source-timeline milliseconds. A segment
  whose end is not after its start is an issue (`bad_span`), never silently repaired.
- `translations`: `{ segmentId, text, latencyMs? }`, at most one per segment; a second one for
  the same segment is an issue (`duplicate_translation`) and the first stands.
- `sourceLanguage`, `targetLanguage`: BCP-47-ish tags as chosen by the user.
- `supportedTargetLanguages`: the tags the caller's chosen route can actually translate into.
  Matching is by primary language subtag, case-insensitive (`fr-CA` is supported when `fr` is).
- `targetLanguageChanges` (optional): `{ atSegmentId, targetLanguage }` — the user changed the
  target language mid-stream. Segments before the change keep the earlier target.
- `glossary` (optional): names and terms that must survive translation verbatim. In addition,
  every run of digits in a source segment must appear in its translation unchanged.

Output:

- `state`: `ready` (every segment translated for a supported target), `partial` (some segments
  translated; the rest carry issues or an unsupported target), or `unsupported-language` (no
  segment could be translated because every applicable target is unsupported). An unsupported
  target never yields translated text in the wrong language: the affected segments are reported
  with the `unsupported_language` issue and are absent from the translated track.
- `sourceTrack`: every well-formed source segment, in order, with its span unchanged.
- `translatedTrack`: one segment per translated source segment, with the **source span copied
  unchanged**, its target language, and the caller-measured `latencyMs` when supplied.
- `issues`: `{ segmentId, code, message }` with codes `bad_span`, `missing_translation`,
  `duplicate_translation`, `unsupported_language`, `glossary_term_missing`, `number_changed`.
  A segment with a glossary/number issue is excluded from the translated track: a translation
  that dropped a name or changed a number is shown as failed, never displayed as correct.
- `languageRanges`: the resolved `{ targetLanguage, fromSegmentId }` ranges, so a mid-stream
  change is a visible state, not a silent switch.

`captionTimingReport(reference, actual, toleranceMs)` compares two tracks segment by segment
(matched by id) and reports per segment whether both bounds are within `toleranceMs`, plus the
worst absolute offset. Acceptance over a licensed two-language fixture uses this report; the
tolerance is the caller's stated value, never widened here.

## Export format (SRT and WebVTT)

`formatCaptionSrt` / `formatCaptionVtt` serialize one track; `parseCaptionSrt` /
`parseCaptionVtt` read it back. Both formats carry millisecond timings, so a track whose
segment bounds are integer milliseconds round-trips exactly: parsing the export and running
`captionTimingReport(track, parsed, 0)` reports every segment within tolerance with worst
offset 0. Non-integer bounds are rounded to the nearest millisecond on export. WebVTT cue
identifiers carry the segment id, so ids survive the round trip; SRT has no ids, and its
parser assigns `cue-1`, `cue-2`, … in cue order (timings and text survive; match by order).
Caption text is single-line on export (line breaks collapse to spaces; `&`, `<`, `>` are
escaped in WebVTT). Parsers are total: malformed blocks are returned as `errors`, never thrown
and never silently dropped cues.

## Production pipeline (`packages/services/src/captions/`)

`produceTimedCaptions` runs one media file end to end through injected ports:

- Media intake: PCM WAV bytes only, parsed with the shared WAV codec. Anything else is
  refused (`invalid_media`); video containers are not admitted and not claimed. The measured
  media duration bounds the timeline.
- Transcription port: returns timed source segments for the media. Segment bounds are rounded
  to integer milliseconds at intake. A segment ending after the media duration refuses the
  whole production (`outside_clip`) before any translation call.
- Translation port: called per segment, in order, only when the segment's resolved target
  language (honouring mid-stream changes) is in `supportedTargetLanguages` — an unsupported
  target spends no model call. The service measures each call's latency and supplies it as
  `latencyMs`. A failed translation call leaves that segment untranslated
  (`missing_translation`, state `partial`); nothing is fabricated or retried silently.
  Cancellation stops before the next segment.
- The track pair is built by `buildTranslatedCaptionTrack` — the single owner of span copying,
  glossary/number survival and language-range state.
- The result carries the SRT/WebVTT export strings for both tracks and an in-memory round-trip
  check: each WebVTT export parsed back and compared at 0 ms tolerance. `exportTimedCaptions`
  writes `captions.source.{srt,vtt}`, `captions.translated.{srt,vtt}` and `captions.json`
  (manifest: languages, state, issues, language ranges, both tracks, measured media facts,
  stated limits) atomically, manifest last. `loadTimedCaptions` reads a folder back and
  reports both timing reports against the manifest, so "timings survive export/reload" is a
  measured value, not an assumption.

## Real routes (`timedCaptionRoutes.ts`)

- Transcription (`createEngineCaptionTranscriber`): the Orvlet Engine transcribes the WAV with
  the user's Whisper checkpoint folder (`POST /v1/audio/transcriptions`), then force-aligns that
  exact transcript to the same audio with the same folder (`POST /v1/audio/alignments`, Whisper
  forced alignment, `specs/local-transcript-alignment.md`). Words are grouped into captions at
  sentence-ending punctuation or before a pause of 700 ms (`segmentAlignedWords`); a caption's
  bounds are its first and last timed word. A caption with no timed word is refused
  (`untimed_segment`), never given invented times.
- Translation (`createModelCaptionTranslator`): one caption line per call through the user's
  selected chat model over any OpenAI-compatible route (`createOpenAiCompatibleCompletion`: the
  engine's loopback `/v1` or a configured provider), temperature 0. The instruction names the
  source and target languages and requires numbers and the glossary names to be copied exactly;
  reasoning blocks and wrapping quotes are removed. An empty answer is a failed call
  (`missing_translation`), never shown as translated. Whether the model kept the names and
  numbers is still decided only by `buildTranslatedCaptionTrack`.

### Real run (2026-10-20)

`packages/services/test/timedCaptions-real.row1492.test.ts` (opt-in) speaks a four-line English
fixture with macOS text-to-speech (no microphone; generated at test time, reference spans measured
from the generated audio by an energy threshold), runs Systran/faster-whisper-base in the Orvlet
Engine for transcription and alignment, and `mlx-community/Qwen3-4B-Instruct-2507-4bit` served by
the same engine for translation (es, changing to fr at the third line). Measured
(`docs/parity-workstreams/receipts/1492-real-captions-20261020/real-run.json`): four captions,
every bound within 12 ms of the reference (stated tolerance 400 ms); the translated track copies
the source spans with per-line latency of about 110-125 ms; language ranges show the es -> fr
change; one line was refused because the model wrote "París" for the glossary name "Paris" (state
`partial`, issue `glossary_term_missing`), so the checked name assertion is exercised on real
output; an unsupported target (`tlh`) gives `unsupported-language` with zero model calls; export
and reload drift 0 ms. Whisper wrote small numbers as words ("two", "four"), so the digit check
applied only to "1891".

Listening review of translated speech (dubbing quality) is out of scope for this row and is
not performed or implied; only caption text and timings are produced.

## Media intake (video containers)

`prepareCaptionMedia` (`packages/services/src/captions/captionMediaIntake.ts`) turns the chosen
file into the PCM WAV the pipeline reads. A file that starts with a RIFF/WAVE header is read as
is. Anything else is converted to 16 kHz mono 16-bit PCM WAV in a private temporary folder
(removed afterwards) by, in this order: the user's own `ffmpeg` (found like movie projects find
it: `ORVLET_FFMPEG`, `PATH`, `/opt/homebrew/bin`, `/usr/local/bin`; `-vn` keeps only the first
audio stream), else macOS `afconvert` (`/usr/bin/afconvert`, Core Audio; reads MPEG-4 and
QuickTime movies with AAC audio). Orvlet bundles neither and downloads nothing. A file with no
audio stream, or one neither tool can read, is refused (`invalid_media`) with the tool's last
error line; a conversion is bounded at 10 minutes and cancellation kills it. The result records
which path was used (`wav`, `ffmpeg` or `afconvert`) and the original file name, size and
sha256, so a caption folder says what it was made from.

## In the app (audio studio, "Captions")

The audio studio (`specs/audio-studio.md`) gains a Captions tab next to Dubbing. Requests
(`@orvlet/shared/audio-studio`): `listCaptions`, `produceCaptions` (title, source file, source
language, target language, an optional mid-stream change `{ fromCaption, targetLanguage }`,
glossary names, the translation model `selection`, job id) and `readCaptions`.

- Transcription uses the real route (`createEngineCaptionTranscriber`): this Mac's Orvlet Engine
  with the Whisper folder from the audio routes (`models.whisper`). No Whisper folder, or no
  engine (a remote Host), refuses the request before any work, naming what is missing.
- Translation uses the model the user picks in the tab from the workspace's configured models,
  through the workspace text generation the meeting summaries use
  (`generateWorkspaceText`, `querySource: "timed-captions"`), one line per call, with the same
  prompt and cleaning as `createModelCaptionTranslator`. The route's declared target languages
  are `CAPTION_CHAT_MODEL_TARGET_LANGUAGES` (en, es, fr, de, it, pt, nl, ja, zh, ko, ru, ar, hi);
  any other target shows the unsupported-language state with no model call.
- The result is written with `exportTimedCaptions` to
  `<workspace>/audio-studio/captions/<id>/` plus `captions-source.json` (title, original file
  name, size, sha256, intake path, languages, glossary, model, created time), and read back with
  `loadTimedCaptions`, so the tab always shows what is on disk.
- The display shows the two tracks side by side, one row per source caption: start and end,
  source text, and either the translated text with its target language and measured latency, or
  the issue that kept it out (`unsupported_language`, `glossary_term_missing`, `number_changed`,
  `missing_translation`). A banner states the track state (`ready`, `partial`,
  `unsupported-language`), the language ranges (a mid-stream change is shown where it starts),
  the median and worst translation latency, and the export/reload drift (0 ms expected). The
  paths of the SRT and WebVTT files are listed. Nothing in the tab claims dubbing or listening
  review.
- Production is a cancellable job (`cancel` with the job id stops the conversion or the next
  translation call; nothing partial is written).

## Ownership and failure semantics

- One owner of timing: the source transcription. Translation never re-times a segment.
- One owner of language support: the caller's route. This module only checks membership; it
  never guesses that a route supports a language it did not declare.
- Fail visible, fail closed: unknown or untranslatable input produces issues and missing
  translated segments, never fabricated translations, timings or latency values.
- The module is pure and total: malformed shapes are reported as issues where a segment is
  identifiable; it does not throw on user data.

## Verification

- Unit: `packages/shared/test/timed-captions.row1492.test.ts` — track building with copied
  spans, unsupported and mid-stream-changed targets, glossary and digit survival, duplicate and
  missing translations, bad spans, the timing report against a two-language fixture within
  a stated tolerance, and SRT/WebVTT export/reload preserving timings (and, for WebVTT, ids).
- Pipeline: `packages/services/test/timedCaptions.row1492.test.ts` — a synthetic WAV fixture
  generated in-test through fake transcription/translation ports: aligned source + translated
  tracks, export to a folder, reload, and 0 ms timing reports; unsupported targets spend no
  translation call; out-of-clip segments and non-WAV media are refused; a failed translation
  yields `partial`, never invented text.
- Real routes: `packages/services/test/timedCaptionRoutes.row1492.test.ts` (word grouping, the
  transcriber's two engine calls, the translator's prompt and cleaning, the completion request)
  and the opt-in real run above.
- Intake: `packages/services/test/captionMediaIntake.row1492.test.ts` — WAV passes through, an
  MP4 and a MOV with AAC audio (generated in the test with the local ffmpeg when present) convert
  through ffmpeg and through `afconvert`, a file with no audio stream and a text file are refused.
- Studio: `packages/services/test/audioStudioCaptions.row1492.test.ts` — produce/list/read through
  the audio studio with a fake engine and fake workspace text generation: both tracks on disk,
  latency, unsupported target, a glossary failure, a mid-stream change, missing Whisper folder
  refused, cancellation; `packages/ui/test/audioStudioCaptions.row1492.test.ts` — the display
  rows and banner.
- App: `tests/fixtures/timed-captions-real-app.row1492.mjs` — the real Electron app (isolated home,
  `--use-mock-keychain`) with this Mac's Orvlet Engine and a local Whisper folder transcribing a
  generated MP4, and the isolated profile's scripted model translating; it checks the rendered
  tracks, latency, the unsupported-language state and the files on disk.
- Still open for row 1492: live (incoming) speech rather than a file, and listening review (a
  human gate, not run here).
