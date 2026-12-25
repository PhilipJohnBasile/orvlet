# Dense-to-MoE upcycling (row 2790)

## Behaviour

`orvlet_moe_upcycle.py upcycle` turns a dense Qwen3 checkpoint into a Qwen3-MoE checkpoint that mlx-lm loads:

- every decoder MLP's gate, up and down projections become `switch_mlp.*` stacks of the chosen expert count, each
  expert a copy of the dense weights plus optional Gaussian noise scaled by the tensor's RMS (`expertNoise`);
- a router (`mlp.gate.weight`, shape experts × hidden) is added with the chosen initialisation: `normal` (small
  Gaussian), `zeros` (uniform routing) or `dense` (expert 0 strongly preferred, matching the parent until training);
- `config.json` becomes `qwen3_moe` with `num_experts`, `num_experts_per_tok`, `decoder_sparse_step: 1`,
  `moe_intermediate_size` and `norm_topk_prob`.

`train-router` loads the upcycled model, freezes every parameter except the routers, trains them on `train.jsonl`
with next-token cross entropy, reports the loss trajectory and held-out loss before/after, and writes a copy of the
checkpoint with the trained routers.

Refusals: quantized or non-Qwen3 checkpoints, an expert count outside 2–64, top-k outside 1..experts, an unknown
router initialisation, sharded inputs, an existing output folder.

## Verification

- `tests/test_moe_upcycle_row2790.py`: a tiny Qwen3 checkpoint upcycled and loaded by mlx-lm, router shapes, three
  initialisations, router-only training that moves the gate and leaves the experts bit-identical.
- `tests/run_moe_upcycle_real_row2790.py`: Qwen3-0.6B upcycled to 4 experts, routers trained on local text, held-out
  loss recorded for the dense parent, the untrained upcycle and the trained routers.

## Not run

- Expert fine-tuning after upcycling (only the router is trained, as the row asks).


## Model Studio surface (2026-11-09)
Train -> Model surgery -> **Upcycle to MoE** (`kind: "upcycle"`): choose the dense Qwen3 model, expert count (2-64), experts per token,
router initialisation (random, zeros, dense) and a JSONL file of `text` rows; the build (`orvlet_surgery.py` -> `orvlet_moe_upcycle.
upcycle_and_train`, which calls the same `upcycle` and `train_router` as the `orvlet_train.py upcycle` commands) trains only the routers on
the first 80% of the rows and reports the held-out loss of the last 20% (at least 4 rows, never trained on) for the dense parent, the untrained
upcycle and the trained routers. The result is a new Library folder. Router training scores masked next-token cross entropy (an earlier
version scored the logits against the inputs, so it could not learn). With experts that start as copies of the dense MLP the honest
result is close to the parent.
