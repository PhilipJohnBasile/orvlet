# Orvlet Engine: Metal 4 matrix-unit prefill on M5 (row 2127)

## Row text

On an M5-class Mac the engine prefill uses Metal 4 matrix units and reads a 4K prompt at least
1.3x faster than the current path with identical logits within tolerance.

Owner-requested Flint engine deep dive (lane queue row 2127, app "Kapitsa / Flint engines"). The
2026-10-29 MLX v0.32.4 / llama.cpp b11860 pin bump was owner-approved partly to unblock this row
(docs/handoff/HANDOFF.md, docs/handoff/FINISH-PLAN-2026-10-29.md).

## Mechanism on this hardware

- Hardware: `sysctl -n machdep.cpu.brand_string` = **Apple M5 Max** (Metal 4). The engine compiles
  its Metal at `MTL::LanguageVersion4_1` on macOS 27 through MLX's `get_metal_version()`.
- Flint's prefill (real checkpoint: 32 query heads, 4 KV heads, head dim 128, bfloat16, attention
  sinks as softmax offsets, sliding-window array masks and full-layer causal masks) reaches
  `MLXFast.scaledDotProductAttention`, whose Metal dispatch takes **`sdpa_full_self_attention_nax`**
  — MLX's steel (simdgroup-matrix) attention — when NAX is available (M5), the head dim is in
  {64, 96, 128, 256, …} and the dtype is not float32 without TF32. That is the Metal 4
  matrix-unit path.
- The engine makes the request explicit for prefill: `NativeFlintRuntimeOptions.matrixUnitPrefill`
  (default on) passes `forceFused: true` to every Flint prefill attention call whose query length
  is greater than eight (the fused full-attention kernel's supported regime), so the path no
  longer depends on MLX's heuristic, and a caller can turn it off for A/B measurement. Queries of
  eight or fewer keep the heuristic (the fused vector kernel refuses longer GQA groups there, and
  `forceFused` raises instead of falling back).

## Behaviour

- Prefill chunks (32–2,048 tokens, plus tails) and the banded sliding blocks of more than eight
  queries pass `forceFused: true`; decode (one token) and ≤8-token calls are untouched.
- Logits: the forced path and the heuristic path are the same kernel; against the unfused
  operation chain (the path without matrix-unit fused attention) the attention output stays inside
  the declared tolerance, and the engine's real-checkpoint logits stay identical within tolerance.

## Verification

Executed (2026-10-29, Apple M5 Max; full receipt with commands:
`docs/parity-workstreams/receipts/pinbump-20261029/row2127/README.md`):

```
ORVLET_ENGINE_TEST_FLINT_FOLDER=$HOME/.orvlet/models/RecursiveSI--flint-int4 \
  lane.sh gpu pinbump -- timeout 2400 node packages/desktop/scripts/run-orvlet-engine-swift.mjs \
    test --skip-build --filter NativeFlintMatrixUnitPrefillRow2127Tests
→ passed (23.5 s)
  causal:  chain 0.009 s vs forceFused 0.001 s = 10.92x; force-vs-chain relative 0.002913854; heuristic == force, bit-identical
  window:  chain 0.008 s vs forceFused 0.001 s =  6.20x; force-vs-chain relative 0.003701885; heuristic == force, bit-identical
  real Flint 4K: matrixUnitPrefill on 0.84 s, off (heuristic) 0.87 s, max logit difference 0.0, same top token
```

- `NativeFlintMatrixUnitPrefillRow2127Tests.flintShapesFusedVersusChain` (synthetic): fused
  `forceFused` attention versus the unfused operation chain at the real Flint prefill shapes;
  asserts ≥ 1.3x, output relative difference ≤ 0.01, and bit-equality of forced and heuristic
  routes.
- `.realFlintFourKPrefillKeepsLogitsWithMatrixUnitPrefillOnAndOff` (real checkpoint, opt-in
  `.flintCheckpoint`): 4,096 tokens in 2,048-token chunks, timed on and off; logits identical
  (difference 0.0, same top token).

## Status: PARTIAL (speed clause)

Clauses 1 (uses Metal 4 matrix units) and 3 (identical logits within tolerance) are proven. The
≥1.3x holds against the **unfused operation chain** (10.92x / 6.20x) but not against the engine's
own previous production path: the heuristic already selected the same fused kernel before this
change (on 0.84 s vs off 0.87 s parity; the v0.32.2 → v0.32.4 dispatch diff for these shapes only
adds head-dim 512 and D96/V64/pad cases), so an engine-vs-engine ≥1.3x delta does not exist for
Flint shapes. See the receipt's "Why the speed clause is only partial".

## Not run

- Instruments GPU-counter capture of matrix-unit utilization; the path is evidenced by MLX's
  dispatch source, the bit-identical force-vs-heuristic outputs, and Metal 4 compilation.
- A rebuilt pre-bump binary A/B; the dispatch comparison comes from the pinned sources themselves.
