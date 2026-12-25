# Local transcript alignment

## Goal

Given an audio file and its supplied transcript, return word-level time ranges produced by the
Orvlet Engine's installed, on-device Apple Speech recognizer. The operation preserves the supplied
text and punctuation. It does not claim to run a neural forced-alignment model: it matches the
supplied words against Apple's time-indexed recognition output and assigns time ranges only to
exact normalized word matches.

When the request names a user-chosen Whisper checkpoint folder instead, the engine runs true forced
alignment with that local model (see "Whisper forced alignment"). That path needs no Speech
Recognition permission and no installed Apple language asset.

## API

`POST /v1/audio/alignments` is a token-protected, loopback-only Orvlet Engine endpoint. It accepts
`multipart/form-data` with exactly:

- `file`: WAV, MP3, M4A, AIFF, FLAC or CAF, at most 25 MiB and 0.1–600 seconds after decoding.
- `transcript`: UTF-8 supplied text, 1–65,536 bytes, nonempty after trimming, at most 2,048 words.
- `language`: optional BCP-47 tag; absent uses the Mac's current locale.
- `response_format`: `json` (default), `srt`, `vtt`, or `tsv`.

Unknown, duplicate, malformed, or oversized fields are rejected. The requested locale must have an
installed on-device `SpeechTranscriber` or `DictationTranscriber`; the engine never downloads or
installs a language model.

JSON returns the `transcript` exactly as the engine received it (a WHATWG `FormData` client sends
every line break of a string field as CRLF, and the media adapter compares the echo with that
CRLF form rather than the caller's original line breaks), decoded `duration`, resolved `language`, the model id, and
the supplied words in order. Each word has its original spelling and punctuation plus either a
finite `start`/`end` pair or `null` timings. `mismatches` reports supplied words without a timing
and extra recognized words. Text matching is Unicode-normalized and case-insensitive; it does not
rewrite the supplied transcript. SRT, WebVTT and TSV return one row per supplied word and are
refused if any supplied word lacks a timing. No timing is fabricated, interpolated, clamped from an
invalid model result, or inferred from phrase duration. One bounded exception: Apple's time ranges
are `CMTime` values on a coarser timescale than the decoded file duration, so the final word's end
can round up to 0.1 seconds past that duration. An overshoot within that bound is clamped to the
duration; a larger overshoot is invalid timing and is rejected like any other out-of-bounds range.

The media adapter validates every returned supplied-word entry and export cue, not just the
format header. Word spelling, punctuation and order must match the supplied transcript, including
standalone punctuation joined to its neighboring word by the native contract. Export cue counts
and indices must match; each cue must contain a finite, positive-width, monotonic range within the
ten-minute input limit. Native admission remains responsible for the decoded audio duration bound.
A malformed later cue or unrelated word fails the complete response; no partial export is accepted.
Stop aborts the adapter even after response headers arrive: it cancels any pending response-body
read, releases its reader and returns the original cancellation reason rather than a partial result.

The response timings must be finite, nonnegative, within the decoded audio duration, and
monotonically ordered. Recognition output without source-audio time attributes, a source time range
covering multiple words, invalid timing, or a transcript/output mismatch is reported explicitly;
subtitle/text exports fail closed for mismatches.

## Ownership, privacy and failure behavior

The authenticated `LocalModelServer` validates and bounds the complete request before it is
admitted. `EngineSpeechHost` owns speech-job FIFO admission alongside transcription and synthesis.
It runs Apple's time-indexed Speech/Dictation transcriber; a disconnect cancels the analyzer,
releases the FIFO slot and removes the private temporary audio directory. Audio and transcript are
request-scoped only: no database, log, cache, task/session state, or replay/resume entry is created.
The existing Engine bearer token never leaves Main/Host service code.

The engine reads the current Speech Recognition authorization but never prompts. A denied or
restricted authorization fails with the existing permission error. A missing installed locale,
invalid or undecodable audio, malformed transcript, unavailable timing granularity, and cancellation
remain actionable request failures. Speech recognition and alignment make no external network
request and do not change current `/v1/audio/transcriptions` behavior.

## Whisper forced alignment

`model` may name an absolute CTranslate2 or Hugging Face Whisper checkpoint folder (the same folders
`/v1/audio/transcriptions` and `/v1/realtime` accept, specs/voice-silero-whisper-v153-row1124.md).
`EngineWhisperHost` loads it under the engine's model turn and memory governor and aligns as OpenAI
Whisper's `timing.py` does (MIT): the supplied words are tokenized one by one with Whisper's leading
space (each must decode back to itself exactly, so word boundaries are exact), one teacher-forced
decoder pass runs `<|startoftranscript|>`, language, `<|transcribe|>`, `<|notimestamps|>`, the
words and `<|endoftext|>`, and the cross-attention probabilities of every head in the upper half of
the decoder over the real audio frames are normalized per frame across tokens, median-filtered
(width 7), averaged and aligned by dynamic time warping. A word starts where the path enters its
first token's row and ends where the next word starts (the last word: where the path enters the
end-of-text row). The path gives a pause, and sometimes the last frames of the previous word, to a
neighbouring word, so each word's interval is then refined with the signal: 20 ms frames whose RMS
level reaches 2% of the loudest frame (never below 0.0005) form runs, runs separated by less than
160 ms are joined, and the run with the most energy is kept. Continuous speech has no such pause and
keeps its path timing, as does an interval with no signal frame. Resolution is one encoder frame, 20 ms; a word
sharing one frame with its neighbour gets that frame.

Confidence is checked independently of the forced pass, because forced decoding will place any text
somewhere and token probabilities also reflect how usual a word sequence is (a correct list of
unrelated words scores low):

- Whisper's own greedy transcription of the same audio is matched against the supplied words
  (normalized, longest common ordered subsequence, as for the Apple path). If fewer than half of the
  supplied words are heard, the request is refused with "The supplied transcript does not match the
  speech in this audio (<n> of <m> words heard)." A transcript of other speech, or speech over
  silence or noise, is never stretched over the audio.
- A supplied word that was not heard and whose forced mean token probability is below 0.05 keeps
  `null` timing and is listed in `unmatched_transcript_words`, so subtitle exports fail closed exactly
  as for the Apple path. A heard word keeps its timing even if the forced pass finds it unlikely
  (for example a weakly spoken "the").

`extra_recognized_words` is always empty: a spoken word missing from the supplied transcript is
absorbed into its neighbours' intervals rather than reported (a known limit). Limits: at most
30 seconds of audio (one Whisper segment; longer recordings are refused with a message to split them
or use the Apple path), a transcript that fits one decoder context, and a language the checkpoint
knows (English-only checkpoints refuse other languages; absent language is detected). The JSON
`model` is the requested folder. Cancellation is checked before and after the model pass and inside
the dynamic time warping; the host serves the next request afterwards. Nothing is downloaded and no
network request is made.

## Desktop entry point: `/align-transcript`

The user reaches alignment from the desktop composer of a local task with `/align-transcript` (a
local command like `/meeting-notes`; `specs/core-slash-commands.md`). It never sends a message to the
task, never creates a model turn and never writes into the project. It runs in the new-task composer
too. A task on another computer refuses it ("Transcript alignment runs on this Mac; open a local
task."), because the engine and the files are on this Mac. A desktop without the engine media bridge
(the web host) does not offer it.

Main owns the whole flow. The renderer sends one request with no arguments and receives only a
bounded result: no path, transcript, audio or engine token reaches it. One flow runs at a time across
every window; a second request while one runs is answered with "A transcript alignment is already
running." and shows no panel.

1. **Audio.** The macOS open panel "Choose the recording to align" accepts one WAV, MP3, M4A, AIFF,
   FLAC or CAF file, at most 25 MiB and not empty (the same limits and messages as meeting notes).
2. **Transcript.** A second open panel "Choose its transcript" accepts one `.txt` or `.md` file of at
   most 65,536 bytes. It must decode as UTF-8 and contain text after trimming; otherwise the flow
   stops with "The transcript must be UTF-8 text of at most 64 KiB." or "The transcript is empty."
   The text is sent as read, with no trimming or rewriting by Orvlet. Multipart form encoding sends its
   line breaks as CRLF, so the engine aligns and echoes that form.
3. **Output.** The macOS save panel "Save the word timings" proposes `<audio name>.srt` in the audio's
   folder with SubRip (`.srt`), WebVTT (`.vtt`), Tab-separated (`.tsv`) and JSON (`.json`) filters.
   The chosen file's extension selects `response_format`; any other extension stops with "Save the
   timings as .srt, .vtt, .tsv or .json." The panel's own replace confirmation is the only overwrite
   consent.
4. **Align.** Main reads the audio and calls `OrvletEngineMediaService.alignTranscript` once with the
   Voice language setting (`system` sends none). When the Voice engine setting is local Whisper with
   a checkpoint folder, that folder is sent as `model` (Whisper forced alignment) and the adapter
   accepts only a response echoing it; otherwise Apple speech recognition is used. Cancelling any panel ends the flow before the engine
   is called. The engine and media adapter keep every validation in this document.
5. **Write.** Only a successful, validated response is written, in one `writeFile` to the chosen path:
   SRT, WebVTT and TSV are the engine's validated text; JSON is the engine wire shape (`model`, `text`,
   `duration`, `language`, `words`, `mismatches` with `unmatched_transcript_words` and
   `extra_recognized_words`), pretty-printed. An engine refusal (for example a subtitle export with an
   unmatched word) writes nothing and is reported as "The transcript could not be aligned: <reason>"
   followed, for a subtitle or TSV export, by "Save as .json to see which words did not match." A write
   failure is reported as "The timings could not be saved: <reason>".
6. **Report.** The renderer shows a toast: "Saved word timings to <file>: <n> of <m> words matched."
   Nothing is logged beyond the existing engine request trace; the audio, transcript and timings are
   not copied, cached or persisted anywhere except the file the user chose.

## Verification

- Pure deterministic tests cover punctuation/case normalization, exact ordered matching, repeated
  words, missing and extra words, finite monotonic bounded timings, and JSON/SRT/WebVTT/TSV output.
- Native route tests cover bearer auth, malformed and oversized multipart bodies, language and
  recognition permission refusal, mismatch refusal for exports, cancellation/temporary-file cleanup,
  and no cross-request state.
- A separately gated real SpeechAnalyzer test uses locally generated system-voice audio and its
  fixed script only when the test process is already authorized and the language model is installed.
  It verifies that real `audioTimeRange` attributes provide word-level timing. It never prompts,
  downloads a model, or substitutes synthetic timing for missing real ranges.
- The TypeScript service test verifies the loopback request, response schema, cancellation signal
  and fail-closed endpoint handling.
- `tests/transcript-alignment-file.test.ts`: Main's `/align-transcript` module with fake panels and a
  scripted fake engine on 127.0.0.1 through the real engine media client and a real multipart request.
  The audio is speech synthesized on this Mac with `say -o` (skipped where `say` is unavailable): the
  engine receives exactly those audio bytes, the exact transcript text, the format chosen by the save
  panel's extension and the Voice language. SRT, WebVTT, TSV and JSON results are written to the chosen
  path only; a refused or invalid engine answer, a cancel at any panel, an oversized, empty or non-UTF-8
  transcript, an unsupported output extension and a concurrent second request write nothing, and the
  cancels and refusals before step 4 never call the engine.
- `packages/ui/test/coreSlashCommands.test.ts`: `/align-transcript` is admitted as a local command,
  runs the pane's callback, is hidden where Main cannot run it, and yields to a runtime command of
  the same name.
- `WhisperForcedAlignmentTests` (Swift): median filter, DTW, word intervals, signal trimming, exact
  word spelling and the route refusing a Whisper folder without Whisper. With
  `ORVLET_ENGINE_TEST_WHISPER_CT2` set to a local checkpoint, it also covers:
  - known speech whose word intervals are known (words synthesized separately with `say` at known
    offsets), checked to 0.25 s per edge;
  - JSON, SRT, WebVTT and TSV through the route;
  - refusal of other speech and of noise, and an unmatched substituted word;
  - refusal of an unknown language and of 31 s of audio;
  - a seven-case confidence calibration, and cancellation.
- Row 1426 receipt (`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1426/`): the built
  engine binary driven through `OrvletEngineMediaService.alignTranscript` with
  `Systran/faster-whisper-base`, under a sandbox profile that denies non-loopback network.
  - Executed 2026-10-10, all passed: worst edge error 0.185 s; SRT, WebVTT and TSV validated; mismatch
    refused; substituted word unmatched; 31 s and `xx` refused; Stop aborts and the next alignment
    succeeds.
  - Not run: an Electron walk-through of the panels, and Apple `SpeechAnalyzer` without the owner's
    permission.
- Real on-device recognition through this flow needs Speech Recognition permission already granted
  to the app and remains an owner-run qualification (`ORVLET_ENGINE_SPEECH_TESTS=1`, see above).
