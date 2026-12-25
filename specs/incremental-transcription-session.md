# Native incremental transcription sessions (row 1065)

## Status

Implemented as deterministic session aggregation over the existing streaming recognizers. The
standalone dialog and service named by an earlier draft of this document were removed on
2026-09-29 because they returned invented results; they are not part of this design and must not
be restored. Recognition itself is unchanged: the voice helper's on-device recognizer
(`specs/voice-input.md`) and the Orvlet Engine realtime Whisper route
(`specs/voice-silero-whisper-v153-row1124.md`) produce the text. This module only orders,
bounds and finalizes what they emit. It never transcribes, estimates a time, or invents a word.

## Owner

- Pure session state: `packages/shared/src/incrementalTranscription.ts` (exported from
  `@orvlet/shared`). No I/O, no timers, no second queue: callers feed chunks in the order their
  existing owner already received them (Main's one-at-a-time commits, the renderer's IPC event
  order) and read the aggregated result back.
- Renderer consumer: voice conversation mode keeps one session per voice-mode attempt in
  `voiceConversationState.ts` (see "Timed source captions" in `specs/voice-conversation.md`).
  The live partial caption and the finalized timed captions both come from this one session, so
  partial and finalized text can never disagree about ordering.
- Main and the engine keep their existing bounds (one commit at a time in order; at most four
  utterances waiting for a final decode; at most 32 s of unprocessed realtime audio). This
  module adds no admission path around them.

## Session contract

A chunk is `{ seq, text, final?, startedAtMs?, endedAtMs?, words? }`:

- `seq` is the caller's per-session chunk sequence, starting at 0 and increasing by 1. The text
  of a chunk is the whole text of the current segment so far (the helper's transcript-event
  semantics), so a later chunk replaces the segment's earlier partial text; a `final` chunk
  closes the segment with its text.
- `startedAtMs`/`endedAtMs` are the segment's speech times on the caller's timeline (voice mode:
  the utterance event's epoch times from Main). `words` optionally carries recognizer word
  ranges in seconds (`{ text, startSec, endSec }`, either bound `null` when the recognizer gave
  none). Times are carried through exactly as supplied; a missing time stays missing.
- Admission (`admitTranscriptionChunk`) is ordered with bounded buffering: the next expected
  `seq` applies at once and drains any buffered successors; a future `seq` is buffered while
  fewer than `maxBufferedChunks` (default 8) are held, and rejected with reason `backpressure`
  beyond that; an already-applied or already-buffered `seq` is rejected as `duplicate`; a chunk
  over `VOICE_TRANSCRIPT_MAX_CHARS`, with a negative or non-integer `seq`, an inverted or
  non-finite time range, or a malformed word range is rejected as `invalid`. A rejection never
  changes the session.
- Finalized segments are retained up to `maxSegments` (default 200), oldest dropped first, and
  `droppedSegments` counts the drops so retention is never silent.
- `finalizeTranscriptionSession` is deterministic: the final text is the finalized segment
  texts joined with one space, plus the still-open partial segment when `includePartial` is set.
  Each segment reports `startMs`/`endMs` only from its own supplied times (segment times first,
  else its first and last timed words), never from a neighbour or a clock. `durationMs` is the
  last timed segment end minus the first timed segment start, or `null` when no segment is
  timed.
- Exports: `formatTranscriptionSrt` and `formatTranscriptionVtt` render only segments that
  carry both times, offset so the first timed segment starts at zero; untimed segments are
  omitted rather than given invented cue times. The finalized result itself is the JSON form.

## Privacy and failure semantics

Audio never enters this module. Session state is caller-owned memory (voice mode: renderer
memory for the attempt, cleared when the mode ends); nothing is written to disk, sent anywhere
or logged. There is no fallback recognizer and no retry: a rejected chunk is reported to the
caller by its return value and the session keeps the last accepted state.

## Verification

- `tests/incremental-transcription-session.test.ts`: ordered admission, buffered drain,
  duplicate and backpressure rejection without state change, invalid chunk rejection, partial
  replacement, deterministic final text and segment times (including word-derived times and
  untimed segments staying untimed), segment retention cap, and SRT/WebVTT rendering that omits
  untimed segments.
- `packages/ui/test/voiceConversation.test.ts`: voice mode's timed captions are built through
  this session (partial caption replaced live, one timed caption per acted-on utterance, echo
  and empty utterances caption nothing, captions cleared when the mode ends).
- Not verified here: live microphone capture, real recognizer accuracy and any translation.
  Those remain the gates stated in `specs/voice-input.md` and `specs/voice-conversation.md`.
