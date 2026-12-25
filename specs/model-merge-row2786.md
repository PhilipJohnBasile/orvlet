# Weight-space model merging (row 2786)

Status: implemented in the local training worker (`packages/desktop/native/train-worker/orvlet_merge.py`,
`orvlet_merge_methods.py`). Row text: "Weight-space merge methods (linear, SLERP, task arithmetic, TIES, DARE, Model
Stock)." Nothing here uses the network, mergekit or copyleft code; the math follows the published papers.

## Behavior

- Input: two to four local checkpoint folders (each with `config.json`, one or more `.safetensors` files and tokenizer
  files) plus, for the delta-based methods, a base checkpoint. Output: a new folder holding `model.safetensors`,
  `config.json`, tokenizer files copied from the first model, and `merge_report.json`. An existing output folder is never
  overwritten; the output is staged as `<out>.partial` and renamed only after every tensor is written, so a failure
  leaves no partial checkpoint.
- Memory is bounded: the safetensors header is parsed directly, each tensor is read, merged and written in turn, so peak
  memory is the models' largest tensor times the model count, not the sum of the checkpoints. F32, F16 and BF16 are read
  and the output keeps the reference dtype (round-to-nearest-even for BF16).
- CLI: `python3 orvlet_merge.py --method <m> --model A --model B [--base BASE] --out OUT [--weight w]... [--param k=v]...`.

## Methods (per tensor, float32 arithmetic)

| Method | Needs base | Formula | Parameters |
| --- | --- | --- | --- |
| `linear` | no | `sum(w_i * theta_i) / sum(w)` (model soups) | `--weight` per model |
| `slerp` | no, exactly 2 models | spherical interpolation of the flattened tensors at `t`; lerp when `abs(cos) > 0.9995` or a norm is zero | `t` (0.5) |
| `task_arithmetic` | yes | `base + scale * sum(w_i * (theta_i - base))` | `scale` (1), `--weight` |
| `ties` | yes | trim each task vector to its top `density` magnitudes, elect each entry's sign from the summed trimmed vectors, average the agreeing entries (disjoint mean), `base + scale * merged` | `density` (0.2), `scale` (1) |
| `dare` | yes | drop each task-vector entry with probability `drop`, rescale survivors by `1/(1-drop)`, then sum as task arithmetic; mask is seeded from `seed` and the tensor name so reruns reproduce | `drop` (0.9), `scale`, `seed` (0), `--weight` |
| `model_stock` | yes | `t = N cos / (1 + (N-1) cos)` with `cos` the mean pairwise cosine of the task vectors; `t * mean(theta_i) + (1-t) * base` | none |
| `hybrid_module_split` | optional (required only when `early_method` or `late_method` needs base) | routes early linear-recurrence/GDN layers (`layers.<i < split_layer>` or recurrent mixers) and late full-attention/MLP layers (`layers.<i >= split_layer>`) to distinct merge weights/methods, while copying sensitive recurrent decay (`A_log`, `dt_bias`, `conv1d`) and `mtp.*` tensors verbatim from the anchor checkpoint with pre/post-merge byte-for-byte SHA-256 verification (`hybrid_module_split_merge`, `verify_frozen_digests`) | `split_layer`, `num_layers`, `early_method`, `late_method`, `early_weights`, `late_weights`, `freeze_source` |

`--weight` is refused for `ties`, `slerp` and `model_stock`, which define no per-model weights.

## Refusals (nothing is written)

Fewer than two or more than four models; SLERP with other than two; a delta method without `--base`; unknown method;
weight count or sign errors; any difference in `model_type`, `architectures`, hidden/layer/head/intermediate/vocab
sizes, `head_dim`, tied embeddings, expert count or `quantization` config; differing tensor names; differing tensor
shapes (reported by tensor name); differing tokenizer files (SHA-256 of `tokenizer.json`, `tokenizer.model`,
`vocab.json`, `merges.txt`, `added_tokens.json`); integer or quantized tensors (dequantize first).

## Report

`merge_report.json` (format `orvlet.model-merge-report`) lists every tensor with `maxRelativeDifference` (the largest
`||theta_i - ref|| / ||ref||` over merged-in models, where `ref` is the base, else the first model) and
`mergedRelativeShift`, sorted largest first, plus `layerMaxDifference` aggregated by `layers.N.` index. The CLI prints
the five most-different tensors.

## Verification

`python3 -m unittest tests/test_merge_row2786.py` (hand-computed values for each method, file round trips, report
ordering, every refusal). `tests/run_merge_real_row2786.py` merges a real Qwen3-0.6B with noise-perturbed copies by all
six methods and loads each result with mlx-lm (receipt `docs/parity-workstreams/receipts/n5-20261031/2786/`).

## Limits

Perturbed copies stand in for fine-tunes; no merged model's task quality is measured. Quantized checkpoints and LoRA adapters (row 2004) are out of scope; inputs with different float dtypes are read as
float32 and written in the reference dtype.
