# Weight-space programming row 3015

## Goal

Prove a real, gradient-free weight edit on a local language model: diagnose a
reasoning/repetition failure, identify a direction written by MLP layers,
remove it from a small set of output columns, and compare base vs edited under
identical sampling. The reference case is Qwen3.5-0.8B layers 15 and 19
(131,072 weights); Wisp 110M is the second model family.

Source article: "Sparks of Weight-Space Programming", Experiment 8,
https://rikiyat.github.io/blog/weight-space-programming/ (2026-11-02).

## Method

- One forward pass = one batched model call (generation or activation capture,
  at most 64 sequences). The notebook hard-stops at its budget.
- Diagnosis batch: Qwen uses 8 thinking-mode GSM8K prompts / 1024 tokens;
  Wisp uses 20 FIM holes / 64 tokens.
- Direction: per-layer unit difference of mean MLP `down_proj` outputs between
  loop/repetition positions and early/novel positions.
- Edit: select 64 output columns per layer by `|W[:,i] . d| * |mean h_i|`, then
  `W[:,i] -= beta * (W[:,i] . d) * d`. This changes every value of the 64
  selected columns; Qwen 64×1024×2 = 131,072 weights (0.0164%).
- Beta sweep on the diagnosis split only; final base/edited evaluation uses the
  same prompts, seed and sampling settings.

## Executed

- `python3 -m unittest discover -s packages/experiments/weight-space/tests`
  — 9 tests, OK.
- `lane.sh gpu w118 -- timeout 1200 python3 packages/experiments/weight-space/run_qwen.py --out <dir>`
  — 12/50 passes; 131,072 weights; GSM8K 12.5%→0%, MATH proxy 33.3%→16.7%,
  IFEval proxy 0%→0%, token-limit 100%→100%. Negative edit.
- `lane.sh gpu w118 -- timeout 900 python3 packages/experiments/weight-space/run_wisp.py --out <dir>`
  — 8/50 passes; 98,304 weights; exact match 0%→0%, edit similarity
  0.372→0.369, repeated 8-gram 3.02→2.58. Negative edit.

Exact tensors, direction SHA-256, delta SHA-256 and per-suite rows are in
`docs/parity-workstreams/receipts/w118-20261030/3015/`.

## Not run

- Official MATH-500 and IFEval suites are not present locally; 12-item
  authored proxies are used instead.
- Full GSM8K (only the local 40-row sample).
- The article's 32,768-token limit and its reported score numbers.
