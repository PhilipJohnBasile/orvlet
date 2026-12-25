# Layer removal ranked by the user's own task loss (row 2793)

Status: implemented in the local training worker (`packages/desktop/native/train-worker/orvlet_layer_prune.py`).
Row text: removing layers is ranked by the loss increase on the project's own data rather than a generic score; the chosen
cut is shown with its predicted and measured quality change; a healing run restores a stated fraction of the loss.
Layers are required; attention-head removal is optional and is not built. Nothing here uses the network.

## Behavior

- Data: a local JSONL file (`text`, or `prompt` + `completion`, or `messages` rendered as plain role-tagged text) or a plain
  text file (one sample per non-empty line). Samples are tokenized with the checkpoint's tokenizer, truncated to
  `--max-length` tokens, and split deterministically into a ranking set and a held-out set (`--heldout-fraction`, default
  0.25, at least one sample each when there are two or more). Loss is token-weighted mean next-token cross entropy.
- Ablation: for each layer i the model is run with layer i replaced by an identity (hidden state passes through, KV cache
  untouched) and the ranking-set loss is recorded. `delta_i = loss_without_i - baseline`. Layers are ranked by ascending
  delta (cheapest to remove first). The identity replacement is removed afterwards; the model is never modified on disk.
- Cut selection for a target layer count (`--target-layers`, so `L - target` layers are removed), three modes:
  `rank` (the k smallest single deltas), `contiguous` (the window of k adjacent layers with the smallest summed delta),
  `greedy` (repeatedly remove the layer whose removal, given the layers already removed, raises loss least; re-measured
  each step). `--keep-first N` / `--keep-last N` exclude the first/last layers from selection.
- Predicted loss change = sum of the chosen layers' single-ablation deltas. Measured loss change = ranking-set and held-out
  loss with the whole cut applied at once (in memory) and again from the written pruned checkpoint. The report gives
  both and the difference, so interactions between layers are visible.
- Build: the kept layers, as contiguous `[start,end)` ranges, are passed to `orvlet_layer_stack.build`, which renumbers
  layers, rewrites `num_hidden_layers` and `layer_types`, and stages the output atomically. A `layer_prune_report.json`
  is written beside the weights.
- Healing (optional, `--heal-iters N`): an in-process LoRA (`--heal-rank`, `--heal-layers` last layers, Adam, learning
  rate `--heal-lr`) trained on the ranking set against the pruned checkpoint. Report: held-out loss before cut (baseline),
  after cut, after healing, and `fractionRestored = (cut - healed) / (cut - baseline)` on the held-out set (null when the
  cut did not raise held-out loss). The adapter is saved with `adapter_config.json`.
- CLI: `python3 orvlet_layer_prune.py --model DIR --data FILE --target-layers N [--mode ...] [--heal-iters N] --out OUT`.
  `--rank-only` prints the ranking and the proposed cut without building.

## Refusals (nothing is written)

Missing or empty data; fewer than one usable sample; target layer count not in `1 .. L-1`; selection constraints that leave
too few removable layers; an architecture with no `layers` list; existing output folder.

## Limits

Single-layer ablations ignore interactions, so the prediction is an estimate; the report shows its error. Quality is
measured only as loss on the supplied data, not on downstream tasks. Healing is a short LoRA; a stated fraction is a
measurement of that run on that data, not a guarantee. Heads and MoE experts are not pruned. Ablation assumes layers can be bypassed independently (true for the llama/qwen3
family); architectures that share state across layers are not detected.
