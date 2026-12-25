# Kapitsa source study (2026-11-03)

Status: read-only study of the Kapitsa 0.2.26 source, read from a local checkout
(commit `1b0b577c`, Apache-2.0, Nace AI). Nothing was built, run on the GPU, or copied: every
finding below is an original paraphrase with a file citation into that checkout, which is study
material only and is not vendored into this repository. The purpose is an implementation handoff:
what Kapitsa does, where Orvlet already matches, and the ranked gaps behind its published speeds.

## What Kapitsa is, structurally

One native C++20 binary for Apple silicon: hand-written Metal kernels (embedded as text, compiled
at run time), private-framework Neural Engine use, and explicitly no MLX or llama.cpp runtime
(`kapitsa/docs/architecture.md:3`). It serves OpenAI Chat/Responses and Anthropic
Messages from one engine over cpp-httplib, and it hand-writes exactly six model paths — Qwen3.5
family (`qwen3_5*`), Qwen3.8-Flash-Next (`qwen4_exp`), Nemotron-H, Dory, Flint and Clover —
refusing everything else by name (`src/engine/engine.cpp:344`, refusal text at `:786`). GGUF is
import-convert-once for `qwen35|qwen35moe|flint` only, never served directly
(`docs/usage.md:248`). Orvlet's engine is the inverse bet: a general MLX/GGUF runtime with
per-family specializations. That breadth gap explains most of the speed gap below.

## The benchmark bars (owner-supplied table, verified against the repo)

Method: prefill on a ~4K-token prompt; decode of a 512-token coding answer at T 0.6 (Flint at its
card T 1.0), rate over the middle of the stream; each engine in its fastest setup
(`kapitsa/docs/benchmarks.md:74`). Correction to the table's footnote: the
published cells are the median of **three** runs per cell (five for Super-VL), not five
(`docs/benchmarks.md:188`). Measured under an exclusive GPU lock with quiet-GPU waits and
contention flagging (`bench/harness/README.md:117`, `:129`).

MacBook Pro M5 Max 128 GB — Kapitsa prefill/decode tok/s, and Orvlet's standing:

| Model | Kapitsa | Orvlet standing (ledger) |
| --- | --- | --- |
| Qwen3.8 27B | 904 / 143 | Loads; DFlash2 drafts slower than plain (0.70x) and not token-identical at 1K (row 2014) |
| Qwen3.6 35B-A3B | 6036 / 346 | Loads; decode 0.65–0.68x Kapitsa (row 2612) |
| Clover 35B-A3B | 5981 / 304 | Loads; served path is the block machine only, not causal+DFlash2 (row 2356) |
| Flash-Next 180B | 1701 / 108 | Arch registered; no Q2_0 pack importer or SSD-streaming path (row 2271) |
| Bolt 74B-A9B | 1075 / 154 | **Cannot load**: `nemotron_h_omni` unregistered, no IQ2_XXS expert path (row 2146) |
| Flint 40B | 5770 / 265 | Loads; 218.5 tok/s measured, −18% (row 2610) |

"KFlash" in every cell is not one drafter: it is best-first **tree** verification of whatever
drafter the model carries (DFlash2 for the Qwens/Clover, LiLiCorr for Bolt, the MTP head for
Flash-Next, and plain 1-row decode for Flint), sized by a budget calibrated per
model/drafter/chip on the user's own Mac (`docs/kflash.md:3`,
`src/model/kflash_budget.h:1`). Beating a cell therefore means beating that model's best
speculative setup, measured the same way, on the same checkpoint and chip.

## Compute core — the mechanisms that matter

- **Decode is pure GEMV** over packed quantized weights; the fused `qmvf` form folds RMSNorm into
  the dot product (no separate norm pass, no threadgroup staging) (`src/kernels/qmvf.metal:3`).
- **Integer codes as exact MMA operands** in the 8-row verify GEMM: codes encoded in half as
  `1024 + q` (or as exact subnormals), one fp32 epilogue per 64-group, reading the MLX weight
  layout directly with no repacked image (`src/kernels/verify8.metal:9`, `:77`). Neither MLX nor
  ggml does this. Orvlet row 2139 (Partial) is this mechanism; the current Orvlet kernel is wider
  one-row arithmetic measured at 0.894x on Qwen3.8-27B.
- **Prefill has three GEMM regimes by row count** (register-streaming ≤128 rows; permuted-K MMA
  pre-M5; one 64×64×32 `matmul2d` tile on M5) plus even chunking so a sliver tail never
  re-streams expert weights (`src/kernels/qmms.metal:3`, `qmm3.metal:3`,
  `tensor/qmt.metal:6`, `src/engine/engine.cpp:837`). Orvlet has the chunking (row 2157, Have).
- **ANE prefill split**: FFN channels split GPU/ANE behind a Hadamard-rotated W8A8 path with
  weights re-quantized one layer ahead; a failed job retires the split for the chunk
  (`src/ane/ffn_split.h:1`, `src/ane/ane.h:88`). Orvlet measured a CoreML ANE chunk at 0.886x
  combined and deliberately did not implement it (row 2158, Partial) — Kapitsa's private-API
  route is a different cost profile and the measurement does not settle it.
- **W4A8 int8 prefill** is opt-in only (`NI_QMT_I8`) and explicitly not bitwise
  (`src/kernels/tensor/qmti8.metal:1`). Orvlet has no int8-activation matmul (row 2152, Partial).
- **Exactness is a merge gate**, not a hope: interleaved A/B plus `logit_dump` comparison gated
  at 2x a per-model, per-Mac noise floor that may never be re-measured inside the same change
  (`kapitsa/AGENTS.md:161`). Tree-verify attention is built so a row's numerics
  depend on its logical position alone (`src/kernels/verify8.metal:1622`); Orvlet's three-schedule
  identity currently fails on real Qwen3-0.6B (row 2225, Partial).

## Speculative decoding and caching

- **KFlash budget** (`src/model/kflash_budget.h:1`): per-depth calibrated acceptance
  `p = sigmoid(α + β·logit(q))` fitted online from verified nodes; verify cost per row-count
  measured on the user's Mac; the tree size maximizes expected tokens minus rate×cost; the table
  persists per model/drafter/chip. Orvlet's draft-tree calibration keeps cost tables but has no
  α/β acceptance fit (rows 2137/2166, Partial).
- **Exact sampled acceptance** is classic speculative sampling with the target's exact
  tempered distribution and counter-based uniforms keyed by (seed, absolute position, salt)
  (`src/kernels/spec_dflash.metal:1531`). Tree acceptance is stronger: descend to the child equal
  to the target's own next token, so output is plain decoding's for any tree
  (`src/kernels/kflash.h:254`). Orvlet has the chain form (row 2138, Have).
- **Double-buffering**: the next cycle's drafting command buffer is committed behind the verify,
  reading GPU-side acceptance state, so the GPU never waits for the host
  (`src/model/dflash2.h:196`). Orvlet has a weaker asyncEval-behind-verify form (rows 2231/2273,
  Partial). **Shared verify across concurrent requests** (one pass over all members' rows, rows
  allocated by calibrated survival) has no Orvlet equivalent.
- **Streamed MoE**: a paged GPU arena with **ARC** replacement (T1/T2 + ghost lists, adaptive p)
  and scan-resistant prefill sweeps; next-layer expert prefetch predicted from this layer's input
  (`src/model/expert_store.h:1`). Orvlet's store is probation/protected segments (rows 2153/2249,
  Partial). **2-bit experts** run as Q2_0 (2.25 bits/weight, page-aligned code planes) or EXL3
  trellis (`src/model/moe_q20.h:1`); Orvlet has no Q2_0 importer/streaming path (row 2271,
  Partial; row 2611, Missing). Store sizing waits for a just-exited process's pages to settle
  before sampling free memory (`src/model/expert_store.h:299`; Orvlet row 2288, Partial).
- **Caches**: in-memory slot pool with eviction ranking that protects continued conversations
  from one-off side requests; SSD tier of content-addressed 512-row KV blocks plus recurrent
  state and drafter rings, namespaced by a 128-bit hash of model files + drafter + format
  (`src/engine/prefix_cache.h:1`). Orvlet has both tiers with different mechanisms (rows
  2143/2228/2234). Tool-call argument *spelling* is preserved through rendering so token-prefix
  cache matching survives (`src/engine/tool_args.h:2`; Orvlet row 2141, Have).
- **Idle behavior**: type-ahead draft prefill (`POST /v1/draft`), idle history prefill after each
  reply (250 ms quiet), a residency heartbeat against first-pass stalls, and a GPU heater that
  keeps the GPU from parking during expert-store waits (`src/engine/engine.h:401`,
  `src/metal/gpu.h:110`). Orvlet has the first three (rows 2142/2169/2151, Have); the heater has
  no analogue.

## Server and product surface

Three dialects over one engine, with per-dialect keepalives and pre-generation overlong-prompt
400s in each dialect's own error shape (`src/api/chat_completions.cpp:41`,
`src/api/anthropic.cpp:374`). Structured output is a hand-written JSON-Schema-subset byte matcher
(`src/engine/grammar.h:1`). Admission is computed before any download or load:
`context_fit = min(context, (budget − allocated_at_start) / kv_bytes_per_pos)`
(`src/engine/engine.cpp:561`). One resident engine; model switching only behind `--allow-switch`;
the request `model` field is otherwise ignored (`src/server/model_manager.h:75`). No product
telemetry; updates are a daily github.com HEAD check, off via `KAPITSA_NO_AUTO_UPDATE=1`
(`src/server/update_cmd.cpp:56`). Distribution: signed/notarized reproducible tarball plus a
Homebrew bottle whose release fails without the tap token (`.github/workflows/release.yml:102`).
Multi-Mac: Bonjour routing to the best whole-model peer, and a bit-identical Flash-Next-only
layer split that unpairs itself after two replies under 0.8x solo speed
(`src/server/pair.cpp:110`).

The row-2150 provider wire was corrected from this source on 2026-11-03 (see
`specs/kapitsa-local-provider-row-2150.md`): detection by keyless `/health` + `/cluster`,
integer `context_fit`, fit-capped serving window.

## Ranked gaps and the handoff order

1. **Bolt loads at all** (row 2146): register `nemotron_h_omni` and an IQ2_XXS expert path; then
   LiLiCorr's Metal head (row 2147 — `NativeLiLiCorr.swift:14` says the head is not built).
   Owner: Orvlet Engine (Swift). Acceptance: real Bolt checkpoint generates; then the 1075/154 bar.
2. **Integer-code 8-row verify** (row 2139) and **position-only tree numerics** (row 2225):
   the two kernel changes under every KFlash number. Acceptance: row 2139's bitwise + speed gates
   on Qwen3.8-27B; row 2225's three-schedule identity on real Qwen3-0.6B.
3. **KFlash budget as shipped** (rows 2137/2166): α/β acceptance calibration + measured per-Mac
   row costs + 16-row drafting blocks, persisted per model/drafter/chip. Acceptance: 27B and
   35B-A3B decode cells re-measured by the table's method.
4. **SSD-streamed Q2_0/EXL3 expert store with ARC** (rows 2271/2611/2153/2249): importer,
   page-aligned layout, budget-sized arena; unblocks 180B on 48 GB and the 16–24 GB 2-bit packs
   (rows 2124/2184). Blocked today also by the Naive-N0.5 JANGH pack failing its own preflight
   (row 2288 evidence) — diagnose that first.
5. **Shared batched verify + double-buffer depth** (rows 2231/2273, plus a new row if filed):
   one verify pass over concurrent members' rows with survival-based allocation.
6. **Head-to-head measurement** (rows 2610/2612/2614/2826/2926): needs a real Kapitsa install on
   this Mac (owner step) — or acceptance of Kapitsa's published cells as the external bar with
   Orvlet measured by the identical method. Until then these rows cannot honestly close.

Out of scope for Orvlet by standing policy, noted so nobody re-files them: Kapitsa's auto-update
and benchmark-submission network paths (`bench --submit` forks via `gh`) conflict with
`AGENTS.md` (no forced updates, no hidden network); the local halves (reproducible receipts,
change-aware check selection) already have rows (2196/2199, Have).

## Provenance and limits of this study

Four read-only passes over that checkout on 2026-11-03 (kernels/core; speculative
decoding/caching; server/API/models; product/benchmarks). Unread or grep-level only:
`kflash_budget.cpp`, `prefix_cache.cpp`, `qwen4_exp_spec.cpp`, Nemotron/Flint/Dory kernel bodies,
`docs/research/`, most of `tools/`. Nothing here was executed; every speed figure is Kapitsa's
published number or an existing Orvlet ledger receipt, never a new measurement.
