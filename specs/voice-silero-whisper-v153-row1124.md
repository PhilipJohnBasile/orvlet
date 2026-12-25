# Streaming Whisper transcription with Silero voice activity detection

Parity row 1124 (MLX Audio: low-latency Silero-based voice activity detection coupled with streaming
Whisper transcription). Apple Speech stays the default recognizer. This feature adds a local Whisper
checkpoint and a local Silero VAD model, both run by the Orvlet Engine on this Mac, as an explicit
alternative for voice conversation and dictation.

## Model files

Neither model is bundled, downloaded or updated by Orvlet. The user chooses files that are already on
the Mac. The engine opens them read-only and never writes, moves or deletes them.

- **Whisper checkpoint**: an absolute local directory in the CTranslate2 layout used by
  faster-whisper checkpoints: `model.bin`, `config.json` and `tokenizer.json`.
  - `model.bin` must be CTranslate2 binary version 5 or 6 with the spec name `WhisperSpec`. Weights
    must be float32, float16 or bfloat16. Quantized (int8/int16) weight matrices are refused with an
    explicit error, not dequantized by guess.
  - The engine derives the geometry from the weights (mel bins from `encoder/conv1/weight`, layers,
    widths, vocabulary and context lengths) and reads `encoder/num_heads`, `decoder/num_heads`,
    `decoder/activation` (must be exact GELU), `decoder/pre_norm` (must be set) and
    `decoder/scale_embeddings` (must be unset). Any other layout is refused.
  - `config.json` supplies `suppress_ids`, `suppress_ids_begin` and `lang_ids`. `tokenizer.json`
    supplies the byte-level BPE vocabulary and the special tokens `<|endoftext|>`,
    `<|startoftranscript|>`, `<|transcribe|>`, `<|notimestamps|>` and a no-speech token
    (`<|nospeech|>` or `<|nocaptions|>`).
- **Silero VAD**: an absolute path to a compiled Core ML model (`.mlmodelc` directory) with exactly
  this interface (the 256 ms "unified" Silero v6 conversion): inputs `audio_input` Float32 `[1, 4160]`
  (64 samples of context followed by 4,096 new samples at 16 kHz), `hidden_state` and `cell_state`
  Float32 `[1, 128]`; outputs `vad_output` `[1, 1, 1]` (speech probability), `new_hidden_state` and
  `new_cell_state` `[1, 128]`. Any other interface is refused before audio is processed.

## Engine processing

- Audio is mono 16 kHz Float32. The log-mel front end matches OpenAI Whisper: periodic Hann window of
  400 samples, hop 160, centered reflect padding, power spectrum, Slaney-normalized mel filters
  (librosa defaults) for the checkpoint's mel count, `log10(max(mel, 1e-10))`, clamp to
  `max - 8`, then `(x + 4) / 4`. A segment is at most 30 s (3,000 frames), zero-padded.
- Decoding is greedy at temperature 0 without timestamps: prompt `<|startoftranscript|>`, language
  token (multilingual checkpoints), `<|transcribe|>`, `<|notimestamps|>`. `suppress_ids` are blocked at
  every step and `suppress_ids_begin` at the first step; timestamp and other special tokens except
  `<|endoftext|>` are never emitted. At most 224 tokens per segment. When no language is requested on a
  multilingual checkpoint, the language token with the highest probability after
  `<|startoftranscript|>` is used. A segment whose no-speech probability exceeds 0.6 while its average
  token log-probability is below -1 yields no text. No temperature fallback, beam search, prompt
  conditioning or word timestamps are implemented, and none are claimed.
- Silero VAD runs on the Core ML model in 4,096-sample windows, carrying the last 64 samples and the
  recurrent state between windows. Speech starts when a window's probability is at least `threshold`
  (default 0.5). It ends after `silence_duration_ms` (default 500 ms) of windows below
  `threshold - 0.15` (minimum 0.01). An utterance is committed early when it reaches 30 s.
- Whisper runs on MLX and takes the engine's model turn (the same exclusive turn image generation
  uses), so it never evaluates concurrently with a chat model. Its weights reserve memory with the
  engine governor (weights plus 256 MB of working memory). The reservation belongs to the loaded model
  object: it ends when the host and every realtime session using that checkpoint have let it go, so
  switching checkpoints while a session still uses the old one keeps both accounted. One Whisper
  checkpoint and one VAD model are kept by the host; choosing a different path replaces them, and a
  checkpoint whose files change on disk is reloaded. After 300 s without Whisper work the host
  releases both models and clears MLX's unused buffers.
- Every decode checks for cancellation between decoder steps and between 30 s segments; a cancelled
  request or closed session stops its decode at the next step.

## Engine API

All routes use the existing loopback bearer token and Host/Origin checks.

### File transcription

`POST /v1/audio/transcriptions` keeps its Apple contract. When `model` is an absolute directory path
that validates as a Whisper checkpoint, the upload is decoded with `AVAudioFile` in chunks of a
quarter second (at most 65,536 native frames), each resampled and downmixed to 16 kHz mono as it is
read, and transcribed in consecutive 30 s segments. The native-rate PCM is never held whole: a
compressed 192 kHz, 8-channel upload within 25 MiB needs about 2 MiB of native working memory, and
the 16 kHz output is bounded by the upload's duration (at most ten minutes, about 38 MB). `language` must then be a language code from the
checkpoint's `lang_ids` (for example `en`), or absent. `response_format` and the other refusals are
unchanged. `verbose_json` reports the decoded language code.

### Realtime transcription (`GET /v1/realtime`, WebSocket)

The upgrade request names `?model=<absolute Whisper directory>` using RFC 3986 percent-encoding
(`%20` for spaces and `%2B` for `+`, never form-encoded `+` spaces) so Foundation
`URLComponents.queryItems` and WHATWG `URLSearchParams` decode the exact same path. The protocol is
the transcription subset of the realtime event shape that `engineRealtimeTranscription` already
speaks:

1. Server → `session.created` with `session.model` and `session.audio.input.format`
   (`{type: "audio/pcm", rate: 16000}`), without turn detection.
2. Client → `session.update` with the same `model`, the same PCM format and
   `audio.input.turn_detection: {type: "server_vad", model: <absolute .mlmodelc path>, threshold?,
   prefix_padding_ms?, silence_duration_ms?}`. Thresholds are bounded (`threshold` 0.1–0.95,
   `prefix_padding_ms` 0–1,000, `silence_duration_ms` 100–3,000). The engine loads both models before
   answering. Server → `session.updated` echoing the accepted configuration. Audio sent before a
   successful update is refused.
3. Client → `input_audio_buffer.append` with base64 PCM16 little-endian mono 16 kHz, at most 1 s per
   message and an even byte count.
4. Server → `input_audio_buffer.speech_started` (`audio_start_ms`, `item_id`) when VAD starts an
   utterance (the prefix padding is included in the utterance audio).
5. While speech continues, at most one partial decode runs at a time, about every 1 s of new speech.
   A partial that extends the text already sent is sent as
   `conversation.item.input_audio_transcription.delta` (`item_id`, `delta`); a partial that rewrites
   earlier text sends nothing.
6. Server → `input_audio_buffer.speech_stopped` (`audio_end_ms`), `input_audio_buffer.committed`, then
   `conversation.item.input_audio_transcription.completed` (`item_id`, `transcript`) from a full decode
   of the committed utterance. At most four utterances may wait for their final decode; a fifth ends
   the session with a `busy_service` error instead of queuing without bound.
7. Errors are `error` events (`error.code`, `error.message`) followed by a close. The engine closes an
   idle socket after 600 s. When the client closes (or the socket fails), the engine cancels every
   queued and running decode at its next step, drops unprocessed audio and the current utterance, and
   sends nothing more; transcripts not yet completed are not delivered. A client that wants the current
   utterance first sends trailing silence and waits for its `completed` event, as the desktop does.

The server does not buffer more than 32 s of unprocessed audio per session; a client that sends faster
than real time beyond that is refused with an error. Audio and transcripts are never written to disk
or logged.

### Spoken replies on the same socket (row 2542)

A session may turn the transcription socket into a local conversation. `session.update` adds
`session.chat_model` (one chat model the engine's router can load or serve),
`session.instructions` (optional system text, at most 8,000 characters) and
`session.audio.output` (`{format: {type: "audio/pcm", rate: 24000}, voice?}`). With `voice` absent the
engine uses the first installed speech voice. `session.updated` then reports
`session.type: "conversation"` and echoes the output configuration; without `chat_model` the socket
stays the transcription-only session above, and a `chat_model` on an engine without a chat responder
or speech synthesizer is refused with an `error` event.

When a final transcript completes, the engine sends
`conversation.item.input_audio_transcription.completed` as before and then answers it:

1. `response.created` (`response.id`, status `in_progress`).
2. The chat model streams the answer; every text delta is a `response.audio_transcript.delta`
   (`response_id`, `item_id`, `output_index`, `content_index`, `delta`). The last 20 turns of the
   connection are kept in memory as the chat history (the instructions first).
3. `response.audio_transcript.done` carries the full answer. The engine then synthesizes it with the
   session's voice (`/v1/audio/speech`, PCM 24 kHz mono 16-bit) and sends `response.audio.delta`
   events of 100 ms of PCM in `audio` (base64), followed by `response.audio.done`.
4. `response.done` with `status: "completed"` and the assistant message's transcript.

A new `input_audio_buffer.speech_started` (barge-in), `input_audio_buffer.clear`, `response.cancel` or
a new `session.update` cancels the reply in flight and sends `response.done` with
`status: "cancelled"`; a stale reply never writes events after a newer one starts. A failure inside a
reply sends an `error` event and `response.done` with `status: "failed"`, and the transcription session
stays open. Nothing is written to disk; history and synthesized audio live for the connection only.

## Desktop

- Settings → Voice gains the transcription choice **Local Whisper with Silero VAD (Orvlet Engine)** next to the
  existing on-device and Orvlet Engine choices, with a Whisper checkpoint folder and a Silero VAD
  model chosen through the platform's file picker. Choosing it never loads a model; validation runs
  when a voice session starts. Existing values are preserved; an unknown stored engine still resolves
  to on-device.
- Voice conversation with this engine: the voice helper records 16 kHz PCM16 and streams it to Main as
  `audio` events (helper protocol 4). Main opens one realtime session per voice session through the
  engine port (resolving endpoint and token in Main only), forwards each PCM chunk, maps
  `speech_started`/`speech_stopped` to the existing activity events, deltas to live transcripts and
  `completed` to an utterance. Main does not run its level detector for this engine. Ending voice mode
  with Stop first sends 600 ms of silence and waits (at most 30 s) for the current utterance's
  transcript, which is delivered, then closes the socket. A closed owner window, a superseding session
  or a failure closes the socket at once; late events of an ended or superseded session are dropped.
- Dictation with this engine records like the Orvlet Engine choice and transcribes the recording with
  the chosen Whisper checkpoint through `POST /v1/audio/transcriptions`.
- A failure (missing or invalid model files, engine unavailable, socket failure) ends the session with
  an English notice and never falls back to Apple Speech or another model silently.

## Verification

- Engine unit tests: CTranslate2 parsing and refusals, mel filter and log-mel parity with reference
  values, Silero interface validation, VAD hysteresis on generated probabilities, realtime message
  validation.
- Real-model engine tests (skipped unless `ORVLET_ENGINE_TEST_WHISPER_CT2` and
  `ORVLET_ENGINE_TEST_SILERO_VAD` name on-disk models; nothing is downloaded): speech synthesized
  with macOS `say` is transcribed by the real Whisper checkpoint; Silero finds the speech regions of a
  generated speech/silence/speech clip; the realtime WebSocket, fed the clip in real-time chunks,
  emits two utterances with the expected words, deltas, and a measured end-of-speech-to-transcript
  latency.
- Desktop tests drive the helper's hermetic test-audio input with a synthesized file, never the
  microphone.
