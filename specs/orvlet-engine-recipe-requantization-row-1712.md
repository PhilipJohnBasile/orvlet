# Disk-bounded per-path mixed-precision requantization (row 1712)

Status: feature contract. Supplements `specs/train-and-export.md` ("MLX quantize") and
`specs/omlx-custom-kernels.md`. It adds a recipe mode to the Engine's `quantize-mlx` command that
converts a checkpoint shard by shard, so a checkpoint larger than the free space of the output
volume can be converted, and a verifier that refuses an output whose recorded quantization does not
match its packed tensors.

Origin: the method follows two unpublished requantization toolkits by the same author
(group-by-group fetch, convert and delete with a free-space floor; a structural verifier with a
stale-metadata negative control) and `hy3-demolition-mlx`'s stream-requantize script (MIT). The
owner authorized reuse of his solely authored repositories in Orvlet on 2026-10-24; the Swift code
here is a new implementation, not a translation of those Python scripts.

## Command

```text
orvlet-engine quantize-mlx --recipe <recipe.json> --output <folder>
    (--input <local folder> | --repository <owner/name> --revision <40-hex commit>)
    [--imatrix <importance.safetensors>] [--free-disk-floor-gb N] [--hub-base <url>]
orvlet-engine quantize-mlx --verify <folder>
orvlet-engine quantize-mlx --collect-imatrix --input <folder> --calibration <text file> --output <file.safetensors>
```

`--recipe` cannot be combined with `--bits`, `--group-size`, `--oq-level`, `--mode` or
`--jang-profile`. All paths are absolute. `--free-disk-floor-gb` defaults to 20 (decimal GB) and is
measured on the output's volume.

## Recipe

```json
{
  "default": { "bits": 4, "group_size": 64 },
  "rules": [
    { "pattern": "lm_head", "bits": 8, "group_size": 64 },
    { "pattern": "model.embed_tokens", "bits": 8, "group_size": 64 },
    { "pattern": "model.layers.*.mlp.down_proj", "bits": 6, "group_size": 64 },
    { "pattern": "*.mlp.gate", "keep": true }
  ]
}
```

- A pattern matches a tensor's module path (its key without `.weight`) as a whole; `*` matches any
  run of characters, including dots. The first matching rule wins; `keep` leaves the tensor at
  source precision. A quantizable tensor no rule matches uses `default`; with no `default` it is kept.
- `bits` is one of 2, 3, 4, 5, 6, 8 and `group_size` one of 32, 64, 128. Optional top-level fields:
  - `scales_dtype`: `"float16"` (default, source dtype) or `"float32"` (promotes quantized `scales`
    and `biases` to `F32`, recommended for 8-bit sub-1B hybrid checkpoints to eliminate FP16 grid
    speculative tie flips).
  - `strip_prefixes`: optional list of tensor key prefixes (e.g. `["mtp.", "dspark."]`) stripped
    during target-only builds. Whenever a sidecar prefix is stripped, the converter strips the
    matching feature-enable fields (`num_nextn_predict_layers`, `mtp_num_hidden_layers`,
    `mtp_config`, `dspark_block_size`, `dspark_target_layer_ids`, `dspark_config`, both at top
    level and inside `text_config`) from `config.json` in the same pass so the checkpoint is never
    self-contradictory.
  Unknown keys, an empty pattern, or a rule with both `keep` and bits are refused.
- A tensor is quantizable when its key ends in `.weight`, it has at least two dimensions, a
  floating-point type, and its last dimension divides by the group size. A matched tensor whose last
  dimension does not divide is refused (the recipe is wrong), not silently kept. Other tensors
  (norms, biases, buffers) are copied unchanged.
- Sources are unquantized safetensors (an MLX or Hugging Face folder). A source that declares
  `quantization`/`quantization_config` or holds `.scales` tensors is refused, and so is a per-expert
  Hugging Face mixture-of-experts layout (`.experts.<n>.` keys), which the model's loader would
  restack across shards.

## Importance matrix (optional)

`--imatrix` names a safetensors file of one float vector per module path (`<path>` →
`[in_features]`), the mean squared input activation of that linear layer. When a quantized tensor
has a vector, each group's clipping range is chosen to minimize the importance-weighted squared
reconstruction error over the candidate ratios 1.00, 0.98, …, 0.80 of the group's half range
(around the group's midpoint), and the clipped weights are then quantized by `MLX.quantized`, so
the output is ordinary MLX affine data. A vector whose length differs from the tensor's last
dimension is refused. `--collect-imatrix` produces this file locally: it loads an unquantized text
model the Engine supports, replaces each linear layer by a recording layer, runs the calibration
text (each non-empty line, at most 256 tokens, at most 512 lines), and writes the per-path means.
Nothing is downloaded for calibration.

## Disk-bounded order (one owner: the command)

1. Remote: read the repository's file list at the pinned commit (refused unless the returned `sha`
   equals `--revision`; gated repositories are refused). Local: list the folder.
2. Fetch (remote) or copy-reference (local) the non-weight files: `config.json`, tokenizer and
   template files, `model.safetensors.index.json`. Weights are grouped by shard, in index order.
3. For each shard: if remote, check `free − shardSize ≥ floor`, then download it into
   `<output>.partial/.source/` and verify its SHA-256 against the listing (a mismatch fails the
   job). Read the shard's safetensors header, compute the exact output bytes the recipe produces
   for it (packed codes `n·bits/8`, scales and biases `2·(n/group)·dtypeBytes`, copies unchanged)
   plus 1 MiB of slack, and check `free − outputBytes ≥ floor`. Convert, write
   `model-XXXXX-of-YYYYY.safetensors` into `<output>.partial`, then delete the fetched source shard.
   A local source is never modified.
4. A check that fails stops the job with `insufficient_space`, naming the shard, the free bytes and
   the floor. Nothing is written past the floor. `<output>.partial` is removed on any failure
   (fetched shards with it).
5. Write `config.json` with `quantization` and `quantization_config`: the top-level `bits` and
   `group_size` are the recipe default (or the first rule's), and every quantized module path has an
   explicit `{bits, group_size}` entry. Write `model.safetensors.index.json`.
6. Run the verifier on `<output>.partial`. Only a passing folder is published atomically to
   `<output>` using macOS `renameatx_np(..., RENAME_EXCL)` (`EngineAtomicCheckpointPublisher`) so a
   concurrent destination creation is never silently overwritten or merged. Before mutating any
   existing metadata file (`config.json`, `model.safetensors.index.json`, manifests, recipes),
   `EngineAtomicCheckpointPublisher.assertSafeMutableMetadataFile(_:)` requires `st_nlink == 1` and
   that the path is not a symbolic link, preventing silent writes through hardlinks or symlinks into
   a parent checkpoint.

The receipt (`object: orvlet.quantize-mlx-recipe`) lists the source (folder, or repository and
revision), each shard's input and output bytes, free bytes before its fetch and after its deletion,
the floor and the lowest free value seen, tensors quantized per (bits, group size), kept tensors,
whether an imatrix was used and for how many tensors, the verifier result, and milliseconds.

## Verifier

`EngineQuantizationVerifier` reads only the safetensors headers and `config.json`:

- Safetensors `__metadata__` is validated explicitly on every shard: if present, it must be a JSON
  object mapping strings to strings (non-object or non-string values are recorded as mismatches
  rather than silently ignored), and any declared `"format"` field must be a recognized non-empty
  identifier (such as `"mlx"`, `"pt"`, `"flax"`, `"tf"`, or `"np"`).
- Every `X.scales` needs `X.weight` of type `U32` and `X.biases` with the scales' shape and type; the
  weight and scales agree on every leading dimension; and with the bits and group size recorded for
  `X` (its per-path entry, else the top-level values),
  `scales[-1] × group_size × bits == weight[-1] × 32`.
- A per-path entry recorded as quantized needs `X.scales`; an entry of `false` must have none.
- A `U32` `.weight` without `.scales` is a mismatch.
- Every tensor named in the index must exist in the shard it names.
- If `config.json` enables MTP/DSpark (`num_nextn_predict_layers > 0`, `dspark_block_size > 0`)
  while the folder carries neither sidecar weights (`mtp.safetensors`) nor embedded `mtp.*`/`dspark.*`
  tensors, the verifier reports a self-contradictory feature-config mismatch.

Any mismatch fails with `quantization_metadata_mismatch` and lists the first 20. `--verify <folder>`
runs the same check on an existing folder and prints the report.

## Limits

- The floor is a check before each fetch and each write, using the volume's available capacity;
  another process filling the disk between checks is not prevented.
- Peak memory is one shard plus its output.
- Recipe outputs use only MLX affine modes; MXFP4/NVFP4 recipes are not part of this row.
- The verifier proves metadata/shape agreement, not answer quality; the acceptance run reloads the
  output in the Engine and checks an answer.

## Verification

`RecipeRequantizationRow1712Tests.swift`: recipe parsing and refusals, pattern matching, exact
output-size prediction, the floor refusing a fetch and a write (injected free space), the local
shard-by-shard path with a reload, the verifier's negative controls (stale bits, wrong group size,
missing biases, `false` entry with scales, packed weight without scales), and imatrix collection
and weighted clipping on a tiny model. Real acceptance: `Qwen/Qwen3-4B` at a pinned revision
(8.04 GB in three shards) converted into a 7 GB APFS disk image whose free space is smaller than the
checkpoint, reloaded and answered by the Engine; receipts in
`docs/parity-workstreams/receipts/1712-recipe-requantization-20261024/`.

## Executed (2026-10-30)

The built engine (`packages/desktop/resources/orvlet-engine/orvlet-engine` 0.1.0, no rebuild) ran
the streamed case on real weights:

- Source: `~/.orvlet/models/mlx-community--Qwen3-0.6B-bf16`, 1,192,134,983 bytes, re-cut into four
  shards (1,192,134,832 bytes total, 310 tensors) by `make_fixture.py`. The loopback Hub fixture
  pinned the listing to a 40-hex revision and returned each file's SHA-256; the engine verified it.
- Volume: a 1,100 MB APFS sparse image with 1,147,838,464 bytes free — 44,296,368 bytes less than
  the checkpoint. Recipe: 4-bit/g64 default, 6-bit/g64 `down_proj`, 8-bit/g64 `embed_tokens`,
  layer 0 kept, floor 50,000,000 bytes.
- All four shards were fetched, converted and deleted (`deletedSource: true`); the lowest free value
  was 678,576,128; output 453,347,713 bytes; the internal verifier passed (4 files, 191 quantized
  tensors, 0 mismatches); 3.27 s.
- The output reloads through `mlx_lm` with 162 4-bit linears, 28 6-bit linears and one 8-bit
  embedding, and answers "Paris" for "The capital of France is".
- Negative controls: a tampered 6→4-bit per-path record fails `--verify` naming the recorded width
  and the packed shapes (the conversion path wraps the same report as
  `quantization_metadata_mismatch`); `--free-disk-floor-gb 0.6` on 662,560,768 free bytes stops
  before the first shard with `insufficient_space` and leaves no output or staging folder; an
  already-quantized source is refused.
- Not run on `huggingface.co`: this lane has no network, so the origin was a loopback fixture with
  the real bytes and checksums. The spec's 8.04 GB `Qwen/Qwen3-4B` case is not installed.
  Receipts: `docs/parity-workstreams/receipts/r2-20261030/1712/`.
