# Importance-matrix GGUF quantization with tensor-type overrides (row 2805)

`orvlet-engine quantize` (specs/train-and-export.md) rounds weights without knowing which input channels matter. An importance
matrix records, for every block weight, how large the activations feeding each input channel are on text the user cares about;
quantization then spends its precision on the channels that carry the signal.

## Commands (no control channel, no network; absolute paths; outputs are written to `<output>.partial` and renamed)
- `orvlet-engine imatrix --model <f.gguf> --text <calibration.txt> --output <imatrix.gguf> [--context N] [--chunks N] [--threads N]`
  runs the text through the model in windows of `--context` tokens (default 512, 32 to 32768; at least two windows of text
  are required) and writes the sum of squared input activations of every `blk.*` weight matrix, per expert for routed
  mixture-of-experts matrices, with its row counts, in llama.cpp's GGUF imatrix layout (`<weight>.in_sum2`, `<weight>.counts`,
  `imatrix.datasets`, `imatrix.chunk_count`, `imatrix.chunk_size`), so files made by llama.cpp's own tool load too.
- `orvlet-engine quantize … [--imatrix <file>] [--tensor-type regex=type]… [--allow-requantize]`: the matrix file and the per-tensor
  overrides are the part specified in `specs/orvlet-engine-gguf-imatrix-quantize-row-2805.md` (reads llama.cpp's legacy `.dat` and GGUF
  imatrix files, patterns are regular expressions). This work adds `--allow-requantize` (`lab_gguf_quantize_requantize`), needed when
  the source is already quantized, and the commands below that produce and score a matrix. Without these options the command is
  exactly the old one.
- `orvlet-engine imatrix --perplexity --model <f.gguf> --text <held-out.txt> [--context N] [--chunks N]` scores perplexity on the
  second half of each window, the number that compares quantizations of the same model.

## Rules
- The calibration text is the user's file read from disk; nothing is uploaded and the matrix is a local file.
- Tensor-type and imatrix argument rules are those of the quantize spec named above.
- Weights are never downloaded or bundled.

## Calibrating on your own traces (row 2803)
`imatrix --traces <file.jsonl>` (and `--perplexity --traces`) replaces `--text`. Each line is `{"messages":[{"role","content"},…]}` with a
string or a list of text parts as `content`; a line needs at least one assistant turn, `tool` turns become user turns, empty turns are
dropped, and malformed lines are counted as skipped, not guessed. Every conversation is rendered with the model's own chat template
(`llama_chat_apply_template`, no Jinja; a model whose template llama.cpp cannot run gets `role: text` lines and the receipt says
`"format":"plain"`). At most 5,000 conversations and 4,000,000 characters are used. The rendered text is a temporary local file
beside the output and is removed afterwards. Receipts name the trace file and count conversations; they never contain trace text.

## Verification
`EngineImatrixQuantizeRow2805Tests` (argument parsing and validation) and the real run in
`docs/parity-workstreams/receipts/p4-spec-20261030/row2805` (collect, quantize three ways, read back tensor types, perplexity on held-out text).

## Measuring a quantization against its reference (row 2803)
- `orvlet-engine compare --reference <reference.gguf> --candidate <candidate.gguf> (--text <held-out.txt> | --traces <held-out.jsonl>)
  [--context N] [--chunks N] [--threads N]` loads both files at once and, on the second half of every window, reports the mean
  KL divergence `KL(reference ‖ candidate)` (temperature 1), both mean negative log-likelihoods (as perplexities), each file's
  next-token top-1 task score, and how often their top-1 tokens agree. The candidate and the reference must share vocabulary
  and tokenization, else the command refuses: divergences between different vocabularies are not comparable. Nothing is
  generated and nothing is written besides the one JSON receipt on stdout.
- The task score is `argmax(logits) == actual next token`, over the same held-out positions; it is strict, and the reference
  model's own score is always reported beside it.

## Ranking per-tensor bit choices from traces (row 2803)
- `orvlet-engine tensor-ranks --model <f.gguf> --imatrix <matrix.gguf> --output <ranking.json> [--base-type q4_k]
  [--upgrade-type q6_k] [--budget-bytes N | --budget-percent N] [--threads N]` reads every `blk.*.weight` matrix, dequantizes it,
  and measures the importance-weighted mean squared error at the base and upgrade types with `ggml_quantize_chunk` (the same
  quantizer the export uses) and the matrix's per-channel importance. Each tensor's rank is its error removed per extra byte;
  the command then promotes the highest-ranked tensors until the byte budget is spent and writes every tensor's rank, both
  errors, both sizes, its chosen type and an exact-match regular expression to `--output`. Routed-expert stacks are skipped
  here (their collector path is the imatrix one); the default budget is the base quantization's own size. Only two-dimensional
  weight matrices are ranked: one-dimensional tensors that end in `.weight` (layer norms and Qwen3-style QK norms, whose width
  need not fit a k-quant block) are skipped, not treated as matrices.
- `quantize --tensor-type` accepts up to 512 overrides, enough for a per-tensor selection on a 1.7 B model.

## The desktop surface (rows 2803 and 2805)
Model library → Train → "Quantize a GGUF (importance matrix, per-tensor bits, measured size and KL)" (`TrainGgufCalibrationRow2803.tsx`):
- Calibration: none, the project's own agent traces, or a text file.
  - "Gather this project's traces" (`gatherCalibrationTraces`) reads the project's Claude Code transcript JSONL
    (`~/.claude/projects/<project slug>/*.jsonl`, the workspace path with every non-alphanumeric character replaced by `-`) and its Orvlet session snapshots
    (`~/.orvlet/v2/sessions/<sha256(workspacePath)[:12]>/*.json`), writes `{"messages":[…]} ` JSON Lines under
    `<data>/training/calibration/`, and returns counts (conversations, characters, held out, per-source files). A person may
    choose another transcript folder instead. Conversation text never enters a receipt.
  - The measure splits the traces: every fifth conversation is held out from the importance matrix; a text calibration keeps
    the last quarter of its lines out. The built-in generic corpus (`genericCalibrationText`) is the comparison baseline.
    The held-out share must be long enough to score (the engine needs at least two full context windows of tokens): when the
    every-fifth share is under 6,000 characters and the calibration share stays at or above 6,000 characters without the
    longest remaining conversation, that conversation moves to the held-out share, repeated until the held-out share reaches
    6,000 characters. A corpus too small for both shares keeps the every-fifth split and the engine's refusal names the cause.
    A candidate GGUF written for one measurement row is removed whether its comparison succeeds or fails.
- "Measure presets" (`measureGgufCalibration`): for each selected preset it quantizes the model with no matrix, with the
  generic matrix (when traces are used) or the chosen text matrix, with the project-trace matrix, and — when ranking is on —
  with the trace matrix plus the ranking's per-tensor overrides. Every candidate is compared with the reference on the
  held-out text. The panel shows size, KL divergence, task score, the reference score and top-1 agreement per row, and the
  top of each ranking.
- "Quantize" runs the ordinary `exportGguf` job with the chosen calibration and overrides: the job builds the importance
  matrix from the chosen set (a step named in the job), quantizes with `--imatrix` and each `--tensor-type`, and allows
  requantizing an already quantized source, which is the only way to calibrate a model that ships quantized.

## Verification
`EngineImatrixQuantizeRow2805Tests` (argument parsing and validation), `EngineCalibrationMeasureRow2803Tests` (the new
commands' arguments), `ggufCalibrationRow2803.test.ts` (gathering, splitting, orchestration with a fake engine) and the UI
test beside `TrainGgufCalibrationRow2803.tsx`. Real runs are in `docs/parity-workstreams/receipts/w163-20261102/`.
