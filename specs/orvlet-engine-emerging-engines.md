# Emerging inference engines: comparison matrix and adoption (2026-10-24)

Owner direction (2026-10-24): "Test and optimize emerging engine related." This document defines
how the Orvlet Engine is compared with emerging local inference engines and techniques on Apple
Silicon, and how a technique that wins is adopted. It complements the popular-model matrix in
`specs/orvlet-engine-performance-qualification.md` (same harness, same prompts). The matrix is a
measurement. It changes no product default by itself; adopted techniques are specified in their
own feature specs before the behaviour changes.

## Scope

Engines: oMLX, Rapid-MLX, mlx-serve, vLLM Metal, uzu (Mirai), BaseRT, lithos-metal, DeepInfer,
TensorFold, exo, MLC LLM, Lemon MLX Engine, mistral.rs, Candle, the newest llama.cpp release,
mlx-lm, and Apple Foundation Models / Core ML. Techniques: speculative decoding (draft model, MTP,
EAGLE-3 and EAGLE-4 style drafting, DFlash, DSpark, prompt lookup), megakernels, NVFP4/MXFP4, KV
quantization, prompt-cache reuse, paged attention and expert offload/streaming.

## Installation rules

- Only pinned public releases that run without an account. Each archive or wheel is downloaded
  into its own directory under the coordinator scratch prefix
  and verified against the SHA-256 the
  release publishes; Python engines get their own uv virtual environment. Nothing is installed
  globally, no installer script or app is run, and no dependency of Orvlet is changed.
- Every third-party server runs with an isolated `HOME`, `HF_HUB_OFFLINE=1`, `DO_NOT_TRACK=1`
  (and the engine's own telemetry switch where one exists), bound to `127.0.0.1`, under a macOS
  sandbox profile that denies every outbound network connection except loopback. An engine that
  needs a network download at serve time (an "installed on first use" component, a hub model id)
  is recorded as not runnable offline instead of being let through.
- Engines are only measured. Licence status decides reuse: Apache-2.0, MIT and BSD code may be
  reused with its notices; GPL, AGPL, non-commercial, source-available, proprietary or
  unlicensed projects are used for ideas only, implemented clean room. EAGLE-4 follows the owner
  decision in `specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md`: public paper ideas
  only, never its code, weights or packages.

## Measurement

- `packages/desktop/native/orvlet-engine/bench/perf-matrix.mjs` measures one runtime on one model
  per invocation. Its `openai` runtime starts any OpenAI-compatible server from a JSON argument
  vector (`{port}` is a free loopback port), waits for a readiness path, and can take the served
  model id from `/v1/models` (`--served-model auto`). The batch phase restarts the server with
  `--parallel-arg` when the engine has a concurrency flag. Each request records the server's
  `usage.speculative_decoding` and `completion_tokens_details` when present.
- Cells use the popular-model matrix settings: about 512, 4K and 32K-token prompts with a nonce
  first, temperature 0, 128 output tokens, thinking off, one warm-up and three measured runs per
  size, a four-request concurrent batch, peak footprint of the runtime's process tree.
- Shared models: a small dense model (Qwen3-1.7B, MLX 4-bit and GGUF Q8_0), a mid dense model
  (Qwen3-8B, MLX 4-bit and GGUF Q4_K_M, the files the popular-model matrix uses) and an MoE
  (OLMoE-1B-7B-0125-Instruct, MLX 4-bit). Engines that need their own converted format are
  measured on their conversion of the same checkpoint and the conversion is recorded.
- `bench/spec-matrix.mjs` measures speculative decoding: one target, one drafting configuration,
  three greedy workloads (prose story, new code, a rename-and-return-the-file rewrite), 256 output
  tokens, one warm-up and three measured runs. Plain decoding of the same target is its own cell,
  so speed-up is a ratio of medians and greedy parity compares output hashes between cells.
- `docs/parity-workstreams/receipts/engine-emerging-20261024/cell.sh` is the per-engine launcher
  (sandbox profile, flags) used for every cell. Cells run one at a time with a
  hard timeout and free-disk guard; a cell that fails or is refused is recorded with its reason.

## Adoption

For each technique where an emerging engine beats the Orvlet Engine on the same weights, the
receipt carries a short design. A technique is implemented only after its feature spec is
updated, with greedy parity against the unchanged path and before/after numbers from the same
harness. Dependency bumps (MLX, mlx-swift, mlx-swift-lm, llama.cpp) are proposed with measured
upside and are not made without owner approval.

## Adopted: 2048-token default prefill chunk

An MLX text load (and media-free paired-text turns routed through a multimodal checkpoint's text container) that names no `prefillChunk` uses 2048 tokens (`NativeMLXEngine.defaultTextPrefillChunk`),
the largest chunk memory-priced admission allows and mlx-lm's own default, instead of MLX Swift's 512.
During multi-chunk prefills (`>= 2048` prompt tokens), `NativePromptBoundary.prepare` temporarily raises `KVCacheSimple.step` to the 256-aligned prompt token count and restores the original `step` via `defer` once prefill finishes, eliminating quadratic `O(T^2)` 256-row buffer reallocations and copies without increasing post-prefill decode growth increments.
Measured on the same Qwen3-1.7B 4-bit weights, same binary, one load option apart (M5 Max, 4 runs
per size after a warm-up): prefill at 4K 10.8k to 11.9k tok/s (+11%) and at 27K 4.7k to 6.6k tok/s
(+40%); decode is unchanged. mlx-serve reaches 13.9k and 4.6k on the same model and mlx-lm 5.9k and
3.0k, so the default closes most of the gap at 4K. Vision loads and loads that stream routed experts
from SSD keep the library default. Admission still lowers the chunk when a turn does not fit, and an
explicit `prefillChunk` (32 to 2048) or preset value wins. The Qwen3-8B, OLMoE and Qwen3.5 hybrid
confirmations queued for this change did not get a lane slot (see the receipt), so the default is
qualified on Qwen3-1.7B only; `prefillChunk` stays available to override it.

## Measured 2026-10-30: DSpark and streamed prefill groups

Two cells from this row's list were measured on local weights; both receipts are under
`docs/parity-workstreams/receipts/w31-20261030/`.

- **DSpark** (the row's "DFlash/DSpark" cell), real pair `Qwen3-8B-DSpark` +
  `mlx-community--Qwen3-8B-4bit`, 24 held-out prompts, greedy, 64 tokens: plain **76.94 tok/s**,
  DSpark **76.91 tok/s**, acceptance **0.5635** (643/1141), mean scheduled length 1.713. 24/24
  greedy answers identical. DSpark does not win at this length on this Mac, so no speed default is
  adopted; the route's value is exactness plus visible statistics (row 1583).
- **Layer-major prefill groups for streamed experts** (`n_ubatch = prefill_chunk`, row 2289): on a
  dense control (Qwen3-1.7B-Q8_0, 3102 tokens) the wider micro-batch is **1.676×** faster
  (1108 → 661 ms) with identical text; it is already the default for a streamed GGUF load. The
  streamed 8K byte cell cannot be run here: the 227 GB pack prefills at about **0.45 tok/s**
  (≈5.0 h for 8K), so the routed-byte reduction on real streamed experts remains unmeasured.

Still unrun from the matrix: the mid dense (Qwen3-8B) and MoE (OLMoE) engine cells, EAGLE-4-style
drafting, megakernels, KV quantization, and the BaseRT/lithos-metal/uzu/DeepInfer/TensorFold engines
(the first two still need conversions/downloads, DeepInfer is Linux/NVIDIA, TensorFold refuses
Qwen3). No parity is claimed from an unrun cell.

## Receipts

`docs/parity-workstreams/receipts/engine-emerging-20261024/`: `README.md` (matrix, findings,
ranked opportunities, licence notes), `research.json` (sources as of 2026-10-24), `installs.json`
(versions, SHA-256), and one JSON receipt per cell.

## Refresh run (row 1722, 2026-11-10)

The October comparator scratch (pinned third-party installs) no longer
exists, so this refresh runs the never-run Orvlet-side cells that need
only the engine and weights already on the models volume, through
`bench/spec-matrix.mjs` on the exclusive lane: mid-dense Qwen3-8B plain
vs a 0.6B draft model, Qwen3.5-4B MTP depth 1 and 3 vs plain, and an
OLMoE plain MoE cell — greedy parity by output hash, speed-up as a ratio
of medians, acceptance from the engine's own counters. Numbers from a
debug engine build are labelled as such and rank configurations; they
are not release timings. Third-party engine cells (mlx-serve, Rapid-MLX,
oMLX, llama.cpp at mid/MoE sizes) and EAGLE-4-style, megakernel and
KV-quantization cells still need their installs rebuilt; no adoption is
claimed from this refresh unless a cell wins with parity.
