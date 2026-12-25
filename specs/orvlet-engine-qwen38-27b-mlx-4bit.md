# Qwen3.8-27B (MLX 4-bit) in the Orvlet Engine

Part of the Orvlet Engine (`specs/orvlet-engine.md`). This spec records what the engine does with
one checkpoint, `mlx-community/Qwen3.8-27B-4bit` at revision
`10c35caafbb80f7dc6a7a432cdd11af10a6d4818`, through its normal model-load path, the two
engine changes this checkpoint needed, and how support is verified. It qualifies this checkpoint
only. Other Qwen3.5-family sizes, quantizations and packs keep their own records.

## The checkpoint

- `model_type` `qwen3_5` (`Qwen3_5ForConditionalGeneration`, image-text-to-text), converted with
  mlx-vlm 0.6.8 (model card). License `apache-2.0` (model card metadata); base model
  `Qwen/Qwen3.8-27B`.
- Three safetensors shards, index `total_size` 16,054,262,240 bytes, 2,180 tensors:
  `language_model.model.*`, `language_model.lm_head.*` and a 27-layer BF16 `vision_tower.*`.
- Text (`text_config`, `qwen3_5_text`): 64 layers, every fourth one full attention
  (`full_attention_interval 4`, 16 full-attention layers) and the other 48 Gated DeltaNet linear
  attention; hidden 5120, 24 query heads, 4 key/value heads, head size 256, vocabulary 248,320,
  trained context 262,144 tokens, interleaved M-RoPE sections `[11, 11, 10]` on a quarter of each
  head, base 10,000,000. `output_gate_type: "swish"` names the same SiLU gate the Qwen3.5 gated norm
  already applies, so it changes nothing.
- Weights: affine 4-bit, group 64, BF16 scales and biases for every projection, the embedding and
  the untied output head. The convolution weights are already in MLX layout.
- `text_config.mtp_num_hidden_layers` is 1, but **no tensor in the checkpoint as published is an
  MTP tensor** (the index and the three shard headers name none, and there is no
  `mtp.safetensors`). Without a sidecar the engine's native MTP head refuses this folder ("no
  completed native MTP sidecar", `specs/orvlet-engine-mtp-speculation.md`) and generation is
  plain autoregressive decoding. The owner's installed folder additionally carries an
  `mtp.safetensors` sidecar (the 31 tensors of `mlx-community/Qwen3.8-27B-MTP-4bit` renamed
  with an `mtp.` prefix, values unchanged; `docs/parity-workstreams/receipts/qwen38-20261026/`).
  With it, the native MTP path loads on the vision loader: greedy output is identical to
  ordinary decoding, essay-prompt acceptance is about 0.75 / 0.55 / 0.47 per candidate at
  depths 1–3 (0.81–0.91 on the receipt's shorter prompts), and unseeded batched MTP decodes
  faster than plain decoding in the release engine. Round costs and the same-Mac referee:
  `specs/orvlet-engine-mtp-speculation.md` ("Round scheduling and measured overhead") and
  `docs/parity-workstreams/receipts/qwen38-mtp-20261027/`.
- End-of-generation ids from `generation_config.json`: 248046 (`<|im_end|>`) and 248044
  (`<|endoftext|>`).

## Normal load path

- **Discovery.** A complete folder in Orvlet's models folder (`orvlet/<folder>`) or in a library
  folder is a `chat` entry with capabilities `text`, `vision`, `tools` and `reasoning`, format `mlx`,
  `4-bit`, context 262,144. Hidden files (the Hugging Face CLI's `.cache` folder) are not counted in
  its size.
- **Loader.** The folder has a `vision_config` and processor configurations, so the vision loader
  serves it (`MLXVLM.Qwen35`, `specs/orvlet-engine-vision.md`). A quantized key/value cache or
  load-time weight quantization still switches it to the text loader, which refuses images.
- **Chat template.** The checkpoint's `chat_template.jinja` renders every turn:
  - Thinking is off unless the request asks (`chat_template_kwargs.enable_thinking` or
    `reasoning_effort`, `specs/orvlet-engine-cache-and-reasoning.md`). Off renders
    `<think>\n\n</think>\n\n` after the assistant header; on renders `<think>\n` and the template's
    own default effort (`xhigh`), which adds its system sentence. The engine does not pass reasoning
    levels to this template, as for every non-Harmony model.
  - Earlier assistant turns keep the template's `<think>` block (its `preserve_thinking` default).
  - Tool schemas reach the template as dictionaries whose JSON keys are sorted, as plain Jinja2
    renders them; transformers keeps insertion order instead. Tool prompts therefore differ in token
    order (not in content) from a transformers render. This is engine-wide and unchanged here.
- **Tool calls** use the template's XML format
  (`<tool_call>\n<function=name>\n<parameter=key>\nvalue\n</parameter>\n</function>\n</tool_call>`),
  parsed with the `qwen35` tool-call format into structured calls.
- **Images and video** go through the pinned `Qwen3VLProcessor` with the engine's own image
  preparation and video frame plan (`specs/orvlet-engine-vision.md`). One video per request, never
  with images.
- **Long context.** The admitted context follows the load profile and memory admission, up to the
  trained 262,144 tokens. Prompts longer than one prefill step (512 tokens by default) are prefilled
  in steps, so the unfused head-256 attention scores stay bounded at `[heads, step, length]`.
- **Memory.** Only the 16 full-attention layers grow with context: 16 × 4 × 256 × 2 × 2 = 65,536
  bytes per token at 16 bits. The 48 linear-attention layers keep a fixed state (about 154 MB).

## Changes

### 1. Library fit estimate for hybrid linear-attention MLX models

Discovery already carried each MLX entry's layers, key/value heads and head size, and the shared fit
estimate (`packages/shared/src/local-model-fit.ts`) multiplied all of them. For a checkpoint that
mixes full-attention and linear-attention layers this counted every layer as a growing cache: 64
layers, 262,144 bytes per token, four times the real cost (about 64 GiB instead of 16 GiB at the
trained 262,144-token window).

- An MLX catalog entry now also carries `kvBytesPerToken` when `KVCacheGeometry` (the same arithmetic
  the load path uses, `specs/orvlet-engine.md`) finds fewer full-attention layers than layers because
  of linear-attention layers, with no sliding-window layers, latent attention or pooled caches. The
  value is the 16-bit growth of the full-attention layers only. The fit estimate already prefers
  `kvBytesPerToken` over the shape product.
- The same value is added to a Browse result's `shape` when Details reads its `config.json`.
- Every other entry is unchanged: no field is added, so its estimate is the same product as before.
- The fixed linear-attention state is not part of the per-token figure; it stays inside the engine's
  reserved overhead, as before.

### 2. Literal-input qualification for vision-loaded models

The literal-input token qualification cell (`specs/orvlet-engine-performance-qualification.md`)
accepted only a serial MLX model loaded with the text loader. A text-only literal cell on a model the
vision loader serves runs the same host turn: its literal ids are text tokens, the cell cannot carry
an image, video or audio part, and the vision model's language path prefills them with text M-RoPE
positions. The cell now accepts such a model under the same conditions (serial turn, no draft or MTP
head, a declared vocabulary, the whole input and output allowance inside the context). Batched
loads, speculative paths and every other refusal are unchanged.

## Acceptance

Run against the scout's references (`qwen38/ref/refs.json`: mlx-vlm 0.7.8 on MLX 0.32.3, greedy
argmax in float32 over 8 prompts with thinking off and on, 128 new tokens; and two image prompts):

- Prompt rendering: the engine's template ids equal the reference ids for every tool-free case; the
  tool cases equal the sorted-key render.
- Greedy ids through the host's normal request path with the reference's literal prompt ids equal
  the reference for the 8 prompts. The pinned MLX core differs from the reference's, so where bit-exact
  logits are not reached, a sequence may part from the reference only at a step whose reference top-2
  gap is an exact or near tie, and at or after token 64; then the first 20 GSM8K test items (thinking
  off, greedy, 512 tokens) must give the same final answers as the reference loop.
- Both image prompts answer correctly (the chart's largest region and every region's value; the
  diagram's boxes and connections). A short synthetic video is described correctly.
- A tool prompt returns a structured call `get_weather` with `{"city": "Paris", "unit": "celsius"}`.
- A needle prompt of about 32,000 tokens returns the needle.
- Qwen3-0.6B-4bit and Qwen3.5-0.8B give identical answers before and after the change.

Opt-in test: `Qwen38RealCheckpointTests` (environment variables listed in the test) runs the
template, literal-id and chat checks on a local copy; it never downloads anything and skips without
its variables.

## Same-Mac referee: oMLX Lightning MTP + TurboQuant (row 2297, 2026-10-30)

`scripts/qwen38-engine-compare.mjs` gained an `omlx` arm and a token-accurate prompt budget. oMLX
runs from a private `--base-path` with `mtp_enabled`, `mtp_fixed_depth: 3`, `turboquant_kv_enabled`
and 4-bit KV; no machine-wide oMLX setting is read or changed. The model directory is a symlink shim
of the same weights folder **without** `model.safetensors.index.json`: mlx-vlm's index path loads
only the three declared shards and would never read `mtp.safetensors`, while the no-index path globs
every shard and binds `mtp.*`. No tensor was converted or downloaded. The installed oMLX is 0.7.3rc1
(build 3517); the row's 0.7.1 is not on disk.

Measured one engine at a time, greedy, thinking off, penalties 0, 128 new
tokens, medians of three runs. Prompt tokens are measured, not estimated: 16,086 and 32,361.

| Engine | decode 16K | TTFT 16K | decode 32K | TTFT 32K |
|---|---|---|---|---|
| Orvlet MTP depth 3 | 29.8 | 27.6 s | 20.7 | 65.0 s |
| oMLX Lightning MTP d3 + TurboQuant 4-bit | 48.9 | 21.6 s | 43.6 | 45.7 s |
| Orvlet plain | 29.5 | 21.7 s | 28.0 | 48.3 s |

- Depth 3 is level with plain decoding at 16K and **26% slower** at 32K; it also adds 27%/35% to
  TTFT. The direction is consistent with the four-row verify forward's per-row cost growing with
  the cache; this run did not instrument the round, so the split between verify cost and lower
  long-context acceptance is not measured here.
- oMLX is 1.64x faster at 16K and 2.11x at 32K. Its log shows depth-3 acceptance of 57-69% at
  2.2-2.6 tokens/cycle with TurboQuant 4-bit on 15 of the 64 cache layers. The engine's own
  depth-3 acceptance on this prompt was lower (about 0.47 per candidate on the 2026-10-27 probe),
  so both acceptance and verify cost point the same way.
- The Engine refuses native MTP together with TurboQuant KV (`EngineControl.swift`), so the oMLX
  combined path has no equivalent here.

**Measurement correction.** `--contexts` used to multiply by four characters per token. This
filler tokenizes at about 2.92, so the 2026-10-27 table's "16K" row was 22,083 prompt tokens (its
"4K" 5,488, its "1K" 1,353). New runs pass `--chars-per-token 2.92` and record the measured
prompt tokens; the old table's relative order at similar lengths stands, but its context labels are
not 16K/4K/1K.

Receipt: `docs/parity-workstreams/receipts/n1-20261030/2297/`.

## Verification status

Real app (2026-10-30): `tests/fixtures/qwen38-app-completion-real-app.row2310.mjs` ran in the built
desktop (`ef486bb8`, build 3): the Orvlet Engine listed and loaded
`mlx-community--Qwen3.8-27B-4bit` from the read-only model folder with its `mtp.safetensors` sidecar
(10.4 s, row read `MLX · 4-bit · 15.2 GB · 256K trained context`), added it as a provider, picked
the 4-bit model, set the composer to `Thinking: Off`, and completed one turn whose visible reply
was `APP2310OK` (first token 46 s, one model request). No reasoning block or tool markup appeared.
Engine/GPU identity, MTP speed and other rows stay with their own receipts.

## Not covered

- No draft-model, DFlash or prompt-lookup speculation for this folder: the vision loader refuses
  them (`specs/orvlet-engine-mtp-speculation.md`). Native MTP needs the `mtp.safetensors`
  sidecar described above; the published checkpoint alone does not contain it.
- Decode speed work: the vision loader's language path is uncompiled; speeds are recorded as a
  baseline only.
- Reasoning levels other than the template default: `Thinking: Off` is now proven in the app
  (row 2310); intermediate effort levels are not. Tool-schema key order is unchanged.
