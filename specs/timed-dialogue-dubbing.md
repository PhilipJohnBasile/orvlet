# Timed multi-speaker dialogue, voiceover and dubbing (row 1569)

**Status: implemented as a local dubbing project service and CLI.** Qualification evidence and the open gates are in
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1569/README.md`. This document refines the
"timed multi-speaker voiceover/dubbing" paragraph of `specs/training-and-creation-capabilities.md`.

## Behavior

A **dubbing project** turns a source clip's timed speaker turns plus the user's target-language text into a
generated, timed multi-speaker voiceover mixed over the clip's background, and exports the project and media.

- Source media: a PCM WAV recording. An optional **background stem** (music-and-effects track) of the same length
  may be supplied. Without a stem the original mix is the background and its speech is attenuated, never removed.
- Speakers map to voices: `system` (Apple voice id), `neural` (the installed neural speech model's voice id) or
  `cloned`. Every speaker records the user's consent statement for the voiceover. A `cloned` speaker additionally
  needs a named subject, a statement that the subject agreed, and its confirmation time. Without them validation
  refuses the project with code `consent_required`. This release ships no cloning synthesis route, so a `cloned`
  speaker is validated and then refused at render time with `control_unavailable`; nothing falls back to another
  voice silently.
- Segments carry speaker, start/end in milliseconds on the source timeline, optional source text and target text.
  Validation refuses unknown speakers, segments outside the clip, inverted spans and overlapping segments of the
  same speaker. Overlap between different speakers is allowed (cross-talk).
- Controls are exposed only when the selected route supports them: `emotion` only for `neural` voices; pitch and
  speed for both. Anything else is `control_unavailable`. There is no lip-synchronization control and the project
  never claims lip synchronization; diarization or translation alone does not produce a dub.
- Timing fit: each segment is synthesized at its requested speed, measured, and, when longer than its slot,
  re-synthesized (at most twice more) at the speed that fits, capped at 1.6x of the requested speed and 2.0. A segment that still overflows is placed at its
  start and reported `overflow` with the excess milliseconds; it is never truncated and never moved silently.
  Each render records `natural`, `sped_up` or `overflow`, the slot, the actual duration and the actual start/end.
- Background: `stem` (dub over the stem, exact), `duck` (attenuate the original by `duckDb` with `fadeMs` ramps only
  inside segments, leave it untouched elsewhere), `mute`. The render report states the measured background
  difference outside speech (0 for `stem` and `duck`) and the measured attenuation inside speech.
- Editing is non-destructive: a project is data. Changing a segment's text, voice or speed re-renders only the
  segments whose render key (voice, text, speed, pitch, emotion, route) changed; others reuse their stored audio.
- Export writes `project.json`, `dub.wav`, `segments/<id>.wav`, `transcript.json` (aligned, with actual start/end),
  `transcript.srt` and `report.json`. Reloading `project.json` and re-rendering with the same cache is idempotent.
- Aligned transcript: segment spans come from the measured rendered audio, speakers from the project mapping.

## Ownership and boundaries

- Pure model, validation, WAV codec, fit planning and mixing: `packages/shared/src/dubbing-project.ts`
  (export `@orvlet/shared/dubbing-project`). No I/O.
- Orchestration and export: `packages/services/src/dubbing/dubbingService.ts`. Speech synthesis is an injected port
  (`OrvletEngineSpeechCalls.synthesize` in production); the service never imports the engine runtime. It keeps no
  global state; the caller owns the project and the render cache.
- Local only: the clip and generated audio stay on the Mac. Nothing is uploaded, downloaded or retried.
  External routes are out of this release and are never selected implicitly.
- Command line: `scripts/dub-project.mjs <project.json> --source <wav> [--stem <wav>] --out <dir>` renders with the
  bundled Orvlet Engine in an isolated home and prints the report.

## Failure semantics

Invalid project → `ProjectIssue[]` with stable codes (`unknown_speaker`, `bad_span`, `outside_clip`,
`same_speaker_overlap`, `consent_required`, `control_unavailable`, `sample_rate`, `stem_mismatch`); nothing renders.
A synthesis failure for one segment fails the render with that segment's id; partial audio is not exported.
Cancellation (AbortSignal) stops before the next segment.

## Audio studio

Diarization, a separated background stem, the Whisper intelligibility check and the editing
interface are specified in `specs/audio-studio.md` ("Dubbing").

## Verification

Executed and not-run lists live in the row 1569 receipt. Not claimed: speaker separation of a mixed source,
translation quality, intelligibility measured by an independent recognizer, lip synchronization, external routes.
