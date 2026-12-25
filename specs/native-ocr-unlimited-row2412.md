# Native OCR with Unlimited-OCR (rows 2412 and 2714)

Status: implemented in the engine CLI (`orvlet-engine ocr`); see the receipts under
`docs/parity-workstreams/receipts/row2412-20261105-n9-ocr/` (Unlimited-OCR 1) and
`docs/parity-workstreams/receipts/row2714-20261109-o-media/` (Unlimited-OCR-2) for what was run.

## Scope

A document-OCR checkpoint runs on the native Swift/MLX path with no Python at run time. The
checkpoint is `baidu/Unlimited-OCR` in the MLX MXFP8 build `mlx-community/Unlimited-OCR-mxfp8`
(MIT licence). Its language model uses ring sliding-window attention (R-SWA): the whole prompt is kept,
and generated tokens share a ring of 128 slots, so key/value memory stays bounded however long the page
text is. That is the model's sparse attention. `baidu/Unlimited-OCR-2` replaces the ring with DASH
block-sparse attention and page-aware rotary positions; the same command loads it (section "Unlimited-OCR-2").

## Documented MXFP8 build

The published pack is already MXFP8. The recipe it came from, for rebuilding or auditing:

1. Start from `baidu/Unlimited-OCR` (bf16 safetensors).
2. Quantize only the language model (attention, dense MLP, routed and shared experts, embedding,
   `lm_head`) and the 2048-to-1280 projector with `mode: mxfp8`, `bits: 8`, `group_size: 32`
   (E8M0 scales, no biases). The SAM ViT-B and CLIP-L towers, the MoE router and the norms stay bf16.
3. `config.json` carries `"quantization": {"mode": "mxfp8", "bits": 8, "group_size": 32}` and
   `model_type: "unlimited-ocr"`.

The loader refuses any folder whose `model_type` is not `unlimited-ocr`, and quantizes a module only when its
`<path>.scales` tensor exists, so a mixed pack loads exactly as stored. Weights live under
`$ORVLET_LOCAL_MODELS_DIR/mlx-community--Unlimited-OCR-mxfp8` and are never committed.

## Architecture

- SAM ViT-B (12 blocks, window 14, global attention at blocks 2/5/8/11, decomposed relative position
  bias) then two stride-2 convolutions: 1024x1024 view to 16x16x1024.
- CLIP-L (24 layers) reads the SAM map as its patch embedding; its features and the SAM map are
  concatenated (2048) and projected to 1280.
- DeepSeek-V2 style language model: 12 layers, 10 heads of width 128, RoPE base 500000, layer 0 dense,
  layers 1-11 MoE with 64 routed experts (top 6, softmax, no renormalisation) plus 2 shared experts.
- Page layout: global view 1024x1024 (padded with the mean colour) gives 16x17 rows plus a separator
  (273 tokens). A page over 640 px on a side is also cut into a 640 px tile grid (2 to 32 tiles,
  closest aspect ratio); each tile contributes a 10x10 block and every tile row ends with a newline row.
  The prompt is `<bos>` then the image rows, then `prompt`, with the tokenizer rule below.
- Decoding is greedy. Generation stops at the end-of-sequence token or the token limit.

## Page admission

Admission reads only the encoded image header, before the model loads and before any view is resized or
turned into a tensor. A page is refused with `page_too_large` (exit status 3) when any budget is exceeded:

| Budget | Flag | Default |
|---|---|---|
| Source pixels as decoded | `--max-source-pixels` | 40,000,000 |
| Image placeholder tokens the page expands to | `--max-image-tokens` | 4096 |
| Pixels of all RGB views (global plus tiles) | `--max-payload-pixels` | 1024^2 + 32 x 640^2 |

The error names the page size, the token or pixel count and the budget, and says that nothing was sent to the
model. A control run of the same page under a raised budget must succeed.

## CLI

`orvlet-engine ocr --model <folder> --image <file> [--prompt <text>] [--max-tokens <n>] [budget flags]`
prints one JSON object (`orvlet.ocr.page`) with `text`, token counts, the tile grid and timings, or an
`orvlet.ocr.error` object with `code` and `message`.

## Accuracy check

`ocr-accuracy.py` in the receipt scores character and word error rate against the known text of a fixed set of
rendered pages, for the native engine and for the same checkpoint in mlx-vlm on the same Mac. Results are
recorded in the receipt, not in this spec.

## Unlimited-OCR-2

`baidu/Unlimited-OCR-2` (MIT) loads from the folder as published: bf16 safetensors with PyTorch names, no
conversion step and no Python. The loader moves the language model under `language_model`, stacks each
layer's 64 expert matrices into one switch layer, keeps the SAM and CLIP towers, the projector and the two
separator rows, and drops what inference never reads (the training-time `indexer` projections and position-id
buffers). The vision towers, tiling and the MoE language model are those of Unlimited-OCR 1; the tile limit of
a single page is 16. `config.json` must carry the reviewed `sparse_attention_config` (`training_stage: dash`,
`dash_stage0: head_cls`, both rotary modes `page2d`, resampled token frequencies, an index width equal to the
attention head width, sparse attention on every layer); anything else is refused at load with the reason.

Prompt: `<bos>`, then for every page `<PAGE>` and its image tokens, then the instruction (default
`Multi page parsing.`, the instruction the checkpoint was trained with). One page is read with tiles; several
pages are read as one global view each, so the model sees the whole document in one prompt (`--crops on|off`
forces either). At most 64 pages per call; every page passes the admission budgets above on its own.

Rotary positions (`page2d`): each token has a page bucket and an offset inside it. Bucket 0 holds the first
token and the instruction; page k of the prompt and page k of the answer share bucket k, and an answer page
continues counting where its prompt tokens stopped. Of the 64 frequency pairs of a 128-wide head, 63 turn with
the offset (base 10000, resampled across the 63) and one turns with the page folded modulo 2 (base 256), so it
marks "same page or neighbouring page". The same tables rotate the attention queries and keys and the router's.

DASH attention, per layer, for the prompt and for every decoded token:

1. Router keys and queries: two 1280-to-128 projections of the layer input, each RMS-normalised with a learned
   gain, rotated like the attention heads.
2. Key blocks of 32 tokens each get one summary: softmax pooling of the block's router keys against the learned
   `head_cls` vector.
3. A query scores only blocks at least 4 blocks behind its own (the local window covers the rest), and only
   blocks holding image tokens of its own page; a query with no page (the instruction) or no such block may
   score every remote block.
4. The best 16 scores, scaled by the layer's trained temperature, go through 1.5-entmax; the first 12 are read.
   Each read block adds a bias `log(max(p, floor))` centred on the mean of the read set.
5. Attention then covers the newest 128 tokens (no bias) plus the read blocks (with their bias). Where the two
   overlap the local window wins. The prompt is processed in chunks of 1024 queries.

The key/value cache keeps every token (float32, grown 256 tokens at a time), the router keys and one summary per
complete block, so a decode step scores at most one summary per block and attends through a mask.

Decoding is greedy with two rules from the reference deployment: the page guard (end of sequence is refused
until every prompt page has its `<PAGE>` section; a section at `--max-page-tokens`, default 20000, moves to the
next page or ends; a marker beyond the last page ends the output) and the repeat rule (`--no-repeat-ngram`,
default 35: a token that would repeat a 35-gram inside the last 128 generated tokens, 1024 for several pages, is
refused; 0 turns it off).

Output: `text` is Markdown per page (page markers and the `<|ref|>...<|det|>...` layout tags removed; tables stay
as the HTML tables the model writes, which Markdown renderers show), `pageTexts` the same per page and `rawText`
the decoded tokens. `--output <file>` writes the Markdown. `--job <folder>` runs one media tool job
(`orvlet.media-tool/1`, document modality, `specs/media-tool-routes.md`): the page images named by `request.json`
become `out/page.md`, with a `report.json` (model, token counts, timings, peak memory).

Correctness is checked against the published PyTorch code on the same page (`reference_run.py` and `compare.py`
in the row 2714 receipt): prompt ids, per-layer hidden states of the prompt, layer 0's read blocks, the first
logits and the generated ids.

## Not covered

- The engine HTTP API does not call this path. The desktop app reaches it through the Create tab's Document to
  Markdown route for Unlimited-OCR-2 (`specs/model-watch-oct-2026.md`, "Native routes").
- Unlimited-OCR-2: no window scheduling for documents longer than one prompt, no extraction of figure crops
  (image regions are dropped from the Markdown), no MXFP8 pack of this checkpoint (it runs in bf16, about 6.7 GB).

## Page views

A page is decoded to eight-bit RGB the way the Python reference reads it: JPEG through libjpeg (islow DCT, fancy
upsampling, the decoder the CLIP image path uses), other formats from their stored RGB with alpha dropped (a
premultiplied transparent page is flattened on white instead). The global view fits the page into 1024x1024 with
the fitted side and the centring offset rounded half to even, then pads with grey 127 (PIL `ImageOps.pad`). Tiles
come from one resize of the whole page to the tile grid. Both resizes use Pillow's bicubic arithmetic (22-bit fixed
point coefficients, horizontal pass then vertical pass, eight-bit rounding between them), so the views equal the
reference views bit for bit; the row 2714 receipt compares them.

## Tokenizer

The checkpoint's `tokenizer.json` declares a Metaspace pre-tokenizer over a byte-level (GPT-2 alphabet) BPE vocabulary with
no space-marker entries. The Python reference therefore drops spaces and merges each whitespace-separated word
alone: `"Free OCR. "` gives `[21431, 119316, 16]`. The engine's own encoder (`NativeUnlimitedOCRTokenizer.swift`)
does the same, and the receipt compares its ids with the reference. The generic Swift tokenizer traps on this
file, so it is not used.

Unlimited-OCR-2 publishes a different `tokenizer.json`: a sequence of three regex splits (digit runs of up to
three, CJK runs, then words with their leading space, punctuation runs and whitespace) followed by a byte-level
step. The engine chooses the encoder from the file: with that pre-tokenizer it applies the same splits, keeps
added tokens such as `<PAGE>` whole, and merges each piece, so `Multi page parsing.` gives
`[37460, 4366, 76466, 16]` as in the reference; the Metaspace file above keeps the word-by-word rule. Decoding maps the byte-level alphabet back to UTF-8 (reference output shows the raw
`Ġ` / `Ċ` markers; the engine emits real spaces and newlines).

## RoPE base

`config.json` lists `rope_theta: 500000`, but the reference runtime (mlx-vlm) rotates the 128-wide heads with base 10000 and
produces correct text; a base of 500000 gave an immediate end-of-sequence in the engine, with hidden-state drift growing
with position. The engine uses 10000 and ignores the config value. The receipt holds the per-layer comparison.
