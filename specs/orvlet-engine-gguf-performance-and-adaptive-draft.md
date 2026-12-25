# Orvlet Engine: GGUF performance controls and adaptive draft length

Status: implemented on `claude/bionic-gguf-perf` (items 7 and 8 of
`docs/research/bionic-feature-opportunities.md`). Built from that document's behaviour summary
only; no third-party application code, help text or option wording was read or reused.

Related: `orvlet-engine-runtime-parity.md` ("Flash attention", "Draft models", "Load options on
Local models", "Benchmark"), `orvlet-engine.md` ("Memory budget"),
`orvlet-engine-draft-depth-autotuning-v153-row-1347.md`, `orvlet-engine-parallel-multidraft.md`.

## 1. GGUF performance controls

### Settings

Four load settings, accepted by control `load`, presets (per-model defaults and aliases), the Local
models **Load options**, the Host `load` request and `orvlet-engine bench`. They apply to GGUF
models, except that an MLX text model of the Qwen3 or Llama family also accepts `gpuLayers` as a
per-layer CPU/Metal compute placement with the same "last N layers on Metal" meaning
([row 1194](orvlet-engine-safetensors-loading-v153-row-1194.md), "Per-layer placement"). Any other
non-default value on an MLX load, or `gpuLayers` on another MLX architecture, is refused with
`unavailable_capability` and a reason (MLX keeps every weight in Metal-visible memory and runs no
CPU worker threads).

| Setting | Values | Absent means |
|---|---|---|
| `gpuLayers` | integer 0–1024: the model's repeating (decoder) layers whose weights live in, and run on, Metal | every layer plus the output layer on Metal (the behaviour before this change) |
| `cpuThreads` | integer from 1 to this Mac's physical core count (`hw.physicalcpu`) | `min(8, logical cores)` (unchanged default) |
| `mmap` | `auto`, `on`, `off` | `auto` |
| `mlock` | boolean | `false` |

- **`gpuLayers`.** A value at or above the model's block count (GGUF `<arch>.block_count`) means all
  layers. `0` keeps every weight in CPU memory; the CPU backend then runs those layers (llama.cpp may
  still offload large batched operations to Metal). For `1 … blockCount-1`, the last `gpuLayers`
  repeating layers and the output layer go to Metal and the earlier ones stay on the CPU. llama.cpp
  counts the output layer as one offloaded layer, so the bridge passes `n_gpu_layers = N + 1` for
  `N ≥ 1`, `0` for `0` and `-1` for all. The input embedding stays on the CPU in every case
  (llama.cpp's own placement). Partial offload is what makes a model larger than Metal's working set
  loadable at all; it is slower than full offload.
- **`cpuThreads`.** Sets `n_threads` and `n_threads_batch` of every llama.cpp context the model
  creates: the one-at-a-time context, the batched context, a restored prompt-cache slot and the
  system-one context. It matters mostly with partial offload.
- **`mmap` and `mlock`.** Map to llama.cpp's `load_mode`:

  | mmap | mlock | load_mode |
  |---|---|---|
  | auto | off | `AUTO` (memory-map when the device supports it) |
  | on | off | `MMAP` |
  | off | off | `NONE` (read the weights into allocated buffers) |
  | auto or on | on | `MMAP_MLOCK` |
  | off | on | `MLOCK` |

  `mlock` asks macOS to keep the weights resident. When the process's locked-memory limit refuses
  it, llama.cpp logs a warning and the load continues unlocked; the engine reports the setting as
  requested, not as a guarantee.
- The same-model fast path keeps a loaded GGUF only when all four settings (with context, slots and
  flash attention) are unchanged; any change reloads it.
- Embedding encoders (`lab_gguf_encoder_load`) and speech decoders keep full offload and the default
  threads; these settings are chat-model load settings.

### Memory admission (governor pricing)

- `NativeMemoryEstimate` gains `hostBytes`: memory the request needs in RAM but not in Metal's
  working set. `total()` (the Metal-side amount) is unchanged.
- The governor admits a reservation when (a) its Metal-side amount fits the existing budget
  (`min(physical − headroom, recommendedMaxWorkingSetSize, configured wired limit)`) less the other
  reservations' Metal-side amounts, (b) its Metal-side plus host amount fits physical memory less
  headroom, less every reservation's Metal and host amounts, and (c) both fit what macOS can hand
  out now without swapping. With no host bytes anywhere, (b) is implied by (a), so every existing
  reservation is admitted exactly as before.
- A GGUF load splits its weights by layer: `gpu = weights × min(N, blockCount) / blockCount` and
  `host = weights − gpu` (all on Metal without `gpuLayers`). The split is an estimate from the
  layer count; the output and input layers roughly cancel. The load's transient read reservation
  is split the same way. Key/value cache and per-turn reservations stay Metal-priced (conservative:
  llama.cpp places a CPU layer's cache in host memory).
- `status.memory.reservedHostBytes` reports the host-side reservations.

### Reporting

- `status.model`: `gpuLayers` (the request, absent for all), `offloadedLayers` and `layerCount`
  (repeating layers on Metal and in the model, read from llama.cpp after the load), `cpuThreads`
  (the effective count), `mmap` and `mlock` (as requested).
- The benchmark receipt's `model` names `gpuLayers`, `cpuThreads`, `mmap` and `mlock`, so two
  receipts compare the settings. `orvlet-engine bench` accepts `--gpu-layers N|max`,
  `--cpu-threads N`, `--mmap auto|on|off` and `--mlock`.

## 2. Adaptive draft length (MLX draft models)

### Settings

Two load settings next to `draftModel` and `draftTokens` (control `load`, presets, Load options,
Host `load`), both requiring a `draftModel`:

- `draftMinContinueProbability`: 0.01–0.99. Absent means off: the draft proposes a fixed number of
  tokens per round, as before.
- `draftMinTokens`: 0–8, default 1. Must not exceed `draftTokens` when that is set.

`draftTokens` (or the row-1347 autotuned depth when it is absent) is the maximum draft length.

### Behaviour

With the cut-off on, each speculative round:

1. The draft model computes its next-token distribution (softmax of its processed logits) and takes
   its greedy token. While fewer than `draftMinTokens` tokens are proposed it always continues.
   After that, a token whose probability is below `draftMinContinueProbability` is not proposed and
   the round's draft ends. It also ends at the maximum length or the request's remaining output.
2. The loaded model verifies the proposed tokens (plus the previous round's correction token) in one
   forward. Tokens are accepted while they equal the loaded model's greedy token; the first mismatch,
   or the bonus token after a fully accepted draft, is emitted from the loaded model.
3. An empty draft (allowed with `draftMinTokens: 0`) makes the round a plain decode step of the
   loaded model: no verification forward is spent on a draft the draft model itself doubts.
4. Both caches are trimmed to the accepted prefix; a fully accepted draft feeds its last token to the
   draft model, as the fixed-length path does.

Output equals the loaded model's own greedy output: at temperature 0 the text is the same as without
a draft, with or without the cut-off. The cut-off changes only how much work a round spends.

### Scope

- The adaptive iterator (`NativeAdaptiveDraftIterator`) is used for draft requests that are greedy
  (temperature 0, no top-p/top-k/min-p, no penalties: the predicate the parallel candidate path
  uses), whose prompt is cacheable text, and whose caches are trimmable. It takes precedence over
  the parallel two-candidate path: a draft loaded with a cut-off admits no candidate row, so its
  requests keep prompt reuse. Other draft requests keep the fixed-length iterator, unchanged.
- The request's logit processor chain runs on every draft and verification step, as on the parallel
  path; for the eligible requests that chain is the power policy's decode pacing only.
- The draft compatibility check is unchanged and stays strict: both MLX text models, different
  weights, equal `tokenizer.json` model vocabulary and added tokens (not merely equal vocabulary
  size), and a 16-bit cache.
- Native MTP and GGUF are not affected.

### Reporting

- `status.model.draftMinContinueProbability` and `draftMinTokens` name the settings;
  `status.model.draftMeanTokens` is the mean number of draft tokens proposed per speculative round
  since the draft was loaded (all draft paths; an empty adaptive draft counts as a round of zero; the
  parallel path counts both candidate rows).
- The per-request log line and `draftUsage` keep their counts.

## Verification

- Unit: setting validation in loads, presets and `bench`; the governor's host pricing (Metal-side
  versus host admission); the layer split; the adaptive cut-off decision.
- Real models (no downloads, read-only Hugging Face cache links, test processes without network
  access except loopback, with 127.0.0.1:11434 denied):
  `bartowski/Llama-3.2-1B-Instruct-GGUF` loads with full, partial and zero offload, with `mmap` off
  and `mlock` on, answers, and is benchmarked; the status reports the offloaded layers.
  `mlx-community/Qwen3-8B-4bit` with the `mlx-community/Qwen3-0.6B-4bit` draft produces the same
  temperature-0 text with and without the cut-off, and benchmarks report the mean draft length.
  Results are recorded in `docs/parity-workstreams/receipts/bionic-gguf-perf/`.

### Observed on 2026-10-06 (Apple M5 Max, 128 GB, macOS 27.0.1, release build, shared machine)

`orvlet-engine bench`, 512-token prompt, 128 output tokens, temperature 0, medians of 5 runs; other
work kept the load average between 11 and 20, so differences under about 15% are noise.

- Llama 3.2 1B Q4_K_M: all 16 layers on Metal 312 generation tok/s and 7,126 prompt tok/s; 8 layers
  93 and 764; none 115 and 527. Qwen3.5 4B (33 layers): all 90 and 1,528; 16 layers 42 and 158;
  none 30 and 117. Memory mapping off and memory locking showed no consistent speed difference
  (release and debug runs disagree in direction). Partial offload is for fitting a model, not for
  speed.
- Qwen3-8B-4bit with the Qwen3-0.6B-4bit draft, at most 6 draft tokens. Summarize (prose): fixed
  length 31 generation tok/s on the parallel path and 39 single-row; cut-off 0.6 52; cut-off 0.9 60;
  cut-off 0.9 with minimum 0 68 (0.67 tokens per round); no draft 87. Copy: fixed 85 parallel and 117
  single-row; cut-off 0.6 138; cut-off 0.9 119; no draft 93. The cut-off removes most of the cost of
  drafting on prose and keeps its gain on predictable text; on this pair and machine, plain decoding
  still beats any drafting on prose.

## Combined runtime integration

The engine remains the owner of load admission, residency and generation. GGUF performance
controls coexist with per-slot residency and parallel serving settings. MLX draft admission
requires a non-Harmony model and a fixed draft length; adaptive draft cut-off never admits
a parallel candidate row. Load options present both serving and GGUF controls, and explain
unsupported settings without silently changing the selected model.
