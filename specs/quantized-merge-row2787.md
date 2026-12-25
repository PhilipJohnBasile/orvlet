# Group-by-group quantized merge of MLX 4-bit checkpoints (row 2787)

Extends `specs/model-merge-row2786.md`. The merge math is the same; this path reads and writes the parents' packed MLX
quantization instead of dequantizing a whole checkpoint to 16-bit on disk.

## Behaviour

`orvlet_quant_merge.py` accepts two MLX-quantized checkpoints with the same `quantization` (`bits`, `group_size`) and
the same architecture, tensor names, shapes and tokenizer. For every quantized linear it reads the U32 packed weight,
scales and biases, then for a bounded chunk of rows:

1. dequantizes the chunk with `mx.dequantize` (group by group),
2. merges the chunk in float32 with the row 2786 method math (`linear`, `slerp` or `task_arithmetic`),
3. requantizes the merged chunk at the parents' group size and bit width and writes the packed words, scales and
   biases in the header's exact order.

Plain float tensors (norms, embeddings that were not quantized) are merged and written in the parents' dtype. Peak
memory is one chunk of rows plus both parents' tables, not two float model copies. The output folder carries the
parents' `config.json` (including `quantization`), tokenizer files and a `merge_report.json` with the merged group
count, chunk count and peak RSS.

Refusals (nothing is written): different quantization widths or group sizes, architecture/tensor/shape/tokenizer
mismatch, a base checkpoint with another quantization, an unsupported method, or an existing output folder. `chunkRows`
never changes the output bytes; the test suite proves that byte for byte.

## Verification

- `tests/test_quant_merge_row2787.py`: linear and weighted merges against the dequantized parents, chunk-size byte
  equality, task arithmetic on a quantized base, missing-scale and mixed-precision refusals.
- `tests/run_quant_merge_real_row2787.py`: two real 4-bit Qwen3-0.6B checkpoints merged with the grouped path and a
  naive 16-bit round trip; both scored on the same held-out text beside both parents.

## Not run

- Other merge methods (TIES, DARE, model stock) on packed weights: they need task-vector trimming over whole tensors,
  which this row's streaming path does not implement.
