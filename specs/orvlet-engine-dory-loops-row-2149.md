# Dory 1.0 looped model (row 2149)

## Problem

Dory is NVIDIA's looped nGPT-style 4B model: 72 layers made of 16 input layers, a 40-layer recurrent
block run one to four times with the input re-injected, and 16 output layers. Reasoning effort
selects the loop count (low 1, medium 2, high 4) per request. Two key/value layouts exist:
`lastLoop` keeps one cache that later loops overwrite; `perLoop` keeps one cache per loop and is the
layout self-speculation needs. Dory was absent from the engine: no configuration, no effort
mapping, no per-loop cache pricing.

## Behaviour

`NativeDory` is Foundation-only:

- `Configuration.parse` accepts `dory`/`dory1`/`nemotron_labs_dory`, requires
  input + recurrent + output layers to equal `num_hidden_layers` (72 in the shipped model),
  `hidden_size == attention_heads × head_dim`, ordered loop mapping and `max_loops` 1...8. The
  default map is minimal/low 1, medium 2, high 4 (xhigh/max 4).
- `loops(forEffort:)` refuses an effort the map does not name instead of defaulting it; a token
  budget variant never returns zero loops.
- `kvBytes` prices 16-bit key/value at `loops × layers × tokens × 2 × kvHeads × headDim × 2` for
  `perLoop`, and one loop's worth for `lastLoop`; `perLoopOverheadBytes` is the difference.
- `LoopedReference` is a two-dimensional deterministic looped block with the same
  `h ← normalize(tanh(W h + x))` step. `perLoopDifference` compares the incremental per-loop
  key/value rows with a full forward and requires < 1e-9.

## Admission test (synthetic)

`NativeDoryRow2149Tests` proves the 1/2/4 mapping (and minimal), refusal of an unknown effort, a
layer split that does not add up, a decreasing loop map and a loop count beyond `max_loops`; the
per-loop cache costs loops × the last-loop cache and its overhead is (loops − 1) ×; empty context
costs zero; incremental per-loop keys match the reference at 1–4 loops; loops have distinct states,
so `lastLoop` is not equivalent to `perLoop`; a short budget keeps at least one loop.

## Limits (not run)

- No Dory checkpoint (`nvidia/NVIDIA-Nemotron-Labs-Dory1.0-4B-BF16`, 8.0 GB) is on disk, so no MLX
  forward, no real per-loop KV and no output comparison.
- The reference block is a scalar analogue (2×2), not the nGPT block with justnorm/slerp/output gate
  at 2560 hidden.
- Reasoning-effort wiring through the request path is not changed here; this is the model-side
  admission the request layer reads.

## Executed

Standalone `swiftc` typecheck plus harness (see
`docs/parity-workstreams/receipts/w10-20261030/2149/README.md`). Package tests not built: no
`.build` and the disk floor was not met.

## Verification (2026-10-30)

The merged tree builds and `NativeDoryRow2149Tests` runs to **10/10 passing** under
`swift test --skip-build` (config admission, effort mapping, per-loop KV pricing, the scalar
reference). Gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english`,
runtime identity — pass. Still absent: the MLX Dory model and a real forward comparison.

## HTTP API behaviour (q4-engine-dory, 2026-10-31)

`reasoning_effort` on `/v1/chat/completions` selects the loop count for a Dory model and nothing else: Dory declares no reasoning
protocol, so the thinking flag the effort implies is cleared before the template and sampling route (`MLXEngine`), instead of the
request being refused with HTTP 400. The request log line carries `dory loops N`. Proof:
`docs/parity-workstreams/receipts/q4-engine-dory/`.

## Verification (2026-11-02)

Re-ran the real checkpoint on this machine (main `6301fe0c7`, debug engine):

- `NativeDoryModelRow2149Tests/theRealCheckpointMatchesTheIndependentReferenceAndPerLoopKV` passed
  after 100.294 s, peak RSS 7.91 GB: top-32 logits max-diff **0.1417818** (tolerance 0.25), all 80
  layer/loop KV rows max-diff **0.0036621094** (tolerance 0.01), one-loop and four-loop rows
  distinct.
- The q4 `dory-effort-chat.mjs` HTTP run (release engine, 128 tokens) logs `dory loops 1/2/4` for
  low/medium/high, gives three distinct single-step replies (2.43 / 3.81 / 6.66 s), and every
  stream equals its completion and ends with `[DONE]`.
- Receipt: `docs/parity-workstreams/receipts/w33-20261030/2149/`. Status: **Have**.

## Reduced-depth active-owner schedule & prefix reuse (Wave 4B-1)

Previously `NativeDoryModel.newCache` always allocated `A_i + P_max × A_r + A_o` KV slots
(`P_max = maximumLoops`, 4 on Dory 1.0) even for low (`P = 1`) or medium (`P = 2`) effort
requests. Inactive recurrent slots remained at `offset == 0`, causing
`NativeUniversalPromptCheckpoints.capture` to refuse checkpoint publication and forcing
100% prefix-cache misses at reduced depth.

- **Single schedule owner:** `NativeDoryModelConfiguration.executionSchedule(loops:)`
  resolves the request's effective loop depth `P` into a `LoopedExecutionSchedule` before
  warm, prefix lookup, cache allocation, and forward (bound via `NativeDoryLoopSelection`
  in both `MLXEngine` chat generation and `MLXEngine.warmCache`).
- **Active-only allocation:** `NativeDoryModel.newCache` allocates only the `A_i + P × A_r + A_o`
  active KV owners of the resolved schedule (`sliding_attention` -> `RotatingKVCache`,
  `full_attention` -> `KVCacheSimple`), so every allocated leaf advances to the prompt
  position and qualifies for universal prefix checkpointing and warm reuse under
  `/schedule:<ScheduleFingerprint>` (isolating depths `P = 1, 2, 4` cleanly in `NativePromptReuse`).
- **Schedule validation:** `NativeDoryBackbone` validates any supplied `[KVCache]` count
  against the resolved schedule's active owner count, failing closed via
  `NativeForwardFailureLatch` / `CoreFailure` instead of indexing past active slots or
  silently running uncached.
- **Conservative load admission:** `ModelFit.swift` (`KVCacheGeometry`) retains
  conservative `P_max` virtual-layer pricing at load time so high-effort requests remain
  admitted within the memory budget.
- **Honest verification scope:** Pure-CPU synthetic Swift unit tests verify active-owner
  counts (`P = 1, 2, 4`), reduced-depth universal checkpoint capture/restore, warm/chat
  reuse isolation across depths, and mismatched cache-count refusal; real-weight Metal
  hardware runs remain a separate gate.
