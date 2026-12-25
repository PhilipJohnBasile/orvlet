# EAGLE-3 draft-head speculation (row 603)

## Scope

The Orvlet Engine can draft for a local Qwen3 MLX text target with an installed EAGLE-3 draft head
in the `speculators` checkpoint layout (`config.json` with `speculators_model_type: eagle3` and one
`model.safetensors`). The target verifies every candidate through the same pinned
`MTPSpeculativeTokenIterator` as native MTP (specs/orvlet-engine-mtp-speculation.md). Only the
target's own samples are emitted. Nothing is downloaded at load, and no head is inferred from a
repository name.

## Head

- **Layer.** One Llama-style decoder layer. Its attention reads `concat(input_norm(embedding),
  hidden_norm(hidden))` (twice the hidden width) and writes the hidden width. With
  `norm_before_residual`, the normed hidden state is the residual.
- **Inputs.** `fc` fuses the concatenated residual streams entering three target decoder layers
  into the layer's hidden input. The layers are `eagle_aux_hidden_state_layer_ids` when the config
  names them, otherwise the `speculators` default `[2, L/2, L-3]` for an `L`-layer target.
- **Output.** `lm_head` scores a reduced draft vocabulary; `d2t` maps a draft id `d` to target id
  `d + d2t[d]`. `t2d` is not used.
- **Chaining.** The head proposes its argmax candidate. A chained step feeds the layer's own output
  (before the final norm) back as the hidden input and appends a tentative entry to the head's
  private key/value cache. Entry `p` pairs the target's hidden state at position `p` with the
  token at `p + 1`, at RoPE position `p`, as in training.
- **Rounds.** Like the Qwen3.5 MTP head, the first candidate of a round is the seed computed when
  the previous round was committed. Commit trims every tentative entry, re-runs the head over the
  verified tokens with the target's fused features, and seeds the next round. Depths 1–3 are
  supported (`maximumBlockSize == 4`).

## Target

The pinned Qwen3 MLX target is patched by `mlx-swift-lm-eagle3-features-qwen3-row-603.patch`, the
last step of the `mlx-swift-lm-layer-devices-qwen3-row-1194` manifest. It exposes
`orvletAuxiliaryHiddenLayers`. When that is set and a call opts in through `mtpEmitFlagKey`, the
forward pass also returns the listed residual streams, concatenated, under
`mtpLastHiddenStatesKey`. Every other call is unchanged, and emitting the features leaves the
logits bit-identical. The Engine sets the layers when it loads the head and clears them when the
head is replaced or unloaded. The attention-only Qwen3 cache verifies through the iterator's staged
rounds, so rejected positions never enter the target cache.

The head keeps a private cache and never reads the target's key/value state
(`requiresSharedTargetKV == false`), so the target emits no shared-K/V snapshot or source indices
for it. The pinned iterator's stale-shared-K/V invariant therefore applies only when a snapshot is
present; with none, the round proceeds on the hidden states alone. Orvlet carries that correction
as `mlx-swift-lm-mtp-iterator-sharedkv-row-603.patch`, the step after the row 504 depth patch in
the `mlx-swift-lm-mtp-iterator-depth-row-504` manifest. A drafter that does require shared target
K/V still fails closed into passthrough when the snapshot is missing, exactly as before.

## Admission and ownership

- A load names the head folder's catalog id in `mtpAssistant` together with `mtpDepth`, the same
  load fields a Gemma 4 assistant uses. A folder declaring `speculators_model_type: eagle3` takes
  this path, and only for a `.language` Qwen3 target. Like a DFlash 2 draft, the head folder needs no
  tokenizer of its own to be listed in the catalog.
- The head's config must declare a `Qwen3ForCausalLM` verifier and one layer without biases or
  RoPE scaling. Its `target_hidden_size` (or hidden size) must equal the target's hidden size, and
  its vocabulary the target's. The weights must be exactly the declared tensors, every shape
  checked. `d2t` must land inside the target vocabulary. Any mismatch refuses the load before
  serving.
- `NativeMTPModel` owns the head, its memory reservation (weights plus private cache) and its
  telemetry, as for the other MTP heads. Iterator state and the head cache are request-local.
- Sampled requests run through the verifier. Candidates are greedy and every emitted token is the
  target's own sample, drawn once per verified position, so the output distribution is the
  target's. The argument is the same as for the Qwen3.5 heads.

## Draft trees

After the Calibrate action has measured this Mac's costs for the loaded pair, greedy unseeded
requests verify a dynamic tree of the head's candidates instead of this chain; seeded and sampled
requests keep the chain (specs/orvlet-engine-dynamic-draft-trees.md).

## Verification

`NativeEagle3Row603Tests` use a tiny randomly initialised Qwen3 target and head. They require
greedy and seeded-sampled identity with ordinary decoding at depths 1–3, logits unchanged by
feature emission, and admission refusals for a wrong vocabulary, a wrong verifier architecture and
an out-of-range `d2t`. The real-model qualification uses `RedHatAI/Qwen3-8B-speculator.eagle3`
(Apache-2.0, revision `08610ffa`) on the installed `mlx-community/Qwen3-8B-4bit` and
`mlx-community/Qwen3-8B-bf16` targets. It checks greedy identity and acceptance and measures
throughput (`NativeEagle3Row603ModelTests`). The receipt is
`docs/parity-workstreams/receipts/ledger-close-20261017/row603.md`.
