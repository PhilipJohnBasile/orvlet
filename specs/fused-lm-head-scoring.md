# Fused language-model-head scoring (row 2700)

Goal: DPO, KTO, GRPO and RLOO compute per-token log-probabilities in tiles without building the
[batch, positions, vocab] logits tensor, so a longer training sequence fits in the same memory.

Built: `packages/desktop/native/train-worker/orvlet_fused_head.py` scores target log-probabilities
tile by tile over sequence positions and evaluates each tile before building the next, so autograd's
tape holds one tile of logits rather than every tile. `orvlet_dpo.answer_logps(..., fused_head=True)`
and `args.fused_head` select it; `orvlet_train.py` requests it for every local DPO/KTO/RLOO job.
`orvlet_grpo.py` uses `fused_selected_logps` in both its detached score pass and its training loss.
A quantized or LoRA-wrapped head has no dense matrix to pass through tiled autograd, so those models
keep the full-logits path (full fine-tuning already refuses quantized weights).

Measured (2026-11-02, M5 Max 128 GB, MLX 0.32.4, Python 3.13):
`python3 -m unittest tests.test_fused_head_row2700 -v` from `packages/desktop/native/train-worker`.

| positions | vocabulary | tiled peak | full-logits peak | reduction |
|---|---|---|---|---|
| 4096 | 32768 | 0.70 GB | 1.09 GB | 36% |
| 8192 | 32768 | 1.25 GB | 2.18 GB | 43% |

The same test asserts tiled < full at both lengths. Values and every parameter gradient match the
full path for tied and untied heads, and the tile size does not change the result. The 4 tests pass.

Tiling needs to evaluate each tile, and MLX refuses that inside `mx.compile`. The DPO and KTO trainers
compile their step, so there the scorer reports that it cannot tile and the full-logits path runs: the
result is the same and the memory saving does not apply. GRPO and RLOO do not compile their step and
keep the tiled path. A test compiles the preference step and compares its loss and gradients.

Earlier the tiled path used `mx.checkpoint` per tile and measured 1.40 GB at 4096x32768, worse than
the full path: MLX's lazy evaluation built every tile's graph before evaluating any of them.
Evaluating each tile immediately is what serialises the work; dividing each tile by the temperature
also doubled the peak, so the temperature scales the head matrix once instead.

Limits: the dense-head guarantee is the one tested; a quantized head falls back. Peak memory is
measured on a synthetic head of a real vocabulary size, not on a full pretrained model.
