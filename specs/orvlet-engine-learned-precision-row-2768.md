# Learned per-layer mixed precision for this Mac (row 2768)

## Problem

Uniform 4/6/8-bit builds spend the same bits on every layer. The oQ level tiers (row 1715) use a
last-token logit proxy and three fixed boost sizes. Row 2768 asks for a build whose bits follow
measured sensitivity on the owner's own kind of text, with its quality checked against the
full-precision model and its speed-to-quality compared with the uniform builds already on disk.

## Commands (`orvlet-engine quantize-mlx`, no control channel, JSON on stdout)

```text
quantize-mlx --learn --input <bf16 folder> --calibration <text file> --budget-bits <avg>[,<avg>...] --output <recipe.json>
             [--report <report.json>] [--candidates 3,4,6,8] [--chunk-tokens 256] [--chunks 4]
quantize-mlx --kl-eval --input <bf16 folder> --heldout <text file> --candidate <folder> [--candidate <folder> ...]
             [--chunk-tokens 256] [--chunks 8] --output <report.json>
```

`--learn` loads the unquantized model, packs the calibration text into `--chunks` batches of
`--chunk-tokens` tokens, and records the reference log-probabilities. For each sensitivity group
(one per layer and sub-block, e.g. `layers.12.mlp`, `layers.3.self_attn`) and each candidate width it
quantizes only that group (affine, group size 64) and measures the mean KL(reference || quantized)
over every position. Curves are made monotone (a wider width never reports a higher KL).
Embeddings and `lm_head` stay at 8 bits and count against the budget.

The allocator starts every group at the narrowest candidate and repeatedly takes the upgrade
(any wider candidate of any group) with the largest KL reduction per added byte, while the whole
model stays within `--budget-bits` average effective bits per quantized weight (width plus 0.5 for the
fp16 scale and bias per 64 weights). It is deterministic (ties break on group id) and the output is
a recipe in the format of `quantize-mlx --recipe` (row 1712): one `*layers.N.<block>.*` rule per
group, `lm_head`/embedding rules at 8 bits, and a default at the narrowest width. The report lists
every curve, the chosen width per group, the bytes and the predicted KL.

`--kl-eval` loads the reference once, records its log-probabilities on held-out text, frees it, then
loads each candidate build in turn and reports mean KL, top-1 agreement with the reference, the
reference-vs-candidate next-token negative log-likelihood and the folder size.

## Acceptance (row text)

The learned build is judged against the uniform 4-, 6- and 8-bit builds of the same model:
KL on held-out text from a different source than the calibration text, decode tokens/s from the
engine benchmark, and on-disk size. "Beats" means no uniform build is both smaller-or-equal and
lower-KL, and the learned build is not slower than the uniform build of equal or larger size.

## Not covered

Calibration comes from files the caller names; the product does not read chat history on its own.
Mixture-of-experts routing weights, embeddings, `lm_head`, norms, sinks, shared experts, and
explicitly protected tail layers remain frozen outside the free optimization budget.

## Precedence-Constrained `(projection × bit × groupSize)` Knapsack, Stop Rule & Zero-Swap Appliance Gate

Extending the layer-block `gs=64` baseline, `EngineLearnedPrecision` adds four production allocation
and deployment gates:

1. **Per-projection state ladder with physical safetensors byte pricing**:
   - `EnginePrecisionState` models `(bits, groupSize, scalesDType)` states (e.g.
     `2b/g128 → 2b/g64 → 3b/g128 → 4b/g64`, plus `6b/g64` and `8b/g64`) over independently
     selectable projections (`projectionID(path)` such as `layers.12.mlp.down_proj`,
     `layers.12.mlp.gate_proj`, `layers.12.self_attn.v_proj`).
   - Physical bytes (`physicalBytes(shape:state:weightDTypeBytes:headerBytesPerTensor:)`) account
     for packed `U32` codes, scale/bias storage in `scalesDType`, 64-byte alignment padding, and
     safetensors header overhead — never a paper bpw estimate alone.
2. **Precedence-constrained multiple-choice knapsack (`allocatePrecedenceConstrained`)**:
   - Enforces the exact state ladder per projection (never buying an upgrade whose prerequisite
     state was skipped, and always selecting exactly one state per projection under `budgetBytes`)
     by ranking valid frontier upgrades by marginal error reduction per added physical byte
     `(error_a - error_b) / (bytes_b - bytes_a)` (with exact dynamic-programming / convex-hull
     dominated-state pruning so non-convex jumps such as `2b/g64 → 3b/g128` are priced accurately).
   - Emits a durable `PrecedencePlan` containing `fixedProtections`, `chosenStateByProjection`,
     `upgradeLedger`, `predictedPhysicalBytes`, `predictedError`, and a deterministic SHA-256
     `recipeDigest`.
3. **Target-shrink stop rule (`EngineShrinkStopDecision`)**:
   - Evaluates a rescue ladder against the prior accepted slim checkpoint size (`priorSlimBytes`)
     and frozen candidate-only behavioral failures (`EngineFrozenReferencePanel`).
   - Automatically halts target quantization and recommends switching to lossless working-set
     reduction (`specs/routed-expert-paging-prefetch-row-2293.md`) when:
     - candidate-only failures remain and the next candidate size reaches `priorSlimBytes` (within
       tolerance), OR
     - rescue rungs churn failure identities (`newFailures` non-empty without monotone shrinkage).
4. **Separate zero-swap / pageout appliance gate (`EngineZeroSwapApplianceGate`)**:
   - Kept strictly separate from uninstrumented throughput passes so telemetry never perturbs
     steady-state tok/s.
   - Captures macOS `vm.swapusage` (`swapUsedBytes`) and VM pageouts at 4 lifecycle points
     (`preLaunch`, `ready`, `postRequest`, `teardown`) and rejects any candidate whose peak swap
     growth exceeds `maxSwapGrowthBytes` (default `0` / strict zero-swap, or a declared tiny
     tolerance) or whose pageout delta exceeds `maxPageoutDelta`.
