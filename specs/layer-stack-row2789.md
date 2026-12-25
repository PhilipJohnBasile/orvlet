# Layer stacking and depth up-scaling (row 2789)

Status: implemented in the local training worker (`packages/desktop/native/train-worker/orvlet_layer_stack.py`).
Row text: "A recipe repeats or reorders chosen layer ranges of one local checkpoint into a deeper model, shows parameter and
memory growth before building, and the built model loads and answers before and after an optional healing LoRA."
Nothing here uses the network; layer blocks are copied byte for byte.

## Behavior

- Input: one local checkpoint folder (`config.json`, one or more `.safetensors`, tokenizer files) and a recipe: an ordered
  list of `[start, end)` half-open layer ranges (for example `[[0,20],[8,28]]` on a 28-layer model gives 40 layers, layers
  8-19 appear twice). Ranges may repeat, overlap and run in any order.
- `plan(model, recipe)` writes nothing. It returns source and built layer counts, the output layer order, parameter and
  weight-byte totals before and after (and the growth), and per-token KV-cache bytes before and after when the config
  gives the head layout. Parameter counts are stored tensor elements (a quantized checkpoint counts packed words and
  scale/bias tensors, as stored).
- `build(model, recipe, out)` renumbers every `<prefix>.layers.N.*` tensor to its new position, copies all other tensors
  (embeddings, final norm, head) unchanged, rewrites `num_hidden_layers` (top level or `text_config`) and, when
  present, remaps the per-layer `layer_types` list, copies tokenizer and generation files, and writes
  `layer_stack_report.json` (recipe, order, plan). Tensor bytes are streamed one tensor at a time, dtype preserved, so
  peak memory is one tensor. The output is staged as `<out>.partial` and renamed last; an existing output is never
  overwritten and a failure leaves nothing behind. The output is a single `model.safetensors`.
- CLI: `python3 orvlet_layer_stack.py --model DIR --range 0:20 --range 8:28 [--plan-only] --out OUT`.
- Healing: the built model is an ordinary checkpoint, so the existing LoRA path (`orvlet_train.py` or `mlx_lm lora`)
  trains an adapter on it unchanged. Duplicated layers share no weights after the build, so the adapter treats them as
  independent layers.

## Refusals (nothing is written)

Empty recipe or empty range; non-integer, negative, reversed or out-of-range bounds; a checkpoint with no
`<prefix>.layers.N.` tensors, with more than one layer prefix, with non-contiguous layer indices, or whose layer count
disagrees with `num_hidden_layers`; `layer_types` whose length disagrees with the layer count; existing output folder.

## Limits

Copying layers does not preserve model quality; the stacked model usually degrades until healed. Models that tie
cross-layer state (shared KV between layers, per-layer sliding-window schedules not described by `layer_types`) are not
detected beyond the checks above. Tied depth-dependent settings other than `layer_types` are left as in the source.
