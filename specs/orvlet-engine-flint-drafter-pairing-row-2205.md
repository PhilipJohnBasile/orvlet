# Published Flint-DFlash2 drafter pairing (row 2205)

Status: **PARTIAL**, 2026-10-30. The published drafter is on this Mac, the engine now
loads it as a DFlash 2 draft package beside the real Flint int4 target and the target adapter accepts
Flint, but no Flint request can take the draft route: the checkpoint always reasons and refuses
`enable_thinking: false`, while the DFlash path admits only non-thinking requests. The startup gate
also measures the drafted decode at about 0.21× plain. No acceptance length or seed-matched token
identity can be measured.

**2026-11-09**: the two earlier blockers are addressed in
`specs/dflash2-speculation.md` ("Thinking requests", "Flint targets verify per row"): plain-text
thinking requests without budget/loop forcing are admitted with the plain path's reasoning split,
and the Flint adapter verifies per row so greedy drafted decoding is bit-identical to plain
one-token decoding (batched verify measured 12/20 prompts identical, mean acceptance length 4.46,
before the change). `NativeFlintDrafterPairing` now records the published BF16 safetensors package
below. The measured 20-prompt identity and acceptance run is recorded at the end of this file.

## Published pairing (corrected)

`incoai/Flint-DFlash2` is **not** published as GGUF. At revision
`39b0a7f7a12a14461b9eac8d90a9fcec24168889` the repository holds only:

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `model.safetensors` (BF16) | 805,137,472 | `d5c40afcf7444a8cbb2f5db5e860390104c0b6e5df141be887bb346fabe33ebe` |
| `config.json` | 1,286 | `680e3e902f94b152327ec779052b4dce9ba9e726098ac51d4d6d32826f85b2c0` |

Licence Apache-2.0. There is no Q4_K_M build, no GGUF of any width and no tokenizer: the draft uses
the target's embedding, head and tokenizer. The weight hash equals the repository's recorded LFS
hash, so the local copy is the published checkpoint. The earlier row metadata (240 MB Q4_K_M and
811 MB BF16 GGUF) does not match the repository; `NativeFlintDrafterPairing` still records it.

## What the engine does now (this lane)

- `NativeDFlashMLXTarget` accepts `NativeFlintModel`, any trimmable target cache (Flint's mixed 8-bit
  full-attention cache and rotating sliding cache), a `QuantizedEmbedding` and a quantized head.
- A cache that cannot trim exactly before its window is refused rather than allowed to change later
  logits; `EngineStatus` reports a DFlash request's `speculativeVerification` (rounds, accepted,
  rejected) so acceptance can be measured.
- The real package loads and reserves exactly its estimate, and the DFlash iterator executes against
  Flint: the startup gate measures real drafted decodes (12 tokens, three runs).
- Two diagnostics make the pair testable without shipping a gate bypass: `ORVLET_DFLASH_FORCE_PLAIN=1`
  keeps the identical load and decodes plainly, and `ORVLET_DFLASH_FORCE_ENABLE=1` serves a draft the
  throughput gate disabled.

## Exact failing stage

1. **Request admission is impossible for this pair.** Flint's checkpoint declares `alwaysReasons`
   (`EngineCheckpointDefaults`): a request that asks `chat_template_kwargs.enable_thinking: false` is
   refused with HTTP 400 *"This model always reasons and its thinking cannot be turned off. Send
   chat_template_kwargs.enable_thinking: true (or reasoning_effort) to use it through the API."*
   With thinking on, `NativeDFlashGeneration.accepts` is false by design (`hasSupportedSampling`
   requires `thinking != true`), so no Flint request ever enters the DFlash route.
2. **The startup gate refuses on throughput.** With the gate bypassed for diagnosis, the benchmark
   measured drafted decoding at **0.21–0.26× plain decoding** (bar 1.05×), so `NativeDFlashAdmission`
   disables the draft even if a request could reach it.
3. With thinking off and the gate bypassed, the first drafted request reached the route
   (`dflash=true`, `accepts=true`) and was then refused by the always-reason contract above.

The target adapter itself works: the gate's speculative runs complete on real weights (the family,
cache and embedding refusals that blocked the previous lane are gone), and a run without the draft
produces the same 20/20 plain replies as a run with it loaded.

## Executed

Release engine first (for the artifact and the old refusals), then the lane's own build:

```
swift build --build-tests            # exit 0 (126 s clean; 10-32 s incremental)
orvlet-engine bench --model orvlet/RecursiveSI--flint-int4 \
  --draft orvlet/incoai--Flint-DFlash2 --draft-tokens 7 --models-dir "$ORVLET_LOCAL_MODELS_DIR"
node coding-set.mjs                  # 20 coding prompts, draft and forced-plain arms
```

| Measurement | Value |
| --- | --- |
| Target load | 18.7–28.4 s (22,568,912,600 weight bytes) |
| Draft reservation | +1,115,515,968 bytes = 805,137,472 weights + 41,943,040 context + 256 MiB overhead |
| Plain decode | 199–233 tok/s; prefill ~1,200–1,350 tok/s |
| Startup gate | **disabled**, "drafted decoding is only 0.21–0.26x plain decoding; 1.05x is required" |
| Draft proposals / accepted | 0 / 0 (never served) |
| 20-prompt set | 20/20 replies identical across the draft-loaded and plain arms, both plain decoding |
| Acceptance length | **not measured** (no round ran) |
| Seed token identity | **not measured** (the draft never serves) |

## Row text vs result

| Clause | Result |
| --- | --- |
| The model library offers `incoai/Flint-DFlash2` (Apache-2.0, 240 MB Q4_K_M to 811 MB BF16 GGUF) as the draft model for Flint | **Partly.** The real package is one 805,137,472-byte BF16 safetensors checkpoint; it loads, is reported in status and drafts mechanically, but never serves. The GGUF sizes in the row are wrong for the published repository. |
| A Flint run with it is token-identical to plain decoding at the same seed | **Not run.** No Flint request can be admitted to the DFlash route. |
| Mean acceptance length ≥ 3.5 on a 20-prompt coding set | **Not run.** Zero rounds; acceptance is undefined. |

## Remaining gap

1. ~~Resolve the reasoning contract~~ — done 2026-11-09: the DFlash route admits unforced
   plain-text thinking requests and splits reasoning in its serve loop
   (`specs/dflash2-speculation.md`, "Thinking requests"). Lane q-model-c reached the same design
   independently (WIP c7f27deba, handed to this lane; its `scripts/flint-dflash2-row2205.mjs`
   harness is kept).
2. **Default product activation (R7-ENGINE, 2026-11-21):**
   - **Single-pass row-exact Flint verification:** `NativeDFlashMLXTarget` installs
     `MLXRowExactQuantizedMatvec` on `NativeFlintModel` and runs a cached load-time bitwise probe
     comparing a single-pass multi-row verify forward (`NativeFlintModel.$rowExactVerify = true`:
     row-exact `QuantizedLinear`, row-exact router `matmul`, row-exact per-row attention over
     `NativeFlintMixedKVCache` and `RotatingKVCache`, and single-pass `SwitchGLU` while
     `rows * topK < 64`) against sequential one-token forwards. When bit-identical, verify blocks
     run in one shared-weight forward instead of 8 serial forwards (eliminating the ~0.24×–0.55×
     serial bottleneck); if the probe ever disagrees, the adapter falls back automatically to
     `verifiesPerRow`.
   - **Resident kernel precedence:** when a draft model is attached and `profile.flintKernel` is
     omitted (`nil`), `MLXEngine` defaults Flint to the native MLX path (matching
     `MegakernelDecode`'s existing `draftModel == nil` guard) so plain and drafted paths share
     native MLX numerics and the resident kernel does not conflict with DFlash2.
   - **In-distribution always-reasoning startup probe:** `NativeDFlashStartupBenchmark.probeTokens`
     renders its built-in deterministic coding probe through the tokenizer's thinking chat template
     for always-reasoning targets (`promptStrategy == .alwaysOn`), measuring real in-distribution
     acceptance under the unchanged `1.05×` startup speed gate (genuinely slow drafters remain
     disabled).
3. ~~Run the 20-prompt coding set~~ — done 2026-11-09, measured below.
4. ~~Correct `NativeFlintDrafterPairing`~~ — done 2026-11-09, including the Hugging Face cache
   folder spelling (`incoai--Flint-DFlash2`) in the installed-entry match.

## Measured result (2026-11-09, Apple M5 Max, debug test bundle)

`NativeFlintDFlash2Row2205RealTests` on the local pair (Flint int4 + published BF16
safetensors), greedy, seed 2205, 20 w24 coding prompts × 64 tokens:

- Batched verify (before): 12/20 prompts token-identical, mean acceptance length 4.460.
- Per-row verify (after): **20/20 token-identical** to plain greedy one-token decoding,
  accepted 962/1905 over 291 rounds, **mean acceptance length 4.399** (bar: 3.5).
- End to end through `EngineModelHost` (`ORVLET_DFLASH_FORCE_ENABLE=1`,
  `ORVLET_ENGINE_FLINT_MEGAKERNEL=0`): the pairing reports installed, a thinking request is
  served by the drafted route (231 accepted / 373 rejected draft tokens over 320 output
  tokens), and its answer + reasoning equal the one-token plain baseline exactly.
- Receipts: `docs/parity-workstreams/receipts/row2205-20261109-m-engine/`
  (`coding-set-iterator.json`, `coding-set-iterator-e2e.json`).

## Files

- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeDFlashGeneration.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeDFlashStartupGate.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/MLXEngine.swift`
- `docs/parity-workstreams/receipts/w24-20261030/2205/`
