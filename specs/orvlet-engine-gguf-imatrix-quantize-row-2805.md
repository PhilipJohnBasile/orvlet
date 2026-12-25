# Orvlet Engine: importance-matrix GGUF quantization with tensor-type overrides (row 2805)

`orvlet-engine quantize --input <16-bit.gguf> --output <file.gguf> --type q2_k|q3_k_m|q4_k_m|q5_k_m|q6_k|q8_0 [--threads N]` (specs/train-and-export.md) gains:

- `--imatrix <absolute file>`: llama.cpp's importance matrix, either the legacy `imatrix.dat` (entries of name, call count, per-column sums; the sums
  are divided by the count, as llama.cpp's own quantize does) or the GGUF form (`<weight>.in_sum2` and `<weight>.counts`; each count normalizes its
  expert's slice, a zero count means weight 1). The file is read in this engine, not by a tool: a damaged or empty file fails with a plain message
  and leaves no output. The matrix reaches llama.cpp's quantizer unchanged, which weights each row's rounding error by it.
- `--tensor-type <regex>=<type>` (repeatable, at most 64): tensors whose name matches the regular expression are quantized to that type instead of
  the one the preset would pick. Types: f16, bf16, q4_0, q4_1, q5_0, q5_1, q8_0, q2_k, q3_k, q4_k, q5_k, q6_k, iq4_nl, iq4_xs. The IQ1/IQ2/IQ3
  types are not offered. An invalid pattern fails in llama.cpp and the command exits 1 with its message.

The receipt printed on success adds `imatrix` and `tensorTypes`. The input and output rules are unchanged: absolute paths, the output ends in `.gguf`, never
overwrites the input, writes `<output>.partial` and renames it.

Making an importance matrix (running the model over calibration text) is not part of this row: bring a matrix from llama.cpp's `llama-imatrix`.

## Executed

`GGUFImatrixQuantizeRow2805Tests`: option parsing and refusals; on a real 16-bit GGUF (`bge-small-en-v1.5-f16.gguf`) with a synthetic matrix, the matrix
changes the Q4_K_M output at the same size, `attn_v=q8_0` makes it larger, and a damaged matrix or invalid pattern leaves no file.
