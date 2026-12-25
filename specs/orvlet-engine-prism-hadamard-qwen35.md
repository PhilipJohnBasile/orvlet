# Prism Hadamard Qwen3.5 packs (prism_hadamard_qwen35)

Status: text, vision, and bundled MTP v2 sidecar inference implemented in
`packages/desktop/native/orvlet-engine` (`NativePrismHadamard.swift`,
`NativePrismHadamardQwen35.swift`, `NativePrismHadamardQwen35Model.swift`,
`NativePrismHadamardBonsai25VLM.swift`, `NativeMTPHeadDraft.swift`). Qualified
artifacts include `prism-ml/Ternary-Bonsai-2-27B-mlx-2bit` revision
`fcba37d2117a7077eac6b613b2668d14d9779edd` (`model.safetensors` sha256
`130de5925082c168b7866b2e91b52e44abbafc99017e3ca352b77b5b55a269ed`) and
`prism-ml/Ternary-Bonsai-2.5-27B-mlx-2bit` (with FP16 vision tower and optional
`mtp/mtp-v2-head.safetensors` sidecar, sha256
`56bbaf0da659f7db9b5b8878d02088775ec8324fcf92dba450cd929fb3431885`). See
"Verification status" for what was run.

## Scope

The native MLX runtime loads `model_type: prism_hadamard_qwen35` folders: a
Qwen3.5 dense text network (`base_model_type: qwen3_5`; 64 layers of Gated
DeltaNet and full attention, hidden 5120) whose large projections are ternary
weights stored as MLX affine 2-bit, group 128, and folded into a rotated basis
by a signed block Hadamard transform. Registration follows
`qwen-text-architecture-compatibility.md`: one registration before readiness and
load, no `model_type` rewriting, the normal `LLMModelFactory` / `VLMModelFactory`
load paths.

Packs declaring `components.vision: true` with an admitted Qwen3.5 `vision_config`
and processor configuration (`preprocessor_config.json` or `processor_config.json`)
are admitted as MLX vision models (`NativePrismHadamardBonsai25VLM`) so images
and text both work natively through the pinned `MLXVLM.Qwen35` vision tower
(unrotated FP16 weights under `vision_tower.`) with rotated packed layers
installed only in `language_model.`. Text-only packs (`components.vision: false`
or no processor files) stay on the `.language` loader (`NativePrismHadamardQwen35Model`)
and refuse images. Packs carrying the separately published
`mtp/mtp-v2-head.safetensors` sidecar can enable speculative drafting by passing
the pack as `draftModel` (see `specs/orvlet-engine-bonsai-speculative-decoding.md`).
GGUF packs of the same weights are not this path.

The pack's `PACK-RUNTIME.md` says "text-only" and points at
`runtime/artifact.py:load_model`; the files at this revision are schema 2 with
a vision tower and that loader rejects them. Its working Python loader is
`runtime/vision_artifact.py:load_vl_model`, the parity reference below.

## Contract (`config.json`)

`NativePrismHadamardQwen35Contract` decodes `config.json` and throws
`CoreFailure(code: "invalid_model")` before any layer is constructed unless:

- `schema_version` is 2, `model_type` is `prism_hadamard_qwen35`,
  `base_model_type` is `qwen3_5`, `tensor_namespace` is `mlx-vlm-qwen3_5`,
  `gdn_activation_layout` is `grouped`, `hadamard_config` is `hadamard.json`;
- `components.text` is true and `components.mtp` is false;
- `quantization` is exactly `{bits: 2, group_size: 128, mode: affine}`;
- `text_config.model_type` is `qwen3_5_text`, `tie_word_embeddings` is false
  (top level and text), `mtp_num_hidden_layers` is 0, the layer schedule is
  linear attention except every `full_attention_interval`-th layer, and the
  linear value heads are a multiple of the key heads;
- `modules` lists unique packed module paths, each one of `lm_head`,
  `model.embed_tokens`, or `model.layers.N.` followed by `mlp.{gate,up,down}_proj`,
  `linear_attn.{in_proj_qkv,in_proj_z,out_proj}` (linear layers only) or
  `self_attn.{q,k,v,o}_proj` (full-attention layers only), with
  `dtype: float16`, a positive `block` equal to the transform contract's block
  size, and `embedding: true` exactly for `model.embed_tokens`.

Any other value is refused, never reinterpreted. An unpacked module (block 0)
is refused: no reviewed pack uses one.

## Transform contract (`hadamard.json`, Prism version 1)

`NativePrismHadamardManifest` is the engine's equivalent of the version-1
contract that MLX Swift forks call `PrismHadamardConfiguration` (no fork code is
used). It requires `prism.hadamard.version` 1, `transform`
`normalized-sylvester-walsh-hadamard`, `axis` `input-last-dimension`,
`sign_mode` `explicit`, a power-of-two `block_size` from 2 to 8192, unique
positive `sign_widths` divisible by the block, exactly
`sum(sign_widths)` `sign_values`, each -1 or +1, and `gdn_v_grouped: true`.
`weight_names` and `inverse_weight_names` must be duplicate-free and disjoint.

Directory admission (`NativePrismHadamardPreflight`, before any weight byte is
loaded into the model) then requires:

- `weight_names ∪ inverse_weight_names` equal to
  `language_model.<path>.weight` for exactly the config `modules`, and
  `inverse_weight_names` equal to the embedding's name only;
- the single `model.safetensors` header (no index, no other shards) to hold,
  for every module, `weight` U32 `[rows, input/16]`, `scales` and `biases`
  F16 `[rows, input/128]` and `signs` F32 `[input]`, with `input` one of the
  sign widths and divisible by the block; rows and input must match the
  Qwen3.5 text geometry of that projection;
- every module's stored `signs` tensor (read from the file: 4 bytes × width)
  to equal the manifest's sign vector for its width, value for value.

The prepared contract is bound to that one load (task-local), and the model
constructor refuses to build without it, so no other path can construct this
architecture without admission.

## Numerics

Weights are never transformed at load: the pack stores `W' = W · D · H`
(`D = diag(signs)`, `H` the orthonormal Sylvester Hadamard matrix applied in
independent blocks of `block` along the input axis). At inference:

- **Packed linear** (`NativePrismHadamardLinear`, a `QuantizedLinear`
  subclass): `x ← float32(x) * signs`; reshape to `[-1, block]`;
  `hadamard_transform(scale: 1/sqrt(block))`; reshape back; cast to the input
  dtype; then MLX `quantized_matmul(transpose: true, group_size: 128, bits: 2,
  mode: affine)` on the stored weight, scales and biases. So `W' · (H D x) = W x`.
- **Packed embedding** (`NativePrismHadamardEmbedding`, an `Embedding` that
  conforms to `Quantized`, so the generic quantization pass skips it): gather rows, `dequantize` (group 128, 2 bits), cast to float16,
  then the inverse `(float32(e) H) * signs` cast back to float16.
  `asLinear` (a tied head; unused here) rotates `x` forward and multiplies by
  the stored table.
- Same op order and dtypes as the bundled runtime's `fwht`/`Packed`.

Everything else is the pinned stock `Qwen35Model` (MLXLLM): norms, rotary
position, Gated DeltaNet, attention and MLP math are unchanged and run in the
basis of the original model. The GDN value heads in the pack are already in
the grouped order that the pinned Gated DeltaNet kernel computes
(`hk = hv / (Hv / Hk)`), so no GDN permutation is applied (applying one would
permute an already grouped activation a second time).

The pack keeps all norms and the GDN recurrent tensors in float32 and the
packed scales in float16, so activations, keys and values are float32 after the
first norm. The memory estimator prices this family's key/value cache and
convolution state at 4 bytes per element (`KVCacheGeometry`), 128 KiB per token
for the 16 full-attention layers at full precision.

The four-projection fused GDN input path declines these layers (it accepts only
exact `QuantizedLinear` instances, and `in_proj_a/b` are float), so the rotation
is never bypassed.

## Decode step

The registered model is `NativePrismHadamardQwen35Model`
(`NativePrismHadamardQwen35Model.swift`): the pinned stock `Qwen35TextModel`
under `language_model` (the pack's tensor namespace, so sanitize, the strict
weight update, caches, prompt preparation and every multi-token forward are the
stock model's), with the stock top-level model's conventions (Qwen 3.5 tool
calls, tagged reasoning, one-token native cache rewind, LoRA layer list for the
adapter refusal). Only a plain one-token decode step runs through the engine's
own `NativePrismHadamardDecoder` (`NativePrismHadamardDecode.swift`); the
DFlash target adapter accepts this class like `Qwen35Model`.

The engine step runs when all hold, and otherwise the stock decode runs
unchanged: one sequence of one token, no input mask, no model state (MTP
emission and similar), a `KVCacheSimple` for every full-attention layer and a
populated, unpadded `MambaCache` for every Gated DeltaNet layer (the stock
decode's own mask checks), and a step prepared for the current modules. Module
replacement (`invalidateCompiledTraces()`, as adapters and capture hooks do)
drops the prepared step until the model is prepared again.

It computes what the stock compiled decode computes, from the same loaded
arrays, with exact rewrites only:

- every packed input is rotated once and shared by the projections that read it
  (q/k/v, qkv/z, gate/up), where the stock layers rotate it per projection;
- the sign vector of a rotation that follows an RMSNorm is folded into that
  norm's gamma at load (and into the columns of the float GDN gates
  `in_proj_a/b`, which read the same normed row), and the down projection's
  signs into the up projection's rows (negated scales and biases): for
  `s = ±1`, `(a·b)·(c·s) = ((a·b)·c)·s` bit for bit;
- the float16 scales and biases of the packed projections are widened to
  float32 once at load (`precast`), where the stock path widens them on every
  call because the activations are float32; MLX then runs the same quantized
  matmul kernel on the same values;
- optionally, sibling projections run as one concatenated quantized matmul
  (`concatenate`; per-row results are independent of the row count);
- optionally, fused kernels (`NativePrismHadamardKernels.swift`) replace a chain
  of stock launches each: residual add + RMSNorm + rotation; SiLU(gate)·up +
  rotation; attention output·sigmoid(gate)·signs + rotation; the GDN gated
  norm·SiLU(z)·signs + rotation; and the GDN convolution, SiLU, q/k norms,
  gates and delta-rule update in one launch. They keep the chain's float32
  operations in the chain's order where its kernels fix it (MLX's `rms_looped`
  and `rms_single_row` reduction partitions, `hadamard_n`'s radix-16, 16, 4
  butterflies, the depthwise convolution's tap order, and the MLX core sequential
  gated-delta reduction on its supported head shapes).

Every rewrite is checked bit for bit against the stock decode
(`NativePrismHadamardDecodeTests`, `NativePrismHadamardKernelTests`). The
segments between key/value writes are traced with MLX `compile` like the stock
decode's. Since MLX 0.32.3 a compiled trace's fused kernels do not round exactly
like the same operations run one primitive at a time (on the synthetic test pack
the stock decode compiled versus eager differs by at most 5.4e-6 in logits and
4.3e-6 in cache states). The default step (compiled, no fused kernels) is
therefore checked bit for bit against the compiled stock decode; the uncompiled
step (`compiled: false`) and the fused GDN step (`gdnStep`, whose kernel
reproduces the eager operation chain) are checked bit for bit against the stock
decode with compilation switched off (an opt-in test, because the switch is
process-wide) and within 2e-5 of the compiled stock decode. The fused RMSNorm
rounds its output product in the order of the RMSNorm kernel MLX picks for the
width (`(gamma · inv) · v` for `rms_looped` above 4096, `gamma · (v · inv)` for
`rms_single_row`), as measured on the pinned metallib. `ORVLET_ENGINE_PRISM_DECODE=stock` in the engine's environment keeps
the stock decode (rollback); nothing else is read from the environment.

## Tokenizer, template and stopping

The folder's `tokenizer.json` and `chat_template.jinja` load through the
engine's normal tokenizer and template path. The template's
`enable_thinking` switch follows the request (off unless asked); its
`reasoning_effort` default (`xhigh`, which adds a system line when thinking) is
the template's own. Generation stops on both `generation_config.json` ids,
248046 `<|im_end|>` and 248044 `<|endoftext|>`, which the pinned factory reads
from that file; no architecture patch rule is added for this family
(`orvlet-engine-architecture-model-patches.md` keeps that table to pinned
registry markers). Tool calls use the Qwen 3.5 XML format and `<think>` tags
the Qwen reasoning protocol, both declared by the stock model.

Since row 2987, `NativeMLXTokenizer.orderedToolsValue` and `TemplateCompatibility`
preserve canonical/insertion key order (`sort_keys=False`) when serializing tool
schemas, matching Hugging Face `transformers` on tool prompts (16/16 exact prompt
ID matches against `refs.json`).

## Prompt reuse across turns

The 48 Gated DeltaNet layers keep a recurrent state that cannot be rewound, so the generic
prompt reuse would keep nothing and every turn would prefill the whole conversation again. This
family is the qualified hybrid in `native-sampling-cache-qualification.md` ("Qualified hybrid
prompt reuse"): on a language-loader load with a full-precision upstream cache, a serial chat
turn keeps its prompt with the prompt-end recurrent state and up to two recurrent checkpoints at
the last complete prefill-chunk ends. The next turn of the same partition that repeats the
prompt replays it; one that extends it resumes at the latest checkpoint inside the shared
prefix and prefills only the rest, with output identical to a cold prefill. At this geometry a
checkpoint is the 48 layers' float32 state, 48 × (3 × 10,240 × 4 + 48 × 128 × 128 × 4) bytes
(about 157 MB); the kept entry reserves its two checkpoints besides its key/value bytes.
Kept hybrid entries are memory-only (no cold snapshots, no saved slots).

## Half-precision attention (operator opt-in)

By default the 16 full-attention layers keep float32 keys and values (128 KiB per token) and run
attention in float32, as the bundled runtime does. With `ORVLET_ENGINE_FLOAT16_ATTENTION=1` in the
engine's environment, a language-loader load of a model that computes in float32 (its geometry
prices cached elements at 4 bytes: this family) at the default full-precision cache, without
another cache mode, paging, decode batching, adapters, draft or MTP models, wraps the model in
`NativeHalfPrecisionKVModelAdapter`: every full-attention cache becomes a
`NativeHalfPrecisionKVCache` that stores keys and values in float16 and computes the attention in
float16 (queries cast with them, so MLX never widens the cache back to float32), returning float32
to the layer. The recurrent layers and everything else are unchanged. Keys, values and the prefill
scores the estimator prices drop to 2 bytes per element (64 KiB per token); the convolution and
recurrent state keep their float32 price. The load's cache identity is `float16-attention-v1`, so
kept prompts never mix with the float32 cache's. This leaves the reference's numerics (measured
differences are recorded with the setting's evaluation); it is off by default.

## Refusals

Loading this family refuses, with a message naming the reason:

- trained adapters (LoRA/DoRA wrap the projections and would multiply the
  stored rotated weights by an unrotated input);
- load-time weight quantization (`weightBits`);
- images when loaded text-only (a pack with `components.vision: false`, no
  processor metadata, or forced text-only via quantized KV cache / `textOnly`).

## Precision policy and parity reference

The engine process starts with `MLX_ENABLE_TF32=0`. MLX's own default is 1: on
an M5-class GPU it then runs float32 prefill matmuls, quantized matmuls with a
float32 input and attention on the reduced-precision NAX path
(`bonsai2/load/scripts/tf32_probe2.py` measured relative errors near 4e-4
against float64 for 2-bit `quantized_matmul` with N ≥ 12288, and 3.5e-3
absolute for float32 SDPA, versus 3e-6 and 2e-6 with TF32 off). In addition,
MLX core 0.32's `gated_delta_chunk_size(int T)` dispatches its chunked NAX
kernel (`gated_delta_fused_nax_16`, using hardware TF32 matmuls) for `T > 8` on
M5-class GPUs without checking `MLX_ENABLE_TF32`. To keep `MLX_ENABLE_TF32=0`
effective on multi-token prefill without altering single-token decode (`T == 1`),
multi-token forwards (`T > 8`) on Prism Hadamard models bind
`OrvletGatedDeltaKernel.$useOrvletKernel = true` when `MLX_ENABLE_TF32 == "0"`
and no explicit caller override is set. Parity is therefore judged against the
bundled runtime run with `MLX_ENABLE_TF32=0`.

The pinned MLX Swift (0.31.6, MLX core 0.31.1) and the bundled runtime's MLX
(0.32.0) differ in kernels, not math: 0.32.0 rewrote the RMSNorm kernel's
register use, routes small-M prefill `quantized_matmul` through a split-K kernel
(`qmm_splitk`, e.g. the 1024-row `k/v_proj` at 10-way split) and adds
`qmv_wide`; the pinned Swift Gated DeltaNet
kernel sums `state · k` with Kahan compensation where mlx-lm sums directly, and
scales its queries by `pow(128^-0.5, 2)` rounded in float32 (one ulp below
1/128); the Swift rotary layer uses the fused RoPE kernel where mlx-vlm applies
M-RoPE with explicit cos/sin (identical positions on all three axes for text).
These change float32 rounding and accumulation order, so greedy sequences can
part only where the reference's top-2 logit gap is within that noise.

Acceptance for this artifact: for the 8 reference prompts (16 cases, thinking
off and on) the engine's prompt ids equal the reference's, and its greedy ids
equal the reference's, or the first divergence is at or after token 64 with the
reference's top-2 gap at that step recorded; the same final answers on 20
GSM8K items; coherent answers with thinking on and off; no change for
Qwen3-0.6B-4bit and Qwen3.5-0.8B loads.

## Verification

Unit tests (no model): `NativePrismHadamardTests` — transform orthonormality
and inverse, equality with a float64 Sylvester reference, fixtures generated
with the pack's bundled reference codec (`Tests/scripts/make_prism_hadamard_fixture.py`:
`codec.transcode` for packing and `runtime.fwht`/`runtime.Packed` outputs),
dense-equivalence of the packed linear and embedding, manifest and contract
refusals, and that fused GDN projection declines these layers.

Opt-in real-pack test: `PrismHadamardRealPackTests`, enabled by
`ORVLET_PRISM_HADAMARD_PACK=<folder>` and
`ORVLET_PRISM_HADAMARD_REFS=<refs.json>` (and run with `MLX_ENABLE_TF32=0`).
It adds the folder read-only as a library folder (the engine refuses symbolic
links in a model's path), loads it through `EngineModelHost` and the loopback
chat API, then compares prompt ids, greedy ids (the host's request path with
literal input ids) and first-step logits per case, and writes a JSON receipt.
Optional variables add the sorted-key tool render
(`ORVLET_PRISM_HADAMARD_SORTED_TOOL_REFS`), GSM8K answers
(`ORVLET_PRISM_HADAMARD_GSM8K`, `ORVLET_PRISM_HADAMARD_GSM8K_DATA`) and prefill
taps for a layer-by-layer comparison (`ORVLET_PRISM_HADAMARD_TAPS`). A CPU-only
test in the same suite checks the template ids without loading weights.

## Verification status

Executed on an Apple M5 Max (128 GB, macOS 27.0.1) with `MLX_ENABLE_TF32=0`
against `prism-ml/Ternary-Bonsai-2-27B-mlx-2bit@fcba37d2…`.

- Unit tests: 12/12 pass. The transform is bit-identical to the bundled
  runtime's `fwht` in float32 and float16; the packed linear is bit-identical
  for one row and within 2.4e-7 (float32) or one float16 ulp for two and three
  rows (MLX 0.32.0 routes those through `qmv_wide`); a synthetic pack through
  admission, the registered constructor and the strict loader matches a dense
  stock model within 7.3e-6 logits over prefill and compiled decode.
- Reference prompts (8 prompts, 16 cases, greedy, up to 128 tokens, literal
  reference prompt ids through `EngineModelHost`'s normal request path): 16/16
  greedy sequences identical to the bundled runtime; first-step top-10 ids
  identical, largest logit difference 5.2e-5.
- Template: 14/14 tool-free prompts tokenize identically; the 2 tool prompts
  equal the sorted-key (plain Jinja2) render, and greedy decoding of the
  engine's own render gives the reference's ids.
- GSM8K (first 20 test items, thinking off, 512 tokens): 20/20 identical
  greedy sequences and answers (19/20 correct in both runtimes).
- Chat API: coherent answers with thinking off and on (reasoning returned).
- Logits are not bit-identical: the embedding outputs are bit-identical, but
  the first normalized input (layer 0's RMSNorm, last position) already differs
  in the last bit in 1,791 of 5,120 values. Recomputing it with MLX 0.32.0
  gives the reference value exactly, and 0.32.0 changed that kernel
  (`rms_norm.metal`); both results are equally close to float64. Over all packed-linear inputs the relative
  difference then stays below 3e-5, and the last logits row below 7e-5.
- Speed (release binary, exclusive lane, `bench --prompt-tokens 512
  --max-tokens 128 --runs 5`, about 470 prompt tokens and 68 to 109 answer
  tokens per run): prefill median 221 tokens/s (213 to 230), decode median
  44.1 tokens/s (41.8 to 44.2), peak Metal allocation 8.56 GB.
- No change for Qwen3-0.6B-4bit (language loader) and Qwen3.5-0.8B (vision
  loader): the architecture-patch real-model test gives identical answers,
  token counts and greedy continuations on the base and changed builds.
- Not run here (Bonsai 2): quantized key/value caches, prompt-cache persistence
  and decode batching with this family.

Executed on Apple M5 Max (128 GB, macOS 27.0.1) with `MLX_ENABLE_TF32=0`
against a local `Ternary-Bonsai-2.5-27B-mlx-2bit` pack (row 3341;
receipts under `docs/parity-workstreams/receipts/row3341-bonsai25-20261221/`):

- Unit/synthetic suites (serial on `lane.sh gpu`):
  `NativePrismHadamardBonsai25Tests` (4/4 synthetic pass: vision admission,
  vision weight routing, `.vision`/`.language` readiness and fail-closed VLM
  registration, synthetic 31-tensor `mtp/mtp-v2-head.safetensors` staging and
  greedy parity on both `NativePrismHadamardQwen35Model` and `MLXVLM.Qwen35`),
  `NativePrismHadamardTests` (12/12 pass), `NativePrismHadamardDecodeTests`
  (pass), `NativePrismHadamardKernelTests` (6/6 pass, all bit-identical `0.0`),
  `NativeMTPChainDrafterTests` (3/3 pass).
- Template parity (`PrismHadamardRealPackTests/chatTemplateRendersTheReferencePromptIDs`):
  16/16 exact prompt ID matches (`equalReference: true` on all 16 cases,
  including `p7-tools-nothink` 306 tokens and `p7-tools-think` 342 tokens).
- Real-pack text + chat parity (`PrismHadamardRealPackTests/realPackLoadsThroughTheEngineAndMatchesTheBundledRuntime`):
  loaded through `EngineModelHost` as `.vision` with paired text container
  (`capabilities: ["text", "tools", "reasoning", "vision"]`), 4/4 loopback chat
  turns HTTP 200 `finish_reason: "stop"` (thinking off and on), 16/16 template
  exact, 16/16 greedy token-for-token exact (`firstDivergence: null` across all
  16 cases), 16/16 first-step top-10 ID exact (`max abs logit diff 0.01821`).
- Real-pack vision (`NativePrismHadamardBonsai25Tests/realPackVisionLoadsAndDistinguishesColors`):
  loaded as `.vision` (`MLXVLM.Qwen35`, 921 MB FP16 vision tower, rotated text
  projections), distinguished solid red (`"Red"`) and solid blue (`"Blue"`)
  256×256 PNGs via `/v1/chat/completions`.
- Real-pack decode parity (`PrismHadamardDecodeRealPackTests/engineStepMatchesThePinnedDecodeOnTheRealPack`,
  release, `ORVLET_PRISM_DECODE_SKIP_CONCAT=1`): `engine` `0.0` max abs logit
  diff and `engine+fused` `<= 1.57e-5` (within `2e-5` compiled rounding bound),
  exact argmax agreement `25/25`, `20/20`, `48/48` across `p2-code-nothink`,
  `p4-system-think`, `p8-long-nothink`. Note: optional `concatenate: true`
  (`engine+concat`, off by default) passed in a combined debug process earlier
  (`0.0` / `1.57e-5`) but hit `kIOGPUCommandBufferCallbackErrorTimeout` on
  standalone runs.
- Release decode profile (`PrismHadamardDecodeRealPackTests/decodeStepProfile`,
  exclusive `lane.sh run`, context 128, 5 rounds): `stock` 37.5 tok/s
  (26.63 ms), `engine-mirror` 38.1 tok/s (26.25 ms), `engine` 48.2 tok/s
  (20.76 ms), `engine-fused` 51.3 tok/s (19.49 ms).
- Real-pack bundled MTP v2 sidecar (`NativePrismHadamardBonsai25Tests/realPackBundledMTPv2SidecarPreservesGreedyParityAndMeasuresSpeed`,
  release, exclusive `lane.sh run`): 18/18 exact lossless greedy token-ID and
  text matches across `vision` and `language` targets at `draftTokens = 1, 2, 3`
  (3 prompts, 128 max tokens); see `orvlet-engine-bonsai-speculative-decoding.md`
  for per-depth acceptance and M5 Max tok/s numbers.
- Not run for Bonsai 2.5 here: GSM8K 20-item run, Electron UI end-to-end,
  quantized KV caches, decode batching, offline/network-disconnected launch.

## Attribution

The pack is Apache-2.0 (Prism ML; NOTICE asks for "Created using Bonsai by
Prism ML." when redistributing; built from Qwen3.8-27B, Apache-2.0, Alibaba
Cloud). Orvlet does not redistribute the weights and copies no Prism ML code;
the bundled Python runtime (MIT) is used only as an external reference to
generate test fixtures and parity receipts.

### Fused decode verification (row #2549)

Each fused operation is compared for exact equality with its pinned MLX
operation chain at decode geometry. This includes the gated delta state,
convolution history and the output before the Hadamard transform wherever
the kernel exposes it. A precision or compiler change requires reproducing
the intermediate operation's rounding in the kernel.

For the 16-key-head, 48-value-head Prism geometry, the pinned runtime selects
MLX core's sequential gated-delta kernel. Its four products per SIMD lane use
ordinary accumulation. Using the compensated fallback kernel's order here
changed the output by up to 3.73e-9 and the recurrent state by 1.19e-7.
The kernel tests require exact output, state and convolution history at
4, 8 and 32 value rows per threadgroup. A forced fallback uses its own
operation chain.

## Bonsai 2.5 vision and bundled MTP v2 contracts (row 3341)

The official pack declares a Qwen3.5 base, `components.vision`, and `vision_config`. The native
engine validates that the vision output width matches the language hidden width and that the
required vision geometry fields are positive (`NativePrismHadamardBonsai25VLM.admit`).
`NativePrismHadamardBonsai25VLM.register()` registers `"prism_hadamard_qwen35"` in
`VLMTypeRegistry.shared` (fail-closed: refuses construction outside an active
`NativePrismHadamardPreflight.loading` call with matching `config.json` digest) and registers a
`VLMProcessorLoadingResolver` mapping `"prism_hadamard_qwen35"` to `Qwen3VLProcessor` (with
config-derived fallback matching `Qwen35ProcessorLoadingResolver`).

`NativePrismHadamardBonsai25VLM.readiness(family:data:hasProcessor:)` returns `.vision` in
`NativeModelReadiness.assess` only when `family == "prism_hadamard_qwen35"`, processor metadata is
present, and both `NativePrismHadamardQwen35Contract` and `NativePrismHadamardBonsai25VLM.admit`
succeed; text-only packs (`components.vision: false` or missing processor metadata) keep `.language`
unchanged. `EngineVisionLoader.load(_:loader: .vision)` delegates `"prism_hadamard_qwen35"` loads
to `NativePrismHadamardBonsai25VLM.load(_:)`, which runs `NativePrismHadamardPreflight.loading`,
verifies the `model.safetensors` header contains unrotated floating-point vision weights under
`vision_tower.` (or `model.visual.`, with collision refusal) and both vision and language branches,
loads via `VLMModelFactory.shared._load`, and wraps the processor through
`NativeCheckpointImageProcessor.wrap`.

The official separately published `mtp/mtp-v2-head.safetensors` has 15 modules and 31 tensors.
It contains eight 4-bit affine projections (group 32) and seven floating norms (preshifted, no
`+1` offset). `NativePrismHadamardBonsai25VLM.discoverHead(in:geometry:)` checks the exact key
set, geometry, dtypes, byte ranges, contiguous payload and symlink-free path without loading
weights, recording the normalized `mtp.*` rename map. `NativeMTPHeadDraft.isSource` recognizes a
`prism_hadamard_qwen35` folder carrying `mtp/mtp-v2-head.safetensors`, and `NativeMTPHeadDraft.load`
slices those 31 tensors on CPU via `NativeSafetensorsSlice`, re-verifies file identity, renames
them to `mtp.*`, and stages a private temporary `qwen3_5_mtp` folder (`mtp_num_hidden_layers: 1`,
`quantization: {group_size: 32, bits: 4}`, `preconvertedNorms: true`) for `MTPDrafterModelFactory`.
Both `NativePrismHadamardQwen35Model` and `MLXVLM.Qwen35` conform to `OrvletMTPQwenTargetSource`
so the drafter shares the target's rotated embedding and `lm_head`; `NativeDFlashMLXTarget`
preserves the vision target's `modelState` (`ropeDeltasKey`) alongside `mtpEmitFlagKey`, and
`NativeGDNRecurrentReplay` covers both `NativePrismHadamardQwen35Model` and `MLXVLM.Qwen35`.

Source: [Prism ML Bonsai 2.5 MLX pack](https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-mlx-2bit).
