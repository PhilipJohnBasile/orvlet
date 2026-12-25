# OmniVoice TTS, Qwen3-ForcedAligner-0.6B, and Cache-Aware Streaming Edge ASR

Ledger rows `#3275` (OmniVoice 600+ language Diffusion-LM TTS, native `Qwen3-ForcedAligner-0.6B` word timestamps, and optional Qwen3-ASR language hint) and `#3276` (sub-100ms cache-aware streaming edge ASR with Moonshine Streaming and NVIDIA Nemotron-3.5-ASR-Streaming-0.6B).

This specification extends `specs/local-speech-routes.md` and `specs/local-transcript-alignment.md` on the TypeScript local speech service layer (`packages/services/src/local-speech/`). All operations are strictly local-first: Orvlet never downloads model checkpoints or Python packages without explicit user action, never sends audio or transcripts over the network, and never fabricates speech or silently falls back to macOS system voices (`say`) or Apple Speech when a local checkpoint or dependency is absent.

## Ownership and boundaries

- **Single owner per capability**:
  - `packages/services/src/local-speech/omniVoiceRoute.ts` owns local `k2-fsa/OmniVoice` discovery, `#1271` consented voice-profile verification, deterministic synthesis invocation, and audio SHA-256 / RTF telemetry.
  - `packages/services/src/local-speech/qwenForcedAligner.ts` owns local `Qwen/Qwen3-ForcedAligner-0.6B` discovery, BCP-47 / ISO-639 language-hint validation, Qwen3-ASR TypeScript language-hint contract adaptation, word-level alignment validation, and deterministic JSON/SRT/VTT/TSV subtitle formatting.
  - `packages/services/src/local-speech/streamingEdgeAsr.ts` owns local discovery for `moonshine-streaming-{tiny,small,medium}` and `nemotron-3.5-asr-streaming-0.6b`, per-model chunk-latency validation (`80ms`–`1120ms`), and the stateful single-owner incremental PCM16 cache cursor.
- **Native engine boundary**: The HTTP server and engine validate optional Qwen3-ASR language tags. The native model passes the canonical language name into the assistant prompt prefix for each audio window. Empty hints preserve automatic detection. Unsupported tags return HTTP 400.
- **Offline isolation**: Discovery reads local directories asynchronously via `node:fs/promises` only and follows symlinks when checking weight shards (`stat`). Any local runner process inherits `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, and `HF_HUB_DISABLE_TELEMETRY=1`, strips outbound proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `http_proxy`, `https_proxy`, `all_proxy`, `NO_PROXY`, `no_proxy`) and `NODE_OPTIONS`, redirects `stdout` to `stderr` around model loading and inference so stray prints never corrupt stdout JSON/NDJSON, and enforces `sys.addaudithook` (`socket.connect`, `socket.getaddrinfo`) plus `socket.socket.connect`/`connect_ex` non-loopback refusal using `ipaddress` validation.

## OmniVoice Diffusion-LM TTS (`#3275`)

### Checkpoint discovery and metadata

- Upstream checkpoint: `k2-fsa/OmniVoice` (600+ languages, Diffusion-LM architecture `omnivoice_diffusion_lm`, Apache-2.0 code and CC-BY-NC pretrained weights, default 24 kHz WAV output).
- Discovery searches explicit `omniVoiceModelPath` first, then configured local model roots (`modelsDirectory`, `ORVLET_SPEECH_MODELS`, `orvletModelsDirectory`, `<dataRoot>/models`) for folder slugs `k2-fsa--omnivoice`, `omnivoice`, `k2-fsa-omnivoice`, and `mlx-community--omnivoice`.
- A ready OmniVoice checkpoint requires a non-empty valid `config.json` declaring OmniVoice metadata (empty `{}` is rejected), `model.safetensors`, and `audio_tokenizer/model.safetensors`, resolving symlinks when measuring shards.
- Discovery reports the upstream code and weight licenses and measures local checkpoint bytes for the memory-fit estimate.

### Consented voice-profile guardrails (`#1271`)

OmniVoice supports four explicit voice-conditioning modes:

1. `default` (zero-shot default speaker, no reference audio).
2. `voice-design` (text description up to 500 characters, no control characters, no reference recording).
3. `voice-profile` (reference cloning from a stored `#1271` profile ID `vp-<uuid>` under `<dataRoot>/voice-profiles/<id>/`).
4. `designed-voice` (reference conditioning from a stored `#1636` synthetic designed voice ID `dv-<uuid>` under `<dataRoot>/designed-voices/<id>/`).

Before starting any runtime or checking helper dependencies for `voice-profile` mode, `omniVoiceRoute.ts` verifies:

- `profileId` matches `vp-<uuid>` (never treated as a filesystem path).
- `profile.json` exists, has `format === "orvlet.voice-profile"`, matching `id`, and exact `consent.statement === VOICE_PROFILE_CONSENT_STATEMENT`.
- `reference.wav` exists and its SHA-256 matches `profile.reference.sha256`.

Any violation fails closed with `profile-missing`, `consent-missing`, or `reference-changed`. Raw arbitrary reference audio paths bypassing `#1271` profiles are refused. Combining `profileId` and `designedVoiceId` is refused.

### Deterministic invocation and missing-dependency refusal

The service launches the bundled offline MLX Audio worker (`orvlet_omni_speech.py` from `ORVLET_TRAIN_WORKER_DIR` or the dev-repo `packages/desktop/native/train-worker` fallback) in isolated mode (`-I`) with a bounded timeout after request and consent validation. Interpreter selection uses `ORVLET_SPEECH_PYTHON`, `ORVLET_AUDIO_PYTHON`, the managed add-on interpreter (`{dataRoot}/training/addon.json`), then `PATH`/system fallback (never preferring a developer Anaconda path over user or add-on configuration). Failures preserve exit status and sanitized stderr detail. Each call owns a temporary directory and releases it after completion, failure or cancellation. Alignment uses the supplied language or the processor default of English.

- Synthesis accepts `text` (1–2,000 trimmed chars), optional BCP-47 / ISO-639 `language` hint, optional `seed`, `temperature`, `numSteps`, and `deterministic` flag (`seed: 0`, `temperature: 0` when `deterministic: true` and unspecified).
- Missing or incomplete checkpoint fails with `model-missing`.
- Missing local runtime or helper dependency (no injected runner and no configured Python / OmniVoice package) fails with `missing-dependency` and lists the exact missing dependencies. Orvlet never returns synthetic placeholder audio and never falls back to macOS `say`.
- Successful synthesis decodes and validates the returned WAV bytes, computes `wavSha256` (hex SHA-256), `audioDurationSeconds` (PCM frame count / sample rate), `loadSeconds`, `elapsedSeconds`, `wallTimeSeconds`, and `realTimeFactor` (`elapsedSeconds / audioDurationSeconds`).

## Qwen3-ForcedAligner-0.6B and Qwen3-ASR language hint (`#3275`)

### Checkpoint discovery

- Upstream checkpoint: `Qwen/Qwen3-ForcedAligner-0.6B` (Apache-2.0 license, architecture `qwen3_forced_aligner`).
- Discovery searches explicit `qwenForcedAlignerModelPath` first, then configured local model roots for folder slugs `qwen--qwen3-forcedaligner-0.6b`, `qwen3-forcedaligner-0.6b`, and `mlx-community--qwen3-forcedaligner-0.6b`.
- The upstream qwen3_asr configuration identifies an alignment thinker, timestamp token and segment size, and non-empty `support_languages` (missing or empty `support_languages` is rejected in discovery and fails cleanly without `KeyError` in the worker). Require local weights, `vocab.json`, and `merges.txt`, following symlinked shards via `stat`.

### Language-hint validation and Qwen3-ASR contract

- Optional `language` hints are validated as strict BCP-47 / ISO-639 tags (primary language subtag of 2–3 ASCII letters with optional script, region, and variant subtags), normalized to canonical BCP-47 casing (for example `en-US`, `zh-Hans`, `ja`, `yue`), and mapped to Qwen3 multilingual language identifiers where supported.
- Malformed or control-character tags fail closed with `invalid-language-hint`.
- The TypeScript contract reports native support for accepted hints.

### Native alignment contract and exports

- Input bounds match `specs/local-transcript-alignment.md`: audio 1 byte–25 MiB, transcript 1–2,048 supplied words within 65,536 UTF-8 bytes.
- Missing checkpoint returns `model-missing` with `fallbackUsed: false`; missing runner/dependency returns `missing-dependency` with `fallbackUsed: false`. Apple Speech is never invoked as a fallback.
- Returned word timings must preserve every supplied word in exact order, have finite non-negative `startSeconds < endSeconds <= durationSeconds` (or paired `null` timings for unmatched words), and remain monotonically non-decreasing in both `startSeconds` and `endSeconds`.
- Deterministic formatters produce:
  - **JSON**: canonical schema containing `model`, `backend: "qwen3-forced-aligner-0.6b"`, `fallbackUsed: false`, `text`, `duration`, `language`, optional `languageHint`, `words`, and `mismatches`.
  - **SRT**: 1-based cue indices, `HH:MM:SS,mmm --> HH:MM:SS,mmm`, single-line word text, trailing newline.
  - **VTT**: `WEBVTT\n\n` header, `HH:MM:SS.mmm --> HH:MM:SS.mmm`, single-line word text, trailing newline.
  - **TSV**: `index\tword\tstart_seconds\tend_seconds\n` header followed by tab-separated rows with TSV quoting when needed, trailing newline.
- SRT, VTT, and TSV exports fail closed (`unmatched-word-export-refused`) if any word lacks a valid timing; no timestamp is interpolated or fabricated.

## Cache-Aware Streaming Edge ASR (`#3276`)

### Supported checkpoints and chunk-latency bounds

| Model ID | Upstream repository | Architecture | Supported `chunkLatencyMs` steps | Default latency | License |
| --- | --- | --- | --- | --- | --- |
| `moonshine-streaming-tiny` | `moonshine-ai/moonshine-streaming-tiny` | `moonshine_streaming` | `80, 160, 240, 320, 480, 640, 800, 960, 1120` | `80` ms | MIT (check on-disk `LICENSE`) |
| `moonshine-streaming-small` | `moonshine-ai/moonshine-streaming-small` | `moonshine_streaming` | `80, 160, 240, 320, 480, 640, 800, 960, 1120` | `80` ms | MIT (check on-disk `LICENSE`) |
| `moonshine-streaming-medium` | `moonshine-ai/moonshine-streaming-medium` | `moonshine_streaming` | `80, 160, 240, 320, 480, 640, 800, 960, 1120` | `160` ms | MIT (check on-disk `LICENSE`) |
| `nemotron-3.5-asr-streaming-0.6b` | `nvidia/nemotron-3.5-asr-streaming-0.6b` | `nemotron_fastconformer_cache_aware` (`nemotron3_5_asr`) | `80, 160, 320, 560, 1120` | `160` ms | OpenMDW-1.1 (check on-disk `LICENSE` / `README.md`) |

- Any `chunkLatencyMs` outside `80..1120` or not in the chosen model's supported step list fails closed with `invalid-chunk-latency`.
- Audio input format is fixed at 16 kHz mono signed 16-bit little-endian PCM (`32,000` bytes/s). Odd-byte PCM frames are rejected (`invalid-pcm-frame`).
- When a checkpoint folder holds multiple weight representations side-by-side (such as `.safetensors`, `.nemo`, and `.gguf` in `nvidia/nemotron-3.5-asr-streaming-0.6b`), discovery rejects empty `{}` `config.json` / validates architecture metadata, follows symlinked shards (`stat`), and prices only the selected representation's weight files (preferring `safetensors`, then `nemo`, then `gguf`, or an explicit `representation` option) plus non-weight config/tokenizer metadata rather than summing duplicate representations together.

### Stateful incremental cache-aware streaming invariants

- One session (`StreamingEdgeAsrSession`) owns the monotonic `cacheCursorSamples` (initialized to `0`), pending byte buffer, serialized async operation queue, opaque engine `cacheState`, and telemetry.
- `feedPcm16`, `flushAndFinalize`, and `cancel` are strictly serialized through the session's async chain so concurrent calls never interleave or race on `pending`, `cacheCursorSamples`, or `cacheState`.
- Incoming PCM16 bytes are appended to the session tail buffer and dispatched strictly in non-overlapping forward chunks of `chunkSamples = Math.round((chunkLatencyMs / 1000) * 16_000)` samples (`chunkSamples * 2` bytes).
- Every call to `engine.step(request)` receives ONLY the newly arrived PCM slice `[startSample, endSample)` where `startSample === previousEndSample`, together with the updated opaque `cacheState` from the previous step.
- `cacheCursorSamples`, `sequence`, and `dispatchedSpans` advance ONLY after `await engine.step(...)` resolves successfully. If `engine.step` fails or throws, the cursor and spans do not advance past the last committed step, the session transitions to a failed/closed state, `engine.dispose?.(cacheState)` is invoked best-effort, and subsequent `feedPcm16` / `flushAndFinalize` calls reject rather than silently dropping audio.
- `flushAndFinalize()` dispatches any remaining partial tail slice starting strictly at `cacheCursorSamples` with `isFinal: true`, closes the session, and releases the engine cache.
- Session telemetry records `firstAudioFedAtMs`, `firstPartialAtMs`, `timeToFirstPartialMs`, `dispatchedSpans`, `chunkCount`, `totalSubmittedBytes`, `cacheCursorSamples`, and backend-reported incremental counters aggregated from `engine.step(...)`: `reprocessedBytes`, `processedSamples`, and `cacheFramesReused` (defaulting to `0`, `endSample - startSample`, and `0` when an adapter omits them). Nemotron-3.5 maintains stateful RNNT encoder/decoder caches with `reprocessedBytes = 0`. Moonshine Streaming (`moonshine_streaming`) honors `chunkLatencyMs` step chunking, evicts already-committed samples from `audio_buffer` once past its sliding-window receptive field, caches frozen encoder cross-attention key/value projections incrementally within a bounded decoder window without cloning unbounded hidden states (`full_hidden.clone()`), and reports exact `reprocessedBytes` (the bounded sliding-window overlap bytes re-entered into its non-KV-cached sliding-window encoder, or `0` while waiting for `chunkLatencyMs`) honestly.
- Production execution defaults to a persistent offline stdio JSON-lines Python worker (`packages/desktop/native/train-worker/orvlet_streaming_asr.py`, packaged as `train-worker/orvlet_streaming_asr.py`) spawned in its own POSIX process group (`detached: true`, killing the entire process group immediately on timeout, abort, or close) and inheriting `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1` whenever a local Python interpreter is configured (`options.pythonPath`, `ORVLET_STREAMING_ASR_PYTHON`, `ORVLET_AUDIO_PYTHON`, or `{dataRoot}/training/addon.json`) and `options.engine` is not injected or `null`. Model weights load once at session `init`, and encoder/decoder caches persist across steps.
- Missing local checkpoint fails with `model-missing`; missing engine/runtime fails with `missing-dependency`. No network requests and no silent fallback to batch or system transcription occur.

### Opt-in CPU Int4 Nemotron Streaming ASR (`arXiv:2604.14493`, AX-12b)

When an Apple Silicon Mac is actively serving a large LLM on GPU/MPS, `packages/services/src/local-speech/nemotronCpuInt4Asr.ts` and `packages/services/src/local-speech/orvlet_nemotron_cpu_int4_asr.py` provide an explicit opt-in `devicePolicy: "cpu-int4"` execution mode for `nemotron-3.5-asr-streaming-0.6b`:

- **Zero GPU/Metal residency**: the worker process launches via `python3 -I` with `CUDA_VISIBLE_DEVICES=""`, `PYTORCH_ENABLE_MPS_FALLBACK=0`, and `ORVLET_DISABLE_MPS=1`, binds all PyTorch tensors strictly to `torch.device("cpu")`, and reports honest telemetry `device: "cpu-int4"`, `gpuMemoryBytes: 0`, and process `peakRssBytes`.
- **Symmetric group-32 int4 weight packing**: 2-D linear projection weights are packed into signed `[-7, 7]` 4-bit nibbles (2 weights per `uint8` byte, offset `+8`) with one `float16` scale per 32-weight group (`18` bytes per `32` weights vs `64` bytes in FP16 = `3.56x >= 3.5x` memory reduction) and bounded reconstruction error.
- **Incremental ring state & zero audio reprocessing**: incoming 16 kHz mono PCM16 frames enter a bounded ring buffer and advance encoder/decoder caches monotonically with `reprocessedBytes: 0`.
- **Strict offline isolation**: strips proxy variables and `NODE_OPTIONS`, enforces `HF_HUB_OFFLINE=1` / `TRANSFORMERS_OFFLINE=1`, redirects stdout to stderr around model work, and blocks non-loopback `socket.connect` and `socket.getaddrinfo` via `sys.addaudithook` and `ipaddress` validation.

## Verification

- Offline unit and integration tests in `packages/services/test/omniVoiceAndAligner.row3275.test.ts`, `packages/services/test/streamingEdgeAsr.row3276.test.ts`, `packages/services/test/nemotronCpuInt4Asr.test.ts`, and `tests/nemotron_cpu_int4_asr_test.py` verify:
  - OmniVoice checkpoint discovery, license/memory-fit metadata, `#1271` consent enforcement (valid profile accepted; missing consent, tampered WAV SHA-256, unknown ID, or raw unconsented path refused before invocation), honest `model-missing` / `missing-dependency` refusals, and deterministic WAV SHA-256 + RTF telemetry.
  - Qwen3-ForcedAligner-0.6B checkpoint discovery, BCP-47 / ISO-639 language-hint validation and propagation (plus Qwen3-ASR contract adapter behavior), strict non-fallback refusal when checkpoint/runtime is missing, monotonic word validation, fail-closed unmatched-word export refusal, and exact JSON/SRT/VTT/TSV formatting.
  - Streaming Edge ASR (`moonshine-streaming-{tiny,small,medium}` and `nemotron-3.5-asr-streaming-0.6b`) discovery, `chunkLatencyMs` step validation (`80..1120`), an injected 16 kHz PCM16 stream test proving strictly forward incremental cache cursor progression with zero reprocessed prior PCM bytes on the wire and measured time-to-first-partial latency, and a hermetic worker subprocess test exercising `orvlet_streaming_asr.py` over stdio NDJSON (`init`/`step`/`finalize`), offline socket refusal, stdout->stderr isolation, bounded Moonshine windowing, and process-group kill on abort/timeout.
  - CPU Int4 Nemotron Streaming ASR (`nemotronCpuInt4Asr.test.ts` and `tests/nemotron_cpu_int4_asr_test.py`): verifies `devicePolicy: "cpu-int4"` opt-in enforcement, zero MPS/GPU device usage (`device: "cpu-int4"`, `gpuMemoryBytes: 0`), symmetric group-32 int4 weight packing reduction (`>= 3.5x` vs FP16) with bounded reconstruction error, incremental streaming ring-buffer chunking (`reprocessedBytes: 0`), peak RSS reporting, and `sys.addaudithook` network refusal under `python3 -I`.
- Real downloaded checkpoints (`k2-fsa/OmniVoice`, `Qwen/Qwen3-ForcedAligner-0.6B`, `moonshine-ai/moonshine-streaming-*`, `nvidia/nemotron-3.5-asr-streaming-0.6b`) and live Apple Silicon RTF / `<200ms` real-model TTFP latency remain separate hardware-gated acceptance checks when checkpoints are placed locally on disk.
