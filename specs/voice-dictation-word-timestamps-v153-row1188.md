# Voice dictation word timestamps (v153, row 1188)

## Behavior

Live, on-device dictation transcript events include the recognizer's word-level source-audio ranges
in seconds. Each word carries its recognized text and either a finite `start`/`end` interval or no
interval when the platform recognizer did not provide one. The text remains the authoritative value
inserted into the editor. Timestamp metadata is an additional result for consumers that need timing.

When Main removes hesitation fillers, it aligns the remaining recognizer word segments to ranges in
the cleaned transcript using Unicode-aware text matching. It keeps the recognizer's segment
boundaries for scripts that do not separate words with spaces, including Chinese and Japanese, and
emits each segment's exact text from the cleaned transcript. Removed or unaligned source segments do
not receive invented text ranges or timing; no interval is synthesized.

For live on-device dictation, each transcript event describes the same whole-session text currently
used by the editor. Its timing list is replaced with each recognizer update, so revised volatile
words do not leave stale intervals behind. Final events contain the final recognition ranges. The
macOS 26 SpeechAnalyzer path reads its attributed audio-time ranges; the macOS 14–25 Speech path
reads the recognizer's per-segment timestamp and duration. No interval is estimated from a phrase,
word order, or wall-clock time.

Main carries helper metadata through the existing session and owner checks. The UI still inserts the
text through the existing DictationTarget owner. It does not infer or rewrite text from the timing
list. Record-and-transcribe mode remains text-only in this slice.

## Ownership and event order

- The active speech recognizer owns the current text and word intervals for its session. On a new
  partial result it replaces the volatile result; on finalization it appends the final result in the
  same order as text assembly.
- The native helper or Engine returns one result to Main. Main keeps its existing single-session and
  owner checks, cleans the transcript text, and forwards the bounded metadata with that session's
  event. A result arriving after cancel, supersession, or owner loss is dropped with the existing
  session identity check.
- IPC validates the event shape. Renderer consumers may ignore the metadata and continue inserting
  only `text`; the event does not transfer ownership of the draft or the transcript queue.

## Invariants and failure behavior

- Word timing is local metadata and contains no audio or credentials. Audio remains in the helper's
  memory or Main's temporary Engine call and follows the existing cleanup path.
- Start and end are seconds from the start of the corresponding captured audio/session, finite,
  nonnegative, `end > start`, and bounded by the audio duration when the recognizer provides it.
- Missing or unsupported word ranges stay missing. Phrase timing is not divided among words, and
  invalid, non-monotonic or out-of-bounds ranges are rejected or omitted by the owning adapter; text
  recognition continues to use the existing error path.
- Text length bounds, permission checks, helper protocol admission, session owner routing, stale-run
  defenses, and cancellation semantics remain unchanged. No recognizer permission or download is
  fabricated or requested implicitly.

## Compatibility and qualification

The helper event shape changes and must be versioned under `VOICE_HELPER_PROTOCOL_VERSION`; Main
must refuse a stale helper before starting a session. The Electron IPC event is runtime validated on
both sides. Record-and-transcribe mode and its Engine response do not claim word timing.

This change supplies timestamps through Orvlet's existing on-device Apple recognition paths. It does
not add or claim WhisperKit, bundled model weights, a CoreML/ANE execution path, or model-specific
VAD. Qualification covers emitted timestamps from the actual recognizer and end-to-end propagation;
formatting-only tests do not establish real-model timing quality.
