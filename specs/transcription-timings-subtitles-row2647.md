# Transcription with word timings, subtitles and speaker labels (row 2647)

Extends the loopback `POST /v1/audio/transcriptions` of the Orvlet Engine
(`specs/orvlet-engine.md`, `specs/speakerkit-voiceprint-diarization-v153-row-1190.md`,
`specs/local-transcript-alignment.md`). Any client of the OpenAI transcription API on the engine's
port (with the engine token) gets the same answer as Orvlet itself.

## Request

Multipart fields as before, plus:

- `response_format`: `json`, `text`, `verbose_json`, and now `srt` and `vtt`.
- `timestamp_granularities[]`: `word` and/or `segment`, repeatable, only with `verbose_json`.
  Any other value, or use with another format, is refused (400).
- `diarize=true` (owner only) is now accepted with `verbose_json`, `srt` or `vtt`;
  `speakers` stays 1–20 in the engine (the app offers 1–8).
- Qwen3-ASR checkpoints cannot time words: a timing request names the reason and is refused (400).

Without these options the answer is unchanged.

## Timing method (nothing is estimated)

- Apple on-device recognition: the recognizer's own words are matched back to the recognizer's
  time-indexed output (the alignment path of `specs/local-transcript-alignment.md`).
- Local Whisper checkpoint: the recording is transcribed in 30 s windows as before; each window's
  text is then force-aligned to that window's audio (`WhisperForcedAlignment`) and offset by the
  window start. A window whose alignment is refused keeps its words with `start`/`end` null.
- Speakers: after the existing diarization, each timed word takes the speaker whose turn overlaps
  it most (`speaker_<n>`); untimed or unplaceable words have none. This is a second transcription
  pass on top of the diarized one.

## Response

- `verbose_json` + `word`: `words: [{word, start, end[, speaker]}]` (null times when unmeasured).
- `verbose_json` + `segment` (without diarize): `segments: [{id, start, end, text}]`, built with the
  same cue rules as subtitles; refused (400) if any word is untimed. With `diarize` the existing
  speaker segments (`start`, `end`, `speaker`, `text`, `speaker_assignment`) stay.
- `srt` / `vtt`: the subtitle file (`application/x-subrip` / `text/vtt`, UTF-8, millisecond
  timecodes). Cue rules: a cue ends at a speaker change, at a pause over 1 s, past 6 s or 84
  characters, or at a sentence end once it is at least 1 s long; a cue is never shorter than 1 ms.
  With speakers, SRT prefixes `speaker_<n>: `; WebVTT uses a `<v speaker_<n>>` voice span. If any
  word is untimed the request is refused (400) with that reason — no cue time is invented.
- `GET /v1/models` lists `srt` and `vtt` in the transcription model's `response_formats`.

## Client

`OrvletEngineMediaService.transcribeTimed` (`orvletEngineTimedTranscription.ts`) sends these fields,
validates the answer (finite non-negative times, start ≤ end, well-formed ordered subtitle cues) and
limits speakers to 1–8. No UI surface is added by this row.

## Verification

- `tests/transcription-timings.row2647.test.ts`, 5/5: client request/response shapes and fail-closed
  validation, hand-written fixtures and a mocked engine (no live audio or model in the unit suite).
- Real-engine receipt: `docs/parity-workstreams/receipts/w65-20261030/2647/README.md` (Apple
  recognition timings, SRT/WebVTT export; verdict PARTIAL there: `speakers=8` returned 502 and the
  diarization model was not installed).
- A live local-Whisper timed run through `transcribeTimed` has not been run yet; that is the
  remaining acceptance leg for this row.
