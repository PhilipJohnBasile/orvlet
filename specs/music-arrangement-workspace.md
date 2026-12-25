# Editable music arrangement, lyrics and notation workspace

Parity ledger row 1566. A song is an editable, validated arrangement document (sections, timed lyrics,
tempo, key, time signature, per-track notes that act as stems) that is exported together with the audio
a route produced from it. Source, audio and provenance stay separate files that are hash-linked, so a
reopened project always shows which route produced which audio.

## Document (`@orvlet/shared/music-arrangement`)

- `schemaVersion: 1`, `title`, `bpm` (20-300), `key {tonic, mode}`, `timeSignature {beats, unit}`
  (unit 2, 4, 8, 16), ordered `sections` (`id`, `name`, `bars` 1-256), `tracks`
  (`id`, `name`, `kind` melody|bass|chords|drums|vocal-notation, `program` 0-127, `notes`), timed
  `lyrics` (`sectionId`, `startBeat` relative to the section, `text`) and `references`
  (title, kind, license, source). References are recorded, never fetched. A reference without a
  license string is rejected, so unlicensed material cannot be filed as licensed.
- Note times are in beats from the song start. Validation is runtime (`validateArrangement`): it
  returns every problem, never throws on bad input, and rejects notes past the song end, overlapping
  lyric ids, unknown sections and unsafe sizes.
- Edits (`setTempo`, `addSection`, `moveSection`, `removeSection`, `setLyric`, `addNote`) are pure and
  return a new validated document; moving or removing a section shifts or drops the notes and lyrics
  that belong to it.

## Routes and honesty rules

A route is `{kind, modelId, revision?}` with a capability record and limits.

- `notation-synth` (built in, local, deterministic): renders the notes as an instrumental WAV with an
  additive synthesiser and noise drums. **It is not a vocal performance.** Lyrics and
  `vocal-notation` tracks are rendered, if at all, as an instrument melody; the result is labelled
  `performedVocals: false`, `source: "notation-render"`. Limit: 600 s, 16 tracks, 20 000 notes.
- `local-model` and `external-provider` routes are admitted only through a qualification record naming
  model id, revision, maximum duration, whether it needs lyrics or instrumental input and whether it
  returns stems. Without one, `requestRender` returns `route-not-qualified` and never falls back to
  another route, never retries and never makes a network call. Per-model duration limits are enforced
  before dispatch (`duration-exceeds-route-limit`).
- Asking a route for something it cannot return (stems from a model without stems, MusicXML, sung
  vocals from the notation synthesiser) yields an `unsupported-output` entry in the export report.

## Export bundle

`exportBundle` produces: `song.orvlet-song.json` (document), `song.mid` (Standard MIDI File type 1:
tempo and time-signature meta, one track per arrangement track, lyric meta events, drums on channel
10), `song.wav` (16-bit PCM, 44.1 kHz mono), `stems/<track>.wav`, and `provenance.json` (route, model
identity, SHA-256 of every file, document hash, duration, limits, unsupported outputs, `performedVocals`).
`openBundle` re-validates the document, recomputes every hash and refuses a bundle whose audio or MIDI
no longer matches, so edited audio is never presented as the recorded generation.

## MusicXML, model route and interface

`song.musicxml` (MusicXML 4.0) is part of every bundle and summarized in `provenance.notation`;
the local MusicGen route and the in-app editing surface are specified in `specs/audio-studio.md`.

## Not covered by this spec

Sung vocals (no qualified singing route) and external providers.
