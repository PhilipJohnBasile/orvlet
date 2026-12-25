# TensorFold techniques in Orvlet Engine and workbench (rows 1702, 1703, 1704, 1705, 1706)

Status: specified (2026-10-21; primary-source review in
`docs/parity-workstreams/receipts/tensorfold-comparator-20261021/`). Rows 1702, 1704 and 1705 were
re-specified on 2026-10-24 after the v531 audit: Recall is opt-in, engine-persisted and partitioned
by tokenizer; the kernel contract checks the engine's registered Metal kernels; `lora-merge` reads
and writes real checkpoint and PEFT adapter folders.

## Purpose

TensorFold (`ashhart/TensorFold`, reviewed at `v1.1.2` / `main`
`f8d254c5e0f9ab91eb325a2e7c28d2e5cb07c94d` and desktop prerelease `v1.0.0-beta.8`) is an Apache-2.0
native Zig inference engine for Apple Silicon Metal and NVIDIA CUDA with a companion macOS desktop
workbench in `app/`. Most of TensorFold's capabilities map to existing Orvlet rows (including row
1639 for Living Weights fact learning, row 1694 for control-token injection guards, row 1633 for
two-Mac tensor parallelism, rows 503/584/1584 for mixed-width `oQ` and NVFP4 quantization, and rows
504/542/1688-1690/1693 for MTP, DFlash and grammar-constrained speculation). Five distinct mechanisms
have no existing Orvlet row and directly improve Orvlet's local engine and desktop workbench:

1. **Row 1702.** Cross-request token-ID suffix recall cache (`--recall`, `GET/DELETE /v1/recall`) for
   lossless speculative copy drafting across requests and restarts, with adaptive band landing-rate
   gating.
2. **Row 1703.** Automatic reasoning token budget (`--thinking-budget`), answer-token reserve
   (`--thinking-reserve`) and 32-gram Wyhash verbatim reasoning loop guard (`--loop-guard`) that
   close an open `<think>` block with the template's closing tag and transition to the answer.
3. **Row 1704.** A five-gate GPU kernel contract harness (`orvlet-engine kernel-contract`) with
   float64 references, planted failing negative controls for every gate, and M1–M5 launch-limit
   verification.
4. **Row 1705.** Base-free PEFT LoRA folding directly into 4-bit MLX affine checkpoints on each
   group's existing scale/bias grid with Cholesky/GPTQ error propagation (`orvlet-engine lora-merge`)
   and a delta-retention / quantization-error verification report (`lora-merge-check`).
5. **Row 1706.** Chat-scoped physical phone control (Android ADB over USB or Android 11+ Wireless
   debugging, and iPhone via macOS iPhone Mirroring window pinning or a user-signed loopback/private
   WebDriverAgent runner) with a 15-minute / 40-action grant and a durable local-only conversation
   privacy lock.

## License boundary

TensorFold is Apache-2.0 from `0.6.0` (with pre-`0.6.0` MIT notices in `LICENSES/MIT.txt` and
`NOTICE`). Orvlet implements rows 1702–1706 natively in Swift (`packages/desktop/native/orvlet-engine`)
and TypeScript (`packages/shared`, `packages/services`, `packages/desktop`, `packages/ui`,
`apps/orvlet-cli`) from this specification. No TensorFold Zig or TypeScript source files are copied
verbatim.

## Row 1702: cross-request token-ID suffix recall cache for lossless speculative drafting

### Behavior

- Recall is opt-in. Without `--recall` (or the hello option `recall: true`) the engine creates no
  store, records nothing and `GET /v1/recall` answers `{"enabled": false, ...}`. The serve flags are
  `--recall`, `--recall-dir PATH` (absolute), `--recall-gib X` (0 < X <= 1024, default `0.0625`)
  and `--recall-read-only` (which also turns Recall on, drafting from an existing store without
  writing); the hello options are `recall`, `recallDirectory`, `recallGib` and `recallReadOnly`.
  `--recall-dir`/`--recall-gib` without Recall, a relative directory or an out-of-range cap refuse to
  start. Without `--recall-dir` the store lives in `{stateDirectory}/recall`; with neither, it is
  memory-only (reported as `persistent: false`).
- The store is partitioned by tokenizer. Each served model's tokenizer is fingerprinted (`identity`:
  SHA-256 over its `tokenizer.json`, `tokenizer.model`, `vocab.json`, `merges.txt` and
  `added_tokens.json`, which hold the vocabulary, merges and added tokens, plus the vocabulary size;
  without those files, over the decoded text of every token id) and the first model served with it
  is recorded as `firstServedModel`. A partition is the owner-only (`0700`) directory
  `{dir}/tokenizer-<first 16 hex of the digest>` with an `identity.json` (`0600`) and append-only
  chunk files `chunk-NNNNNNNN.bin` (`0600`, little-endian Int32 token ids, 1,048,576 ids = 4 MiB per
  chunk). A model with a different tokenizer uses its own partition and is never refused; a
  partition whose recorded identity differs from its tokenizer (or that cannot be read) is refused
  with a reason listed under `refusedPartitions`, and that model is then served without Recall.
  Partitions already on disk are attached when the engine starts. The vocabulary size in the
  fingerprint is the model's declared `vocab_size` (`config.json`, or its `text_config`) when present,
  so a tool-calling or structured-output request uses the same partition as a plain request on the
  same model.
- Each completed non-background request appends the uncached suffix of its prompt (the prefix a
  kept prompt cache covered is skipped only when the partition already holds it) and its reply
  token ids (the reply re-encoded from the emitted text) to its partition, skipping contiguous runs
  of 128 or more ids the partition already holds, pausing writes while the store's volume has less
  than 4 GiB free (counted as `pausedForDisk`), and removing the oldest chunk file while the
  partition exceeds `recallGib`.
- At the start of a request, when the prompt's trailing `L >= 16` token ids match a stored
  continuation, the engine prices the match by its band (`[16, 32, 64]`, exponentially weighted
  `landed`/`missed` counts with `0.95` decay and priors `0.75`, `2.0`, `4.5` landed and `0.5`
  missed): a copy of `n` tokens is proposed only when `1 + sum_{k=1..n} rate(band)^k` exceeds the
  stream's recent accepted tokens per round, or on a probe (`probeEvery` 32 lookups, doubling to
  1,024 when fewer than half the probe tokens land, back to 32 when at least half land). After a
  proposal that lands zero tokens, the stream stays quiet for 4 rounds.
- A proposal (the matched prompt tail followed by up to 512 stored ids) is handed to the prompt
  lookup verifier as an original-text prediction (`specs/orvlet-engine-prompt-lookup-v153.md`), so
  every proposed token is checked by the target with the same greedy rule as ordinary decoding and
  the output token ids equal Recall off or read-only. Requests that prompt lookup does not accept
  (sampled, thinking, constrained, media) are recorded but not drafted. The request's usage reports
  `speculative_decoding` counts.
- `GET /v1/recall` returns `enabled`, `readOnly`, `persistent`, `directory`, `recallGib`, totals
  (`bytesOnDisk`, `bytesInMemory`, `chunkCount`, `tokenCount`, `proposals`, `proposedTokens`,
  `acceptedTokens`, `pausedForDisk`), the most recently used partition's `tokenizerIdentity`,
  `bandRates` and `probeEvery`, every `partitions[]` entry and `refusedPartitions[]`.
  `DELETE /v1/recall` removes every partition's chunk files and resets in-memory state and counters
  (HTTP 409 in read-only mode; 200 with `enabled: false` when Recall is off).

### Acceptance

- Swift tests (`TensorFoldRows1702To1705Tests`): opt-in parsing and refusals; tokenizer partitions,
  identity mismatch refusal per partition, restart attachment; 0700/0600 modes; append-only chunks;
  deduplication of >= 128-id runs; GiB-cap eviction; free-disk pause; band pricing, probe backoff and
  reset, 4-round quiet window; read-only 409.
- Real engine run (`docs/parity-workstreams/receipts/1702-recall-engine-20261024/`): the engine
  binary serving two local MLX models with different tokenizers over loopback HTTP with Recall off,
  on, across a restart, read-only and after DELETE, with identical output text to Recall off and
  accepted Recall drafts recorded.

## Row 1703: reasoning token budget, answer-token reserve and verbatim reasoning loop guard

### Behavior

- Chat and Responses requests (and engine serve flags / load defaults) accept:
  - `thinking_budget` (`--thinking-budget N`, positive integer): maximum tokens permitted inside an
    open `<think>...</think>` reasoning block. When reasoning reaches `N` tokens without closing,
    the engine appends the template's closing reasoning sequence (e.g. `\n</think>\n\n`) and
    continues generation for the visible answer.
  - `thinking_reserve` (`--thinking-reserve N`, non-negative integer): when reasoning is enabled,
    allows up to `N` reasoning tokens in addition to `max_tokens` (bounded by the model's context
    window) so `max_tokens` is reserved for the post-`</think>` visible answer.
  - `loop_guard` (`--loop-guard`, boolean): while inside an open `<think>` block, monitors committed
    reasoning tokens for both short periodic token cycles (period 1 to 8 repeating >= 4 times) and
    long verbatim repeated passages using a 32-token Wyhash (`seed 0x6c6f6f70`) chained index that
    fires when a period `p >= 9` repeats verbatim for `max(p, 1024)` consecutive tokens. When
    triggered, the engine closes the `<think>` block with the template's closing tag so the model
    writes its answer instead of looping until `max_tokens`, and records
    `thinking_closed_by: "thinking_budget" | "loop_guard"` in usage/metadata.

### Acceptance

- Deterministic unit and engine HTTP tests proving: (1) a 32-token `thinking_budget` closes
  `<think>` at the budget and still emits the visible answer within `max_tokens`; (2)
  `thinking_reserve` gives the visible answer its full `max_tokens` budget after reasoning tokens;
  (3) `loop_guard` fires at the exact token where a `period >= 9` passage repeats for
  `max(p, 1024)` tokens (matching across single-token and windowed steps) as well as on short cycles,
  closes `<think>`, and never fires outside `<think>` or on non-repeating reasoning.

## Row 1704: five-gate GPU kernel contract harness with float64 references and planted controls

### Behavior

- `orvlet-engine kernel-contract [--json] [--tamper-control]` (and `orvlet kernel-contract`, which
  runs the engine executable) checks the engine's **registered** custom Metal kernels. A registered
  kernel is a `NativeRegisteredMetalKernel` value (name, input and output names, exact MSL body) from
  which the engine builds its `MLXFast.metalKernel`; the harness compiles the same body with the
  signature MLX's `metal_kernel` generates (template parameters, `constant` address space for inputs
  of fewer than 8 elements, attributes the body names, host-name instantiation) under MLX's default
  compile options (safe math), and launches it on raw `MTLBuffer`s through `dispatchThreads`, as MLX
  does. Every launch of a shape case is also run through the production MLX registration and must be
  bit-equal to the harness launch.
- Kernels under contract: `orvlet_naive_n05_add_rms_v1` (add + RMSNorm, f16 and bf16),
  `orvlet_naive_n05_rotary_blhd_v1` (rope, f16 and bf16), `orvlet_naive_n05_router_topk_v1` (sigmoid
  router top-k, f32) and `orvlet_jangh_h32_rows_v1` (32-point Hadamard rotation, f32).
- Output error bound for a float64 reference `want`: `|want| * u(out) + gamma(depth, u) * magnitude
  + depth * eta`, where `u` is the unit roundoff (half an ulp of 1) of the precision each step
  rounds to, `gamma(n) = n u / (1 - n u)`, `magnitude` the sum of the absolute values of the terms,
  and `eta` half the smallest subnormal spacing (gradual underflow). Index outputs must be equal.
- Gates:
  1. **nonFinite**: rows with `NaN`, `+Inf`, `-Inf` and both `+Inf` and `-Inf`; every output's IEEE
     class must equal the float64 reference that follows the kernel's operation order (or, for
     top-k, its declared rule: NaN scores are never selected, `+Inf` scores 1 and `-Inf` 0).
  2. **repeatAndGuard**: 5 runs on identical inputs, bitwise-identical outputs; every input buffer
     (including its guard bytes) unchanged; 64-byte `0xA5` canaries immediately before and after
     every output buffer intact (buffers are bound at a 256-byte offset inside a larger allocation,
     so stray GPU writes land in the canary); every bound buffer a distinct allocation (no approved
     aliases exist).
  3. **shapes**: each kernel's minimum, tile − step, tile, tile + step and maximum shape (rmsNorm
     D 128/896/1024/1152/4096; rope 64/192/256/320/8192 elements; top-k E 32/96/128/160/1024;
     Hadamard K 32/224/256/288/4096), within the bound and bit-equal to the production launch.
  4. **fp32Sums**, for kernels that accumulate: integer inputs whose partial sums reach about 2^20
     (rmsNorm: squares 1024^2 + 255 x 63^2; Hadamard: 2^20 + r with |r| <= 4000, cancelling to signed
     sums of r) meet the bound while CPU simulations of the same computation with an fp16 and a bf16
     accumulator each miss by at least 100x the bound. Element-wise or selection kernels (rope,
     top-k) are reported not applicable with the reason.
  5. **limits**: every launch's threads per threadgroup, per-dimension size, static threadgroup
     memory and SIMD width against the pipeline's `maxTotalThreadsPerThreadgroup` and
     `threadExecutionWidth` and the device's `maxThreadsPerThreadgroup` and
     `maxThreadgroupMemoryLength` (queried at run time), and against the M1 (Apple7), M2 (Apple8),
     M3/M4 (Apple9) and M5 (Apple10) limits of 1,024 threads, 32 KiB and SIMD width 32. A launch
     that fails gate 5 is never dispatched.
- Planted control kernels, each run through the same harness for its gate, must fail it: an `fmax`
  row maximum that drops NaN (gate 1), a kernel that writes one element past its output (gate 2), a
  row sum over whole 32-element tiles only (gate 3), a half-precision accumulator (gate 4) and a
  1,536-thread threadgroup launch (gate 5). `--tamper-control` replaces the gate 1 control by a
  correct NaN-propagating maximum, which must make the run fail.
- The command exits 1 when a registered kernel fails a gate or a control passes its gate, and prints
  a per-kernel, per-gate summary (or the JSON report with `--json`).

### Acceptance

- Swift tests (`TensorFoldRows1702To1705Tests`) running the harness on the GPU: all registered
  kernels pass, every control fails exactly its gate, the tampered control fails the run, and the
  generated signature follows MLX's conventions.
- `orvlet-engine kernel-contract --json` and `--tamper-control` runs on this Mac committed under
  `docs/parity-workstreams/receipts/1704-kernel-contract-20261024/`.

## Row 1705: base-free PEFT and GGUF LoRA fold into quantized MLX affine checkpoints with GPTQ error propagation, plus orthogonal rank concatenation

### Behavior

- `orvlet-engine lora-merge MODEL ADAPTER OUT [--damp X] [--calibration FILE | --no-calibration]`
  folds a LoRA adapter into a 4-bit MLX affine checkpoint folder (`config.json`, safetensors shards
  with `<module>.weight` uint32 words, `.scales` and `.biases`, group 32, 64 or 128) without the
  dense base or Python, writing a complete new model folder OUT. `orvlet lora-merge` runs the engine
  executable with the same arguments.
  - **Supported `ADAPTER` inputs**:
    - A PEFT LoRA adapter folder (`adapter_config.json`, `adapter_model.safetensors` with
      `base_model.model.<module>.lora_A.weight [r_m, in]` and `lora_B.weight [out, r_m]`, optionally
      `.default.` in the name), supporting arbitrary positive rank (including high-rank multi-agent
      super-adapters such as rank-96 `Qwen3.8-27B` super-adapters) and per-module `rank_pattern` and
      `alpha_pattern` overrides. Pattern lookup matches Hugging Face PEFT semantics: exact module
      name match first, then longest `.`-delimited suffix match against `rank_pattern` /
      `alpha_pattern` keys, falling back to global `r` and `lora_alpha`. Each module's rank is
      validated against `lora_A.dim(0) == r_m` and `lora_B.dim(1) == r_m`, and its scale is
      `scale_m = alpha_m / sqrt(r_m)` when `use_rslora` is true else `alpha_m / r_m`.
    - A direct `.gguf` LoRA adapter file (or a folder containing a single `*.gguf` LoRA file, or an
      imported adapter folder whose `.orvlet-adapter.json` names `weightFile` / `weightsFile`, with
      no `adapter_config.json` required), read through `CLabGGUF`'s `lab_gguf_reader_*` C API (metadata JSON, tensor descriptors, and float32
      dequantization via the pinned ggml row converters). The reader requires
      `general.type == "adapter"` and `adapter.type == "lora"`, reads `adapter.lora.alpha` (and
      optional per-tensor `adapter.lora.alpha.<tensor>` overrides; missing or zero alpha yields
      `scale_m = 1.0`, matching `llama.cpp`), and pairs `*.lora_a` (ggml fastest-first `[in, r_m]` ->
      MLX row-major `[r_m, in]`) with `*.lora_b` (ggml `[r_m, out]` -> MLX row-major `[out, r_m]`).
      GGUF tensor base names map to Hugging Face / MLX module names aligned with
      `EngineGGUFToMLXCommand` and pinned `llama.cpp` (`blk.N.attn_q` ->
      `model.layers.N.self_attn.q_proj`, `blk.N.attn_k` -> `self_attn.k_proj`, `blk.N.attn_v` ->
      `self_attn.v_proj`, `blk.N.attn_output` -> `self_attn.o_proj`, `blk.N.ffn_gate` ->
      `mlp.gate_proj`, `blk.N.ffn_up` -> `mlp.up_proj`, `blk.N.ffn_down` -> `mlp.down_proj`,
      `blk.N.ffn_gate_up` -> `mlp.gate_up_proj`, shared-expert `blk.N.ffn_*_shexp`, `output` ->
      `lm_head`, plus Qwen3.5/Qwen3.8 hybrid GatedDeltaNet / linear-attention projections
      `blk.N.attn_qkv` -> `linear_attn.in_proj_qkv` / `self_attn.qkv_proj`, `blk.N.attn_gate` ->
      `linear_attn.in_proj_z` / `self_attn.gate_proj`, `blk.N.ssm_out` -> `linear_attn.out_proj`,
      `blk.N.ssm_alpha` -> `linear_attn.in_proj_a`, `blk.N.ssm_beta` -> `linear_attn.in_proj_b`,
      `blk.N.ssm_ba` -> `linear_attn.in_proj_ba`, `blk.N.ssm_in` -> `linear_attn.in_proj_qkvz`, and
      `blk.N.ssm_dt` -> `linear_attn.dt_proj`). Checkpoint target matching resolves `model.` vs
      `language_model.model.` prefixes uniquely against the target checkpoint's `weight_map` and
      refuses ambiguous or duplicate targets.
  - The delta for each targeted module `m` is `scale_m * (B_m @ A_m)`.
  - For each targeted projection the existing words are dequantized to f32 on the existing
    `(scale, bias)` grid, the delta is added, and the columns are rounded in order onto their
    group's existing grid (codes 0...15), each column's error `e = (w[j] - q_dequant) / U[j, j]`
    carried to later columns along row `j` of `U`, the upper Cholesky factor with
    `Uᵀ U = (H + add I)⁻¹` computed in float64 with LAPACK (Accelerate `dpotrf`/`dpotri`), in lazy
    128-column blocks on the GPU (GPTQ, Frantar et al. 2022).
  - **H** is the projection's input second moment `E[x xᵀ]`, captured from the quantized MODEL itself
    on calibration text (`--calibration FILE`, blank-line-separated texts, or a built-in offline
    corpus of 12 short texts; prompts truncated to 256 tokens), by temporarily wrapping each target
    projection in the loaded model. `add = damp * mean(diag H)` (`--damp`, default 0.01); inputs that
    never fired get a unit diagonal. `--no-calibration` uses `H = I`, which is nearest rounding on
    the existing grid.
  - Scales, biases and every other tensor are copied unchanged; config, tokenizer and the other
    files are copied; `orvlet-lora-merge.json` records `adapterFormat` (`"peft"` or `"gguf"`),
    `hasRankPattern`, `hasAlphaPattern`, the adapter's SHA-256, rank, alpha, scale, mode, H source,
    changed codes and, per module, its rank, alpha, scale, and the H-weighted error `tr(E H Eᵀ)` of
    the fold and of nearest rounding.
  - Refused with a reason: a non-LoRA PEFT or GGUF adapter type, `fan_in_fan_out`, DoRA, trained
    biases, `modules_to_save`, embedding or magnitude factors (including `token_embd` in GGUF
    LoRAs), duplicate adapter modules for the same projection, a factor whose rank differs from its
    resolved module rank (or mismatched `lora_a`/`lora_b` rank in GGUF), a module that is not a
    4-bit affine projection of MODEL or whose shape differs, and an OUT (or `OUT.tmp`) that exists or
    is a symbolic link. OUT is written into the sibling `OUT.tmp` and renamed into place only when
    complete.
  - `--quantize --base DENSE` merges into the dense base checkpoint instead and quantizes each
    targeted projection fresh (MLX affine, MODEL's group size, 4 bits); other tensors come from MODEL.
- `orvlet-engine lora-merge-check MODEL ADAPTER OUT [--base DENSE] [--calibration FILE |
  --no-calibration]` (and `orvlet lora-merge-check`) accepts the same PEFT or `.gguf` `ADAPTER`
  inputs (including per-module `rank_pattern`/`alpha_pattern`), compares OUT with the exact dense
  reference `base + delta` (the dense `--base`, else the dequantized MODEL) and reports
  `changedCodes`, the per-module and median retained delta fraction
  `<OUT - MODEL, delta> / <delta, delta>` (`deltaRetentionMedian`), `pooledRmsError` against the
  reference and `pooledRmsErrorOfUnmergedBase` (MODEL against the same reference), and, with
  calibration (the default, same corpus and capture as the merge), the input-weighted error
  `tr(E H Eᵀ)` of OUT and of MODEL against the reference. `passed` requires a median retention above
  0.5 and OUT closer to the reference than MODEL, by the input-weighted error when calibration ran
  (the quantity the fold minimises; GPTQ moves weight-space error into directions the inputs do not
  use, so weight RMS can grow) and by weight RMS otherwise. It exits 1 when not passed.
- `orvlet-engine lora-concat OUT ADAPTER1 ADAPTER2 [ADAPTER3] [ADAPTER4] [--weights w1,w2,...]
  [--alpha A]` performs lossless orthogonal rank-concatenation of 2 to 4 LoRA adapters (PEFT folders
  or `.gguf` LoRA files/folders, supporting heterogeneous ranks, alphas, `use_rslora`,
  `rank_pattern`, and `alpha_pattern`) into a single standard PEFT LoRA folder `OUT`
  (`adapter_config.json`, `adapter_model.safetensors`, `orvlet-lora-concat.json`), staged atomically
  through `OUT.tmp` -> `OUT` and refusing existing/symlinked destinations or outputs inside inputs:
  - Takes the union of targeted modules across inputs (verifying identical `(out_dim, in_dim)` on
    every shared module). For each module `m`, `r_m = sum_{i targeting m} r_{i,m}`, global `r` is
    `max_m r_m` (emitting `rank_pattern` when module ranks differ), and `lora_alpha` is `A` (or
    `Double(r)` by default so `scale_out = 1.0` for uniform ranks).
  - For each contributing adapter `i` with weight `w_i` (default `1.0`) and module scale `s_{i,m}`,
    scales factors symmetrically by `g_i = sqrt(|c_i|)` with sign on `B_i` where
    `c_i = (w_i * s_{i,m}) / (lora_alpha / r_m)`, stacking `A` along axis 0 (`[r_m, in]`) and
    concatenating `B` along axis 1 (`[out, r_m]`) in float32 so
    `(lora_alpha / r_m) * (B_concat @ A_concat) == sum_i w_i * s_{i,m} * (B_i @ A_i)` to
    floating-point precision.
  - Emits a pairwise subspace orthogonality report in stdout JSON and `orvlet-lora-concat.json`: for
    every adapter pair `(i, j)` across their shared modules, reports `sharedModules`, mean and max
    absolute Frobenius delta cosine similarity `|<ΔW_i, ΔW_j>_F| / (||ΔW_i||_F ||ΔW_j||_F)`
    (computed via `r_i × r_j` Gram products without materializing dense deltas), plus column-space
    (`B_i` vs `B_j`) and row-space (`A_i` vs `A_j`) principal-angle cosine similarities.

### Acceptance

- Swift tests (`TensorFoldRows1702To1705Tests` and super-adapter unit suites): the LAPACK factor
  equals the reference Swift factor and satisfies `(H + add I) UᵀU = I`; pack/unpack/dequantize match
  MLX's 4-bit layout; with `H = I` the fold equals nearest rounding and with a correlated `H` its
  H-weighted error is lower; an end-to-end fold and `--quantize` merge of a PEFT folder into a
  checkpoint folder pass the check; `rank_pattern` / `alpha_pattern` and rank-96 adapters (both
  `use_rslora: false` and `true`) fold accurately; direct `.gguf` LoRA inputs read via
  `lab_gguf_reader` transpose shapes accurately and fold into 4-bit MLX checkpoints; `lora-concat`
  concatenates heterogeneous 2–4 adapters with `< 1e-5` delta reconstruction error, reports accurate
  orthogonality cosines (near 0 for orthogonal, near 1 for collinear), and feeds directly into
  `lora-merge`; existing/symlinked output, duplicate modules, rank mismatch and `--quantize` without
  a base are refused.
- Real run (`docs/parity-workstreams/receipts/1705-lora-merge-real-20261024/`): a PEFT adapter from a
  local fine-tune of Qwen3-0.6B folded into `mlx-community/Qwen3-0.6B-4bit` and merged with
  `--quantize` from the bf16 base; both OUT folders load and generate in the Orvlet Engine; check
  reports recorded.

## Row 1706: chat-scoped physical phone control with durable local-only conversation lock

### Behavior

- A local chat can be granted bounded physical phone control (`Allow this chat`) through the Phone
  control service (`packages/shared/src/phone-control.ts`,
  `packages/services/src/phone-control/phoneControlService.ts`, and UI/CLI surfaces):
  - **Android adapter**: talks to a user-selected or detected `adb` binary over USB or Android 11+
    Wireless debugging (`adb pair` with one-time stdin code never persisted or logged, then
    `adb connect` on a numeric private IPv4 address; refuses legacy unauthenticated `adb tcpip`, LAN
    scans, public/DNS hosts, locked or unknown keyguard states, recognized password fields, and
    literal `%s` in typed text).
  - **iPhone adapter**: supports (a) macOS iPhone Mirroring window pinning (binding Apple's process
    and exact window ID, with no desktop or arbitrary-app fallback) and (b) a user-signed
    WebDriverAgent runner on `http://127.0.0.1:<port>` (via `iproxy`) or a numeric private IPv4
    address (refusing public/DNS URLs, embedded credentials, redirects, arbitrary paths, or a runner
    already owned by another session).
  - **Grant & durable local-only lock**: `Allow this chat` requires a local model on this Mac, a
    local conversation (not SSH/remote), and external web research off. Granting marks the
    conversation `phoneLocalOnly: true` durably across disconnects, forks and restarts: cloud model
    providers, external/CLI agent handoffs, web search/fetch, plugins, webhooks, cross-chat session
    search/retrieval and unencrypted tool-output spills are refused for any `phoneLocalOnly`
    conversation.
  - **Dispatch safety**: each grant expires after 15 minutes or 40 dispatched actions, pauses after 3
    consecutive unchanged screen observations, expires manual preview observations after 30 seconds,
    and re-reads and compares the screen observation (`sessionId`, `observationId`, foreground app,
    dimensions and control tree) immediately before and after every tap, swipe or text entry (allowing
    pixel drift only on explicit `home`/`back` navigation when foreground app, dimensions and
    normalized accessible controls still match). Screenshots stay in memory and never enter model
    messages or disk; tool outputs expose bounded accessible/OCR labels and bounds only.

### Acceptance

- Comprehensive unit and integration tests covering Android ADB USB/wireless pairing rules (`%s`
  rejection, locked/password screen refusal, stdin-only pairing code), iPhone Mirroring and
  WebDriverAgent URL/session guards, 15-minute / 40-action / 3-unchanged-step / 30-second-observation
  enforcement, pre-input observation re-read & pixel-drift rules, and durable `phoneLocalOnly`
  isolation across forks, restarts, cloud-model switches, web tools and cross-session search.

### Row 1706: product path

- **Owner.** The window's Local Host owns the phone-local lock and every grant: one
  `PhoneControlService` (`packages/services/src/phone-control/phoneControlHost.ts`) persisted to
  `{dataRoot}/phone-control/v1/conversations.json` (directory 0700, file 0600, atomic rename). Keys are
  `workspaceIdentity?.trim() || workspacePath` plus the session id; a remote identity or remote session
  is refused. An unreadable file is an error, never an unlock. Main keeps no phone state; the runtime
  never talks to the device.
- **Compact profile.** A model on this computer gets the Compact tool subset; `PhoneControl` is a user-enabled
  integration and stays in it (`isCompactIntegrationTool`), so an allowed chat is never left without it.
- **Allow this chat.** `/phone` in a local chat opens the Phone control dialog (`usePhoneControlCommand`).
  Android lists `adb devices -l` through the user's own adb (never installed, no LAN scan) and can pair
  over Wireless debugging (`adb pair` with the one-time code on stdin only, then `adb connect` to a
  numeric private IPv4). iPhone takes a user-signed WebDriverAgent URL on loopback or a numeric private
  IPv4 (validated; no redirects, credentials or paths). iPhone Mirroring window pinning is not offered in
  this build. The Host grants only when the conversation's current model is a provider on this Mac
  (loopback endpoint), then sends the new preference to the conversation's open runtime
  (`session/setPhoneControl`; a stopped runtime reads it from its runtime preferences when it starts).
  In an open runtime the lock only tightens: refused tools (including MCP tools) leave the registry,
  hooks stop running, and PhoneControl is registered or removed with the grant.
- **Runtime preference.** A locked conversation's runtime preferences carry
  `phoneControl: { localOnly: true, grant? }` and omit inherited MCP servers, account connectors and the
  Apple data server. A fork (or fork of a fork, from the Host task index) of a locked conversation is
  locked durably when first seen, without the grant; subagents inherit `localOnly` without the grant.
- **Enforcement in the runtime.** With `localOnly`: every model request is refused before sending unless
  the provider endpoint is loopback (`applyPhoneLocalGuard`, read at request time); no MCP server is
  started; WebSearch, WebFetch, SearchSessions and ReadSessionContext are not offered; browser use,
  extension (plugin) tools, configured and plugin hooks and MCP tool hooks do not run; switching the
  task to an external or CLI agent is refused. In every other conversation, SearchSessions results omit
  phone-local conversations and ReadSessionContext of one is refused by the Host
  (`interaction/phoneControlReadable`, refused when the Host cannot answer).
- **PhoneControl tool.** Registered for the main task only while a grant is active. `observe` (read-only,
  no approval) returns bounded accessible labels and bounds (password-field labels withheld; screenshots
  stay in memory as a SHA-256 digest); `tap`, `type`, `swipe`, `home`, `back` need the latest
  `observation_id`, ask for approval every time (also under Full access) and go to the Host as
  `interaction/phoneControlExecute`. The Host refuses an expired, used-up or paused grant, re-reads the
  phone, applies `verifyPhoneActionPreconditions` against the observation the model acted on, dispatches,
  reads again, counts the action and the unchanged-screen pause durably, and serializes actions per chat.
- **Verification.** `tests/phone-control-product-path.row1706.test.ts` (parsers, grant/lock/restart/fork,
  hidden search, bound and re-verified dispatch with pause, adb adapter incl. stdin-only pairing, model
  guard and tool mapping). `tests/fixtures/phone-control-real-app.row1706.mjs` drives the source-built
  desktop app against a loopback WebDriverAgent protocol double. A physical Android phone and iPhone run is
  an owner step and is not replaced by the double.
