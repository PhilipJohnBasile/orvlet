# Orvlet Engine: inline audio input

This is the audio-input slice of parity row 586. The existing speech-transcription endpoint returns
text to its caller; this feature sends audio features to the loaded multimodal model so it can answer
a question about the recording. The transcript endpoint is not used as a substitute.

## Request contract

- `POST /v1/chat/completions` accepts one `input_audio` content part in the whole conversation, in a
  `user` message:

  ```json
  {"type":"input_audio","input_audio":{"data":"<base64>","format":"wav"}}
  ```

- `format` is `wav` or `mp3`; `data` is base64 audio bytes. The engine does not accept a path or fetch
  an HTTP, HTTPS, file, or other URL. Audio in a system, assistant, tool result, or non-user message
  is refused instead of dropped. A repeated audio part is refused before any audio is decoded.
- The same user message may contain text. An image may accompany audio only when the loaded model's
  `vision_config` and `audio_config` are both present. Audio with video is refused: the registered
  video families do not declare unified audio input. Anthropic Messages, Responses, Ollama chat,
  GGUF and text-only models refuse audio explicitly; this slice does not infer audio support from a
  model name or from the existence of speech recognition.

## Model and processing contract

- Audio is accepted only when the loaded MLX model was loaded through the VLM loader and is either
  `model_type: gemma4_unified` whose on-disk `config.json` contains a nonempty `audio_config`, or
  `model_type: gemma4` whose `audio_config` is the `gemma4_audio` conformer tower (see "Gemma 4
  conformer audio"). The model must also expose usable audio token IDs. A Gemma 4 text/vision model
  without one of those audio configurations, or any model loaded through the text loader, refuses
  audio.
- The pinned `mlx-swift-lm` revision includes `LMInput.audio` and the `Gemma4Unified` audio embedder,
  but its `Gemma4UnifiedProcessor` and `Gemma4MessageGenerator` do not prepare `UserInput.audios`.
  Orvlet owns the adapter: it decodes the request to mono float PCM at 16 kHz, packs fixed-size
  sample chunks into `LMInput.ProcessedAudio`, and expands one private placeholder into the matching
  audio token positions after the shared chat template renders.
- The placeholder is found in the rendered prompt's tokens. A byte-pair tokenizer may merge its
  surrounding newlines with the template's own text (Gemma's tokenizer turns the template's newline and
  the placeholder's newline into one token), so when its standalone tokens do not appear verbatim the
  engine finds the one token span whose decoded text contains the placeholder, re-tokenizes the text
  before and after it, and expands only the placeholder. Zero or several occurrences are refused.
- The reference Gemma 4 Unified feature extractor consumes raw 16 kHz waveform samples, pads the
  final frame with zeroes, and emits Float32 frames of `audio_samples_per_token` samples with a valid
  mask for every frame. Its default is 640 samples per frame (40 ms). Orvlet must match this
  representation; it must not substitute a mel spectrogram, transcript, or guessed feature pipeline.
  The `audio_samples_per_token` must equal `audio_embed_dim`, and that chunk size at 16 kHz must equal
  `audio_ms_per_token`. The processor and model must agree on the audio token ID, milliseconds per
  token, and audio-token sequence limit. If these shapes do not agree, the engine refuses the audio
  configuration before inference.
  This representation follows the upstream [Gemma 4 Unified feature extractor](https://github.com/huggingface/transformers/blob/main/src/transformers/models/gemma4_unified/feature_extraction_gemma4_unified.py)
  and [model documentation](https://github.com/huggingface/transformers/blob/main/docs/source/en/model_doc/gemma4_unified.md).
- One `LocalAudioInput` owns one validated in-memory upload and its model-specific plan. Validation
  and PCM decoding each create a private temporary file scoped to that operation; neither file
  outlives its validation or decoding call. The loaded `NativeMLXEngine` remains the single owner of model capability and generation
  admission. `NativeChatInput` is the only conversion from `LocalInferenceRequest` to the rendered
  model input; an audio request without a plan is refused there.
- The resampler drains `AVAudioConverter` until it reports the end of the input or produces no more
  frames. On macOS 27 a one-buffer conversion returns `.haveData` with the frames already written,
  so a single status check refused every valid upload; the converted sample count stays bounded by
  the plan's working set.
- Before feature conversion, AVFoundation must find a decodable audio track and read a finite
  duration. The duration is at most 60 seconds and at most the loaded processor's configured audio
  sequence (`audio_seq_length × audio_ms_per_token`); the encoded file is at most 24 MiB. The model's
  sample count and maximum audio sequence bound the float PCM working set before it is decoded.
  Temporary files use mode 0600 and are removed after validation or decoding, including error paths.
- Admission includes the planned audio-token positions (`ceil(duration / audio_ms_per_token)` audio
  tokens plus begin/end markers), plus the ordinary prompt and visual-token estimate, before model
  feature tensor allocation. The prepared prompt is the authority for the exact reported prompt token
  count and context-window refusal. A request with audio does not reuse or keep a text-only prompt
  cache.
- Generation and prompt-render utilities use the same capability check, plan, audio placeholder and
  input conversion. `/apply-template`, `/v1/messages/count_tokens`, and
  `/v1/responses/input_tokens` therefore cannot render or count audio through a model that generation
  would reject.

## Gemma 4 conformer audio (row 586)

- Gemma 4 checkpoints such as `mlx-community/gemma-4-e2b-it-4bit` carry a USM-style conformer audio
  tower (`audio_config.model_type: gemma4_audio`): two stride-2 3×3 convolutions with channel
  LayerNorm and ReLU, a projection to the hidden size, then conformer blocks (macaron feed-forward,
  chunked local self-attention with sinusoidal relative positions and logit softcapping, a causal
  depthwise light convolution, a second feed-forward and RMSNorm), an output projection and the
  multimodal embedder into the language model. The pinned `mlx-swift-lm` Gemma 4 model dropped those
  weights. Orvlet's exact-hash patch (`patches/mlx-swift-lm-gemma4-v153-row-1041-586-1205.patch`)
  adds the tower, ported from the reference implementations (transformers `modeling_gemma4.py` and
  mlx-vlm `gemma4/audio.py`), loads it only when the configuration is the `gemma4_audio` conformer
  with two subsampling convolutions, and scatters the valid encoder frames onto the audio soft-token
  positions. Any other `audio_config` stays unloaded and audio is refused.
- The front end is `Gemma4AudioFeatures`, matching transformers' `Gemma4AudioFeatureExtractor`
  defaults: 16 kHz mono, 160 zeros of semicausal left padding, 320-sample periodic Hann frames with
  hop 160, a 512-point real FFT magnitude, 128 HTK mel filters from 0 to 8 kHz without
  normalization, and `log(mel + 0.001)`. The processor's `feature_extractor` must declare the same
  sampling rate, mel count, FFT length and hop, or the audio configuration is refused.
- The audio-token count is the tower's own subsampled length,
  `t = ((mel_frames + 2 - 3) / 2 + 1)` applied twice, capped at `audio_seq_length`, as transformers'
  `Gemma4Processor._compute_audio_num_tokens`. Audio is at most 30 seconds (the reference
  extractor's 480,000 samples). Admission uses the planned count from the file's duration plus one
  hop of resampler slack; the prepared prompt carries the exact count. The same private placeholder
  is expanded to `boa`, the audio tokens and `eoa` after the chat template renders.

## Gemma 4 vision attention with audio (row 1205)

- The reference (transformers `create_masks_for_vision_model`) gives image and video soft tokens a
  bidirectional block overlay on the sliding-window layers only; full-attention layers stay causal,
  and the overlay is applied whether or not the prompt also carries audio. The pinned Gemma 4 text
  backbone applied it to full-attention layers too and dropped it entirely whenever audio tokens were
  present. The same Orvlet patch aligns both with the reference.

## Checkpoint precision (row 1205)

- The LM Studio 4-bit conversion `lmstudio-community/gemma-4-12B-it-MLX-4bit` quantizes the
  encoder-free vision embedder's `patch_dense` projection and `embed_vision` projection to 4 bits.
  Those two layers are the entire image path of `gemma4_unified`. With them quantized, both the
  reference implementation (mlx-vlm 0.6.13) and the Orvlet Engine read a solid red image as black and
  degrade mixed image and audio prompts; with the original bfloat16 tensors of the same release
  (verified by the bit-identical unquantized tensors they share) both read it correctly. This is a
  checkpoint property, not an inference defect, and the engine loads either form as written: it
  quantizes a layer only when the checkpoint stores that layer's scales.
- `scripts/repair-gemma4-unified-embedders.py` builds a new local folder from such a checkpoint:
  it range-downloads only the bfloat16 vision-embedder tensors (about 100 MB) from the public
  Apache-2.0 `google/gemma-4-12B-it`, refuses them unless the tensors both files store unquantized are
  byte-identical, and writes every other tensor unchanged. The source folder is never modified.
- Language-model precision is not what limits mixed image and audio prompts on the 12B checkpoint.
  The original full-precision `google/gemma-4-12B-it` (bfloat16 throughout, revision `707f0a3b`)
  served by the Orvlet Engine and by the transformers 5.20.1 reference (greedy, same prompts) gives
  the same answers: spoken "tangerine" is heard as "Tannin", and with an image present the code word
  is "tan" or the image color. The 4-bit conversion answering "tangerine" on audio alone is not a
  property the full-precision model shares. Unified text, image and audio grounding is therefore
  verified on the Gemma 4 conformer checkpoints (E2B), not on the encoder-free 12B model.

## Gemma 4 channel markers

- With thinking off the Gemma 4 chat template already writes an empty thought channel
  (`<|channel>thought\n<channel|>`). A model that opens another channel would otherwise put the
  markers, and the text between them, into `message.content`. For a model with the Gemma 4 chat
  convention (tool-call format `gemma4`) and thinking off, `ChannelSpanFilter` removes every
  `<|channel>` … `<channel|>` span from the streamed answer, holding a marker split across chunks
  until it resolves and dropping an unterminated span.

## Failure behavior

- Invalid base64, unsupported formats, too many audio parts, oversized uploads, undecodable files,
  missing tracks, zero/invalid duration, clips over the model limit, or an unsupported model
  configuration return an input/capability error naming the rejected property. No invalid media is
  sent to a processor.
- An unsupported model returns a capability error naming that its loaded model does not support audio
  input. Audio is never silently removed, transcribed behind the caller's back, or sent to another
  model.
- The temporary upload is removed on success and failure. It is transient processing input and is
  never retained as application data.

## Desktop chat attachments

- A model's `properties.inputFormat.supportsAudio` says whether it takes audio. The Orvlet Engine
  reports the `audio` capability for an MLX `gemma4_unified` model whose `config.json` has a non-empty
  `audio_config` and that loads through the vision loader; the engine provider maps it to
  `supportsAudio` (and only an MLX model, never GGUF). Other providers set it through model metadata
  or a manual model rule (`supportsAudio` is an optional manual leaf: a rule without it keeps the
  recommended value). The default is no audio.
- A WAV or MP3 file attached in the composer (MIME `audio/wav`, `audio/x-wav`, `audio/mpeg`, …, or a
  `.wav`/`.mp3` path) becomes an `audio` turn attachment. The agent runtime reads it (at most 24 MiB,
  the engine's limit) into an `audio/wav` or `audio/mpeg` file block. Other audio formats, larger files
  and unreadable files fall back to the existing local-path note.
- Capability gating happens before the request: for a model without `supportsAudio` the audio block is
  replaced by its text placeholder and a note that the selected model does not support audio input,
  and a request that still carries audio for such a model is refused before it is sent. Audio is never
  transcribed behind the user's back or sent to another model.
- For an OpenAI-compatible provider (the Orvlet Engine among them) the file block becomes the
  standard `input_audio` content part (`data` base64, `format` `wav` or `mp3`).

## Audio formats and audio from tools (row 1759)

- `input_audio` takes WAV and MP3, so a **M4A/AAC or FLAC** file (attached in the composer or inline) is
  converted to 16-bit WAV on this Mac with the system `afconvert` before it is sent
  (`runtime/helpers/audio-transcode.ts`); the attachment keeps its own file name and the converted audio
  must still fit the 24 MiB limit. Where `afconvert` is missing (not macOS) or the file cannot be decoded,
  the attachment falls back to the local-path note, which now says that WAV, MP3, M4A and FLAC can be
  sent. Other audio formats (for example OGG) keep the path note.
- The `Read` tool reads audio files: WAV and MP3 as they are, M4A, AAC and FLAC converted to WAV
  (`tool/handlers/read-audio.ts`). The result is a file block with the audio, so it reaches an
  audio-capable model as audio like an attachment; for a model without `supportsAudio` the same gating as
  attachments replaces it with the "does not support audio input" note. An empty, oversized (over 24 MiB
  as sent) or unconvertible file is a clear tool error.
- Tests: `apps/orvlet-cli/packages/core/test/audio-input-formats.row1759.test.ts` (conversion with a fake
  converter, the Read results and refusal for a model without audio, and real `say`/`afconvert` M4A and FLAC
  files converted to RIFF WAV). Audio produced by other tools (for example MCP tool results) is not part of
  this row.

## Verification boundary

- `AudioInputTests.swift` covers OpenAI parsing, format and size limits, duplicate and non-user refusal,
  local media validation, model capability/config mismatch, reference feature-chunk/token-position
  parity, admission arithmetic, and temporary-file cleanup. Fixtures are generated locally; they are
  not user recordings.
- A separate opt-in model test may run only against an already present, audio-configured Gemma 4
  Unified checkpoint. It must submit generated local audio and require a response grounded in its
  content. No checkpoint is downloaded for a test. Parser tests, tensor shape checks, or successful
  model loading alone do not establish real audio understanding.
- `Gemma4UnifiedAudioRealModelRow586Tests.swift` is that opt-in test. It runs only when
  `ORVLET_ENGINE_TEST_GEMMA4_UNIFIED_MODEL` names an already downloaded `gemma4_unified` MLX
  checkpoint folder with a nonempty `audio_config` (verified with
  `lmstudio-community/gemma-4-12B-it-MLX-4bit`). It requires a grounded answer to generated speech,
  a negative control with different speech and with no audio, audio with an image, refusal of audio
  with video, and prompt cancellation followed by a normal audio request. The `gemma4` family
  checkpoints that carry a mel-feature `gemma4_audio` conformer tower (for example
  `mlx-community/gemma-4-e2b-it-4bit`) are covered by `Gemma4ConformerAudioRealModelRow586Tests`
  (`ORVLET_ENGINE_TEST_GEMMA4_AUDIO_MODEL`, plus `ORVLET_ENGINE_TEST_GEMMA4_CHAT_TEMPLATE` when the
  local folder lacks its `chat_template.jinja`) and the front end and plan by
  `Gemma4ConformerAudioRow586Tests` against transformers reference values.
- `Gemma4UnifiedAudioRealModelRow1205Tests` is the row 1205 variant (the same
  `ORVLET_ENGINE_TEST_GEMMA4_UNIFIED_MODEL` folder, APFS-cloned into a temporary models directory, then
  removed). It speaks with `say`, sends `input_audio` over the real HTTP route and requires: a grounded
  answer, a different answer for different audio (negative control), no grounded answer without audio,
  image plus audio, a 400 for audio plus video, and prompt cancellation followed by a successful
  request. No microphone is opened.
