# DFlash 2 speculative decoding (native MLX)

Status: implemented for Qwen2, Qwen3 and Qwen3-MoE MLX targets with attention-only layers,
for Qwen3.5/3.6 hybrid Gated-DeltaNet targets (`Qwen35TextModel`, `Qwen35Model`, `Qwen35MoEModel`)
through recurrent-state snapshots, and for dense Llama targets (Nanbeige) whose released draft
declares full-attention layers. Lossless top-p/top-k/min-p/penalty sampling and 4- or 8-bit
MLX-quantized drafts. It has been verified with tiny synthetic models and, for the Nanbeige pair,
against the released `kapitsaprime/Nanbeige4.3-33B-DFlash2` package on a locally converted 4-bit
`Nanbeige/Nanbeige4.3-33B` target (row 2156).

## What DFlash 2 is

Sources:

- Inco AI, "DFlash 2: Keep Drafting Parallel" (https://inco.ai/blog/dflash2/, August 2026).
- Inco AI, "Splash: A Local Engine Built Around the Model" (https://inco.ai/blog/splash/).
- The Splash source at github.com/incoai/splash, revision
  `f91c91e21dda483f8c59a248a444d0989a560d31`. The relevant files are
  `runtime/model/DFlashDraft.{hpp,cpp}`, `runtime/model/DraftCheckpoint.cpp`,
  `runtime/ops/DraftSelector.hpp`, `runtime/metal/kernels/decode/draft.metal`,
  `runtime/metal/kernels/decode/sampling.metal`
  (`draft_select_edges`, `draft_select_dflash`, `accept_sampled_lane`, `vocabulary_draw`) and
  `dev/tests/fixtures/model-configs/qwen3.8-27b/draft/config.json`.

DFlash 2 is a parallel block drafter. It is not a draft tree, and it is not an autoregressive
draft model.

1. **Block draft in one pass.** The draft's query block is `[anchor, mask × (block_size − 1)]`.
   The anchor is the last emitted token. The block uses the target's own token embedding and
   vocabulary head. Attention inside the block is bidirectional (`is_causal: false`). Every
   draft layer also attends to the verified context keys and values. Those keys and values
   come only from verified target hidden states. The released Qwen-family packages declare
   `sliding_attention` layers, so a block reads the last `sliding_window − 1` context rows; a
   package that declares `full_attention` (kapitsaprime/Nanbeige4.3-33B-DFlash2) reads every
   committed row instead. The hidden states of the target layers in
   `target_layer_ids` are concatenated, passed through `fc` and then `hidden_norm`. Each layer
   applies its own `k_proj`/`v_proj`, `k_norm` and RoPE.
2. **Two-tap dynamic convolution.** Each attention and MLP sublayer is wrapped by a depthwise
   convolution over the block. Its kernel is
   `base_kernel[stage, tap] + kernel_projection(normed)`, and each group of `conv_group_size`
   channels shares one dynamic value. Stage 0 prepares the sublayer input. Stage 1 finishes the
   output and adds the residual. Tap 1 reads the previous row, and row 0 has no previous row.
3. **Pairwise path selector.** Each proposal position *p* keeps the `selector_top_k` candidates
   with the highest draft logits from query row *p + 1*. Each candidate *b* with predecessor *a*
   gets the score `S(a, b) = U(b) + ⟨A(a) ⊙ H(h), B(b)⟩`. Here *U* is the draft logit, *A* and *B*
   are the predecessor and successor codebooks, and *H* is `candidate_selector.hidden_projection`.
   For position 0, the predecessor is the anchor. The walk picks the greedy maximum, with the first
   index winning ties. When sampling, it draws from `softmax(S / T)` over the candidates.
4. **Lossless verification.** The target verifies `[anchor, d₁ … d_k]` in one forward pass. A
   greedy request accepts a token while it equals the target's argmax. A sampled request accepts
   *d* when `u · q(d) < p(d)`, where *q* is the selector's sparse distribution. On a rejection, the
   correction is drawn from `max(p − q, 0)`, or from *p* when no residual mass is left. When the
   whole block is accepted, the bonus token is drawn from *p* of the last row.

## Integration in Orvlet

| Part | File |
| --- | --- |
| Selector, acceptance, decode loop (`NativeDFlashIterator`, a `TokenIteratorProtocol`) | `NativeDFlashSpeculation.swift` |
| Strict config/weight contract, MLX draft runtime, package load with memory lease | `NativeDFlashDraft.swift` |
| Qwen target adapter (hidden-state capture), request entry | `NativeDFlashGeneration.swift` |
| Wiring | `MLXEngine.swift` (`replaceDraft`, routing, status, unload), `NativeDraftModel.check` |

- **Draft slot.** A DFlash 2 package loads through the existing `draftModel` profile field.
  `replaceDraft` recognises it from `config.json`, using `architectures` or `dflash_config`, and
  stores it as `dflashDraft` instead of an autoregressive `NativeDraftModel`.
  `NativeDraftModel.check` refuses DFlash packages, so a package can never load as a plain Qwen3
  model. The loaded package's memory is reserved through `EngineGovernor.reserveModelMemory`: its
  weights plus a context bounded by the sliding window. Status reports the package ID, the
  proposals per block and the acceptance rate.
- **Discovery.** A released package holds only `config.json` and its weights (no tokenizer: it uses
  the target's). The library's completeness check (`HubModelFiles.complete`) accepts such a folder
  when its config is a DFlash package (`NativeDFlashDraftConfiguration.isDFlash`); every other folder
  still needs a tokenizer. Without this, `incoai/Qwen3.8-27B-DFlash2` was never listed and a load
  naming it failed with "The draft model … is no longer in the Library."
  (`DFlashPackageDiscoveryRow542Tests`).
- **Target loader.** A dense `qwen3_5` vision checkpoint keeps the ordinary VLM target when prompt
  reuse is off and a DFlash package is attached. Its text-only requests capture that target's residual features and
  carry its M-RoPE state; explicit text-only loads keep the LLM target. Other families retain
  their existing text-loader requirement. The autoregressive `NativeDraftModel.check` is skipped
  for the package. Loader identity and existing reload/preparation invalidation remain authoritative.
- **Selecting a package.** The library lists a package as `unsupported` (its readiness says it is a
  draft that needs its target), so the host's draft selection takes it on a separate branch: an MLX
  target may name any library folder that `NativeDFlashDraftConfiguration.isPackage` recognises,
  whatever the package's own storage format, and `LocalMLXModel.inspectDraftPackage` records its
  files, size and content identity (the same digest and identity cache as a model) without chat
  readiness or a tokenizer. The engine's load skips the autoregressive draft check for it; the
  package's own loader checks it in `replaceDraft`. Before this branch existed, every DFlash 2
  package was refused at selection (`unsupported` kind), at inspection (draft readiness) and at
  load (`NativeDraftModel.check`), so the path could not be reached from a load request.
- **Proposals per round (`draftTokens`).** Without `draftTokens` every round verifies the whole
  block (`block_size − 1` proposals). A load may set `draftTokens` from 1 to `block_size − 1`; the
  draft still runs its full trained block (its bidirectional block attention is unchanged), and
  only the first `draftTokens` tokens of the selector's path are verified, so the verify forward is
  `draftTokens + 1` rows. A value outside that range is refused with `invalid_input`. Reloading the
  same package with another `draftTokens` keeps its weights and reservation and changes only the
  count. Status reports the count in use.
- **Routing.** A request goes to `NativeDFlashGeneration` when all of these hold: it is a tool or
  plain-text request that the draft path accepts (no DRY, constraints, logprobs or raw prompt), it
  is not a harmony request, and it has no image or audio input. Greedy, temperature, top-p, top-k,
  min-p and repetition/presence/frequency penalties are all served losslessly.
- **Thinking requests (row 2205 + Phase 1 parity).** Plain-text and tool-protocol requests with thinking on are admitted when nothing in them needs in-loop reasoning forcing: no thinking budget or reserve, no reasoning loop or loop guard, and no response format (whose mask is gated on the reasoning closing, row 2210). When a tool-protocol request has a constrained tool-call grammar (`ToolCallConstraint`), the constraint processor is composed into `NativeDFlashSampling` alongside penalties and any response-format token mask so every verify row and every emitted token advances the processor state via `didSample(token:)` in exact emission order (never left on the stateless `pacing` chain). When the model has no reasoning config there is nothing to split, exactly as on the plain path. The route reproduces the plain path's visible split:
  the reasoning text is split from the answer by `ReasoningTextSplitter` in `serve` (starts-inside
  from `ReasoningControlProcessor.endsInside` over the prompt, a dedicated end-of-reasoning token
  counted from the iterator's emitted tokens, passed into `NativeGuardedToolStreamTask` for tool-protocol turns), streamed through `onReasoning`, and returned as
  the completion's `reasoning`. The reasoning token count is not reported on this route, the
  stop-thinking control is not armed (`control.begin(thinking: true, armed: false)`), and an
  engine-wide default thinking budget also keeps the request on the plain path (the route refuses
  thinking admission while one is set, because the plain path would force-close the reasoning).
- **GPU-side sampled acceptance (Phase 1 parity).** Sampled verification (`temperature > 0`, unseeded) MUST NOT copy the full `[K + 1, V]` Float32 probability tensor to CPU. `NativeDFlashAcceptance.sampledOnGPU` gathers only the `K` drafted token probabilities (`4 * K` bytes, `<= 64` bytes for `K <= 16`) to decide `accepted` with the exact same `u * q(d) < p(d)` rule, then computes the residual `max(p - q, 0)` and inverse-CDF draw on the GPU, transferring only the single selected token ID (`<= 8` bytes) back to CPU.
- **Non-flushing rollback on quantized/asymmetric caches.** When a speculative verifier rolls back rejected rows (`trim(_:)`), `NativeAsymmetricKVCache` and `NativeSnapMLACache` MUST decrement `tailCount` first and only decrement `quantizedOffset` if `n > tailCount`—never flushing unquantized tail tokens into quantized history before trimming.
- **Flint targets verify row-exactly (row 2205).** Flint's ordinary multi-token forward is not
  bit-identical to its one-token decode (row 2125: a bf16 router rounding flip moves logits by
  units), so an unmodified batched verify block cannot reproduce plain greedy decoding token for
  token. `NativeDFlashMLXTarget` installs `MLXRowExactQuantizedMatvec` on `NativeFlintModel` and
  runs a cached per-model bitwise probe comparing a single-pass row-exact verify forward
  (`NativeFlintModel.$rowExactVerify = true`: row-exact `MLXRowExactQuantizedLinear` projections,
  per-row-exact `NativeFlintRouter`, per-row `attendMixed` / sliding attention over the target
  caches, and unsorted `SwitchGLU` while `rows * topK < 64`) against sequential one-token forwards.
  When the probe proves exact bitwise equality, verify blocks run in one shared-weight forward;
  otherwise the adapter falls back to sequential one-token forwards (`verifiesPerRow`) so exactness
  is never compromised. All prompt chunks keep the ordinary prefill forward, including chunks within
  the verify bound. The resident megakernel is suspended for the adapter's lifetime
  (`NativeFlintModel.suspendMegakernel`), and default loads with a draft model attached keep Flint
  on the native path unless `profile.flintKernel == true`. "Token-identical" here is
  against plain decoding through the same native MLX one-token forwards and prompt schedule.
- **Request reporting (row 2979).** A drafted turn is reported like every other generation path:
  one `[orvlet-engine] request:` line on stderr at completion (prompt and reused token counts,
  draft acceptance, output tokens; never prompt or response content), and a streamed reply ends
  with the usage chunk including the draft acceptance counts. `NativeDFlashGeneration.serve`
  writes the line, so the DFlash, DSpark and MTP-head draft routes all report it.
- **Sampling controls (`NativeDFlashSampling`).** The plain MLX decode path is reproduced exactly:
  MLXLMCommon's `PenaltyProcessor` (from `GenerateParameters.processor()`, history = prompt plus
  every emitted token, its default 20-token windows), then `TopPSampler`'s filters in its order
  (top-p → min-p → top-k on temperature-1 log-probabilities; copied because they are private) or
  `CategoricalSampler`, then temperature. Verify row *r* is penalized with a processor copy whose
  history is the committed history plus `d₁ … d_r`, which is what plain decoding would see at that
  position. The draft's *q* gets the same processing: at position *p* the penalties apply to the
  candidates' own draft logits with the history plus the path chosen before *p* (the edge is then
  added), and the same filters and temperature run over the candidate set. Any *q* keeps acceptance
  lossless as long as *q* is the distribution the token was drawn from and the residual uses it;
  matching the processing only raises acceptance. A filtered *q* can hold zeros, and the walk never
  selects a zero-probability candidate. After each round the committed processor advances by the
  accepted tokens and the correction. Greedy requests with penalties take the penalized argmax on
  both sides.
- **Hidden-state capture.** The capture point for the output of target layer *L* is the input of
  layer *L + 1*'s `input_layernorm`. The adapter replaces that norm with `NativeDFlashCaptureNorm`,
  an `RMSNorm` subclass that carries the same weight. It records its input only while a task-local
  sink is set, so every other caller sees the original behavior. The DFlash reference indexes
  `hidden_states[layer_id + 1]` for this, verified against the released
  `kapitsaprime/Nanbeige4.3-33B-DFlash2` (`target_layer_ids: [1, 25, 49]`, capturing residual
  outputs of layers 1, 25 and 49 at `layers.{2, 26, 50}.input_layernorm`) and Qwen3.8/Flint
  checkpoints. Layer IDs that include the target's last layer are refused.
- **State ownership and rollback.** Each request creates a fresh target cache and a fresh draft
  context, except for prompt reuse on hybrid targets (row 2978, next bullet). This path does not
  use the automatic prompt cache. The invariant
  between rounds is that the target cache offset equals the draft context length, and both cover
  exactly the verified positions. Rejected rows are trimmed from the target cache. The draft only
  receives committed (verified) rows, so a rejection never reaches it. A mismatch ends the request
  with a recorded `provider_failure`.
- **Prompt reuse on hybrid targets (row 2978).** A completed DFlash turn on a hybrid target with
  a sliding-window draft may keep its prompt in the engine's hot prompt cache, under the draft
  route's own reuse key: the target cache rewound to the prompt's end (recurrent state restored
  from the prefill's prompt-end snapshot, attention trimmed), the recurrent checkpoints at the
  last complete prefill-chunk ends, the raw final logits row on the prefill's chunk schedule,
  and the captured feature rows the draft's window still needs at each kept checkpoint. A later
  turn whose prompt extends the kept one restores the latest checkpoint at or before the shared
  chunk-edge prefix, seeds a fresh draft context from the retained feature tail at its true
  positions, and forwards exactly the cold schedule's remaining chunks, so a greedy reply is
  byte-identical to a cold DFlash run of the same prompt (never claimed identical to plain
  decoding; row 2225). Dense targets, full-attention drafts, raw prompts and one-shot requests
  keep the fresh-state behavior above. Staging happens only after a turn completes; a failed or
  cancelled turn keeps nothing.
- **Across an engine restart (row 2143).** With the automatic prompt-cache tier on, a committed DFlash
  turn's kept entry (target KV, recurrent carriers and the retained feature rows) is also written to
  the shared-block cold tier under the same route key, and a DFlash turn with no hot entry of its own
  restores it before its take (`specs/orvlet-engine-cache-and-reasoning.md`, "Shared cold KV
  blocks"). The restored entry resumes exactly like a hot one, so the restarted reply equals the
  uninterrupted DFlash reply byte for byte.
- **Hybrid targets (recurrent-state snapshots).** A Gated-DeltaNet layer's conv and recurrent state
  (`MambaCache`) cannot be trimmed. Before every target forward the adapter keeps a reference to
  each `MambaCache`'s `state` arrays and `offset`. MLX arrays are immutable and the layer assigns
  new arrays, so this snapshot copies nothing. On a partial acceptance the adapter restores every
  snapshot, trims the whole verify block from the attention caches, and re-runs the target over
  only the kept rows (`[anchor] + accepted`) with capture disabled. A fully accepted block needs no
  rollback. The draft still receives the verify forward's feature rows for the kept prefix; under
  causal attention these equal the replay's rows. Replay was chosen over per-position
  intermediate states: the pinned Gated-DeltaNet kernel does not emit per-step states, and storing
  a `[Hv, Dv, Dk]` float32 state for every block position and layer would cost far more memory
  traffic than one short forward, which only runs when a block is partially rejected.
  A hybrid single-token verification forward returns no features when the next round does
  not need them. Singleton prefill captures real residual outputs through the public Qwen35
  capture interface, including compiled decode segments.
- **Recurrence-only rollback (Prism Hadamard Qwen3.5 targets).** For a `prism_hadamard_qwen35`
  target (Ternary Bonsai 2 27B; specs/orvlet-engine-bonsai-speculative-decoding.md) the adapter
  installs `NativeGDNRecurrentReplay`: each Gated DeltaNet layer's `conv1d`, `in_proj_a` and
  `in_proj_b` are replaced by capture modules with the same weights and the same computation that
  record their input (conv) or output (`a`, `b`) only while a task-local sink is set and only for a
  multi-row forward. A verify forward of at most 16 rows records them. On a partial acceptance the
  attention caches drop only the rejected rows (they keep the verified rows the verify forward
  wrote), and each GDN layer's conv state and recurrent state are rebuilt from the snapshot by
  running only the layer's own depthwise conv, SiLU, q/k RMS normalization and the pinned
  `gatedDeltaUpdate` over the kept rows' recorded inputs, in the GDN body's own order. The cache's
  `offset` moves only as the runtime's own forward moved it (the pinned mlx-swift-lm 3.32.3 GDN
  forward does not advance it), so the rebuilt cache matches a whole-model replay. No
  projection, attention or MLP re-runs. Prompt chunks of any length are never recorded.
  Layouts the replay does not cover (fused or quantized `in_proj_a`/`in_proj_b`) keep the
  whole-model replay; other hybrid targets keep it too unless a caller forces the replay on.
   The replay covers kept prefixes of two or more rows. A single kept row falls back to the
   whole-model re-run: its inputs were captured from a multi-row forward, whose matmul and
   general-body rounding differ from the single-row compiled decode by ~1e-3, so no replay from
   those inputs can match it, while the one-row re-run is exact and cheap. The whole-model
   re-run mirrors the verify forward's row-exact settings (rows 2166/2225): a multi-row re-run
   attends each kept row over exactly the cache a one-token decode would see and runs the Gated
   DeltaNet recurrence one step at a time past the fused limit, so the kept rows are recomputed
   with the same kernel shapes the verify forward used for them.
  Prompt prefill can include singleton chunks with actual captured features. The last round of
  a request (draft depth 0) does not commit its features, because no later round reads them.
- **Cancellation.** `next()` checks `Task.isCancelled` before each round and before
  verification. Drafting never changes committed state.
- **Power policy.** Each verification forward passes through `EnginePowerPacingProcessor`.

## Refusals

- A package is refused when any of these hold:
  - `architectures` is not exactly `["DFlash2DraftModel"]`. DFlash 1 is not supported.
  - `model_type` is not `qwen3`, or `dflash_config` is missing.
  - The RoPE type is not `default`, or `rope_scaling` is set.
  - `is_causal` is not `false`, `attention_bias` is set, the activation is not `silu`, or the draft
    ties its own embeddings.
  - The layers are not all the same kind, or a `sliding_attention` package disables
    `use_sliding_window` / omits `sliding_window`, or a `full_attention` package declares a window
    or enables `use_sliding_window`.
  - `output_multiplier` is not 1, or `tap_shift` is not 0.
  - `conv_kernel_size` is not 2.
  - `block_size` is outside 2–16 (2–8 on a dense Llama target), `selector_top_k` is outside
    1–64, or `sliding_window` is not larger than `block_size`.
  - `hidden_size`, `vocab_size` or `num_target_layers` differs from the target.
  - The mask token is outside the vocabulary, or `target_layer_ids` do not increase or name the
    last target layer.
- A checkpoint is refused when its tensor names are not exactly the Splash names
  (`layers.N.{input_layernorm, attention_conv, self_attn.{q,k,v,o}_proj, q_norm, k_norm,
  post_attention_layernorm, mlp_conv, mlp.{gate,up,down}_proj}`, `fc`, `hidden_norm`, `norm`,
  `candidate_selector.{hidden_projection, predecessor_codebook, successor_codebook}`), or when a
  shape or storage type differs.
- **Quantized drafts.** A package may declare MLX affine quantization in `quantization` (and/or an
  identical `quantization_config`): exactly `group_size` ∈ {32, 64, 128}, `bits` ∈ {4, 8} and an
  optional `mode` of `affine`. Per-layer overrides, other modes or widths, non-integer values, a
  disagreeing copy, or a group size that does not divide some projection's input width are refused.
  Then every projection (the ones Splash quantizes: both `kernel_projection`s, `q/k/v/o_proj`,
  `gate/up/down_proj`, `fc`, `candidate_selector.hidden_projection`) must be MLX-packed: `uint32`
  `weight` `[out, in·bits/32]` with floating-point `scales` and `biases` `[out, in/group_size]`;
  norms, base kernels and codebooks stay floating point. A partially quantized package is refused.
  `NativeDFlashDraftWeights.quantizing` is MLX's quantize-on-load conversion (`MLX.quantized` per
  projection) of a floating-point checkpoint. When loading a floating-point package on GPU with
  `MLXRowExactQuantizedMatvec` enabled and every fused draft projection aligned to the row-exact
  kernel (`k % alignment == 0`, `n % 8 == 0`, true for the released Nanbeige, Qwen3.8 and Flint
  DFlash 2 packages), `NativeDFlashDraftPackage.load` validates the raw floating-point checkpoint
  strictly first and then quantizes projections to 8-bit affine `group_size: 64` (`af8g64`,
  preserving dynamic-convolution and selector hidden fidelity within ~2% of BF16 while reading
  weights once per block; `ORVLET_DFLASH_DRAFT_QUANTIZE=4|8|off` overrides for A/B runs), wrapping
  quantized draft projections in `MLXRowExactQuantizedLinear` so multi-row block passes read
  weights once. Unaligned or tiny floating-point drafts stay floating point.
- A target is refused when it is not Qwen2, Qwen3, Qwen3-MoE, a Qwen3.5/3.6 hybrid model
  (`Qwen35TextModel`, `Qwen35Model` or its MoE subclass), or a dense Llama (`LlamaModel`, as the
  pinned runtime runs Nanbeige). Each cache entry must be a trimmable
  `KVCacheSimple`, and a hybrid target may also use exactly `MambaCache`. At least one attention
  cache is required, and hybrid caches must be fresh or consistently filled. Other hybrid families
  (for example Qwen3-Next, Falcon-H1, Granite hybrid) have not been reviewed and stay refused, as
  do rotating or quantized caches. A target is also refused when it does not run a 16-bit KV
  precision. Splash's shipped targets (Qwen3.8-27B, Qwen3.6-35B-A3B) are hybrid. Only the
  Qwen3.5/3.6 MLX classes above are accepted; no real checkpoint of either has run here.
- A dense Llama target is additionally admitted from its own config before any draft weight is
  mapped (`NativeNanbeigeDFlashAdmission`): it must be dense (no routed experts), have a consistent
  grouped-query head geometry, a draft of the same hidden size, vocabulary and layer count, capture
  layer ids inside the target, and a 2–8-row verify block.

## Differences from Splash (known)

- Splash quantizes BF16 draft projections to `af4g64` while loading. Orvlet defaults GPU on-load
  quantization to `af8g64` (`ORVLET_DFLASH_DRAFT_QUANTIZE=8` default; `4` or `off` for A/B runs)
  when every fused draft projection satisfies `MLXRowExactQuantizedMatvec.supports`, avoiding the
  ~25% 4-bit dynamic-convolution drift across 3-layer DFlash 2 blocks while keeping single-read
  `MLXRowExactQuantizedLinear` execution; unaligned floating-point packages run as stored, and
  pre-quantized 4- or 8-bit MLX packages run through `MLXRowExactQuantizedLinear` / `QuantizedLinear`.
- Full-attention drafts (`sliding_window: null`, such as `kapitsaprime/Nanbeige4.3-33B-DFlash2`)
  keep step-allocated per-layer KV buffers (`step = 256`) so `commit` and `blockHidden` write into
  pre-allocated capacity without concatenating the full context on every round.
- Fusions: q/k/v is one projection, as in Splash's `DraftCheckpoint.cpp` (context commits use a
  row view of its k/v part, so nothing is stored twice); gate/up is also one projection here.
  Splash's `draft_conv_phase` is ported as an MLX custom Metal kernel
  (`NativeDFlashDraftKernels.convolution`, one thread per block element, grid = total threads,
  fp32 accumulation) replacing seven generic operations per call; `fusedKernels: false` keeps the
  generic reference. Splash's split attention kernels (`draft_attention_bf16_split/_reduce`) use
  Metal 4 tensor ops (`matmul2d`) and fixed shapes and are not ported; attention uses
  `MLXFast.scaledDotProductAttention`, and q/k norm and RoPE use `MLXFast.rmsNorm`/`RoPE`.
- Splash's top-16 merge orders tied logits by lowest ID. Here, the top-k set at a tie on the k-th
  boundary comes from `argPartition`, and the order within that set is
  (logit descending, ID ascending).
- No batching across requests, no prefix-cache reuse of draft state, and no constrained
  (JSON-schema) decoding on this path.

## Startup gate (row 1976)

A loaded DFlash 2 package no longer serves requests on the strength of being loadable. `NativeDFlashStartupBenchmark`
measures two greedy runs on the loaded target and the package's own weights, alternating timed repetitions on fresh
caches: plain decoding (prefill plus one forward per token) and the real `NativeDFlashIterator` (prefill, draft blocks,
verify forwards and rollback). Each run prefills a deterministic built-in code probe when a tokenizer is supplied (up
to 96 tokens, never user text; falling back to 16 deterministic vocabulary ids without a tokenizer), synchronizes GPU
prefill and first-token emission outside the timed window so `namedModules()` adapter setup and `[N − 1, 1]` versus
`[N]` prefill chunking never bias the decode comparison, and times the remaining post-prefill decode steps over 24
total emitted tokens (synchronizing the GPU stream before stopping the timer so trailing async draft commits never bleed
across alternating runs). One warm-up of each path runs first, so kernel compilation and capture-norm installation are
not charged to either side.

`NativeDFlashStartupGate.decide` enables the draft only when all of these hold:

- both paths produced at least three valid, finite, positive timings (two are accepted by the rule itself for tests);
- both produced the same token count, at least eight;
- the median drafted time, times 1.05, is no larger than the median plain time.

Every other outcome — a tie, a loss, too few samples, a failed run, an incompatible target — records `disabled` with
the reason. A disabled or unmeasured gate is never served: `NativeDFlashAdmission.serves` is the single routing
condition, and a failed request falls through to the ordinary MLX decode path. The package's weights and reservation
stay loaded so the verdict remains visible; the benchmark never fakes a load and never treats a missing measurement as
a win. `NativeMLXStatus.dflashGate` reports the verdict, the reason and both measured rates.

The gate runs once per load, and again when a reload changes `draftTokens` (a different verify width is a different
measurement). An unchanged package keeps its verdict. Changing only the request does not re-measure.

**Acceptance tests** (`NativeDFlashStartupGateTests`, synthetic models and timings): the exact decision rule accepts a
5%-or-better win and refuses a tie, a loss, unequal token counts, too few samples, non-finite or non-positive timings;
`NativeDFlashAdmission.serves` refuses nil and disabled gates and admits an enabled gate only for a request the draft
path accepts; the real benchmark on a tiny target returns finite measured rates; an injected slow drafter is measured
and refused; and a real-weight run of the benchmark on Qwen3-0.6B with a synthetic DFlash 2 draft records this Mac's
numbers and the resulting fallback.

**Limits**: the benchmark is a startup cost (a few seconds on a large target) and a throughput sample, not a
correctness proof. It does not measure acceptance quality against a trained released draft: the only released
DFlash 2 package on this Mac (`incoai/Flint-DFlash2`, row 2205) now loads against the Flint target (row 2205
added the family, trimmable-cache and quantized-embedding support), but Flint always reasons and refuses
thinking off while this path admits only non-thinking requests, and its gate measured the drafted decode at
0.21-0.26x plain. No acceptance number could be measured.
A draft that wins at startup can still lose on other prompts; the gate is a floor, not a guarantee.

**Executed** (row 1976, 2026-10-30, Apple M5 Max): build with `build --build-tests` exit 0.
`NativeDFlashStartupGateTests` (6 tests, including the two opt-in real-target ones):
- `decisionRuleEnablesOnlyAMeasuredWin`: a 1.05× win and the exact 0.95/1.0 boundary enable; a tie, a
  0.96/1.0 loss, unequal token counts and invalid samples refuse; the median ignores one noisy run.
- `decisionRuleRefusesIncompleteOrInvalidSamples`, `admissionRefusesAnUnmeasuredOrDisabledGate`: nil and disabled
  gates never serve; harmony and progress requests never take the draft.
- `theBenchmarkMeasuresBothPathsAndRefusesASlowDrafter`: a real 30 ms-per-block drafter is measured and refused
  (`speculativeMedianSeconds > plainMedianSeconds`).
- `realTargetWeightsMeasureTheGateAndFallBack` on the local `mlx-community--Qwen3-0.6B-bf16` target with a synthetic
  DFlash 2 draft (hidden 1024, 28 target layers, vocab 151936; not a released checkpoint): 12 generated tokens,
  3 runs, plain **60.89 tok/s**, drafted **41.11 tok/s**, verdict **disabled** (0.68×, 1.05× required). The draft
  therefore fell back to plain decode on real target weights.
- `aLosingDraftFallsBackToPlainDecodeThroughTheEngine`: the same real target, loaded through `EngineModelHost` with
  that synthetic draft, logged `DFlash 2 startup gate disabled: drafted decoding is only 0.64x plain decoding`.
  A greedy request returned **the same 16-token text** with and without the draft; status reported
  `draftModel=library/draft/_root` and **no acceptance** (the draft was loaded but not served).
Regression: `NativeDFlashTests|DFlashPackageDiscoveryRow542Tests|DFlashTargetLoaderRow542Tests|MTPRuntimeModelTests|
NativeDenseMLPFormatRow2291Tests` — 24 tests, all pass.

Not run: a released `incoai/*-DFlash2` package or its trained acceptance. The released
`incoai/Flint-DFlash2` (BF16 safetensors, 805,137,472 bytes, Apache-2.0) is now on this Mac and its
package loads and its target adapter accepts Flint, but no Flint request can take this path: the
checkpoint always reasons and refuses thinking off, and the gate measures the drafted decode at
0.21-0.26x plain (row 2205, `specs/orvlet-engine-flint-drafter-pairing-row-2205.md`). No released
DFlash 2 package whose target family this adapter accepts is installed.

## Verification


Executed (`node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --filter NativeDFlashTests`):

- `greedyOutputMatchesPlainDecodingAndRollsBackCaches`: a tiny random Qwen3 target and a DFlash 2
  draft with random weights. The DFlash greedy output is identical to plain greedy decoding over
  24 tokens, with rejections present. After decoding:
  - The target offset equals the draft context length, which equals the verified tokens.
  - The draft retains only `sliding_window − 1` context rows.
  - The rolled-back KV cache matches a fresh cache of the verified tokens, within the gap that
    batched and stepwise MLX decoding show (below 1e-2).
  - The capture norms leave plain decoding unchanged.
- `sampledAcceptancePreservesTargetDistribution`: 200,000 selector-plus-acceptance trials with a
  sparse *q*. The χ² test against *p* passes at p = 0.001. A mutation that drops the `− q` from
  the residual fails this test.
- `sampledIteratorPreservesTargetJointDistribution`: 3,000 seeded runs of the full iterator with
  a Markov target and a poor draft. The joint law of the first three tokens matches the chain
  (χ², df 63, p = 0.001). The same mutation also fails this test.
- `hybridTargetGreedyOutputMatchesPlainDecodingAndRestoresRecurrentState`: a tiny random
  `Qwen35TextModel` (two Gated-DeltaNet layers, two full-attention layers; captures at a linear
  and an attention layer input). Greedy DFlash output equals plain greedy decoding with forced
  rejections present. After decoding, every `MambaCache` conv/recurrent state and every
  attention KV row matches a stepwise plain-decode cache of the verified tokens (relative gap below
  2e-2; observed at most 0.5%, while skipping the snapshot restore gives gaps above 100%). A
  direct check also restores a snapshot after a forced one-token acceptance and compares the
  result with plain decoding of the kept tokens.
- `cancelledRequestStopsWithoutEmitting` and `refusesUnknownOrMismatchedDraftPackages`.
- `processedSamplingMatchesPlainSampling`: for top-p 0.8, top-k 2 (temperature 0.9), min-p 0.3,
  repetition penalty 1.8, and top-p 0.9 with repetition, presence and frequency penalties
  combined, 2,500 seeded DFlash runs (Markov target, poor draft) are compared with 2,500 runs of
  MLXLMCommon's own `sampler()` and `processor()` over three tokens (two-sample χ², p = 0.001).
  All pass (for example repetition χ² 55.8 at df 62). Greedy with a repetition penalty equals the
  plain penalized argmax. A mutation that skips the verify-row penalties fails the repetition,
  combined and greedy checks (χ² 532 and 1,752).
- `quantizedDraftMetadataAndTensorsAreValidatedStrictly`: accepted 4-bit metadata and the
  refusals above, plus fp-shaped, float-stored-packed and missing-`biases` tensors.
- `quantizedAndFusedDraftsAgreeWithTheReference` (random fan-in-scaled draft, near-identity
  convolutions): the fused-kernel draft matches the generic reference (relative gap < 1e-4, same
  candidates). Against the fp32 reference, 8-bit gives a relative hidden gap of 0.022 (bound 0.04)
  with the same top-1 candidate at every position, and 4-bit gives 0.25 (bound 0.4). Observed
  per-`propose` times on these tiny shapes (launch-bound, not a speed claim): fp32 generic
  ~3.1 ms, fp32 fused ~2.3 ms, 8-bit ~2.1 ms, 4-bit ~2.1 ms.
- `fourBitDraftSampledAcceptanceIsLossless`: a 4-bit draft on the tiny Qwen3 target under min-p
  0.2, 2,400 seeded runs. The first token's and the second (draft-proposed) token's marginals
  match the exact target law (χ² 23.2 over 37 cells, 73.2 over 64 cells; p = 0.001), with 222
  accepted proposals.

Not run:

- A real `incoai/*-DFlash2` checkpoint, or any real Qwen target. The capture-layer indexing and
  the row-*p + 1* proposal indexing are unverified against trained weights, and so is the
  acceptance rate.
- An end-to-end Electron request through `MLXEngine` (engine-process loads with a real package are
  recorded in `orvlet-engine-bonsai-speculative-decoding.md`).
- Throughput on real shapes, quantized or not. No speed claim is made.
- A real MLX-quantized DFlash 2 package (none has been published or loaded here), and the fused
  convolution kernel at real hidden sizes or in BF16.
- Penalty and filter routing on a real model and through `MLXEngine`.

## Seeded exact acceptance (row 2138)

A request that carries a `seed`, samples a temperature above 0 and applies no penalty processor is
a reproducibility request: every token it emits must be the token plain decoding of that same seed
emits, byte for byte. Plain decoding's draw for emission index `i` is fed by the (i + 1)-th split
of `MLXRandom.key(seed)` — `GenerateParameters(seed:).sampler()` resolves exactly one split per
sampled token — so the draw is a pure function of (seed, position). The DFlash 2 loop accepts
against that stream instead of its own:

- `NativeSeededAcceptance` reproduces the library sampler outside the iterator: the same one-split
  key stream, the same TopPSampler branch (logSoftmax, then top-p → min-p → top-k, then
  `categorical` over the key) or the same categorical branch over the raw logits, so a keyed draw
  equals the library sampler's token for token. Keys are cached per emission index, so a position
  can be re-derived from exact logits without consuming another split.
- The first token after the prefill and then each verify row, in emission order, is drawn with the
  next keyed number. A draft token survives only while it equals the target's own sample at that
  row; the correction at a rejection and the bonus after a full block are that same sample. The
  selector's proposal walk keeps its own (draft-only) randomness: it cannot affect which tokens are
  emitted.
- The verify rows are the target's rows for the committed history plus the drafted prefix, inside
  the exact-row window (`NativeDraftTreeExactness.exactRows()`, `draftTokens` capped at
  `exactRows - 1` for these runs), so each row is bit-identical to plain decoding's one-row forward
  and the keyed draw lands on the same logits.

**Admission**: seeded + temperature > 0 + no repetition/presence/frequency penalty (the engine
builds the keyed acceptance only then); everything else keeps the existing lossless sampled rule
(distribution-exact, not byte-identical). Filters (top-p/top-k/min-p) are allowed and replicated.

**Acceptance tests** (`NativeSeededAcceptanceRow2138Tests`, no real weights): keyed draws equal
`parameters.sampler()`'s stream for both branches and replay identically from a fresh instance;
`resample` reuses a key without shifting the stream; the block drafter's reply over a Markov target
is byte-identical to plain sampled decoding with and without top-p; greedy without the keyed
acceptance is unchanged. Real-weight gate (not run in this session, see the row receipt):
`ORVLET_DRAFT_TREE_TARGET`/`ORVLET_DRAFT_TREE_HEAD` + the seeded tree test on Qwen3-8B.

**Limits**: penalty processors are excluded from admission (the DFlash loop and the plain path
compose pacing and penalties in different orders); hybrid Gated-DeltaNet targets keep their
existing rollback rules; unseeded sampled requests keep the lossless rule and are not claimed
byte-identical to any particular seed.

**Executed** (row 2138, 2026-10-30, Apple M5 Max): `build --build-tests` exit 0;
final run of `NativeSeededAcceptanceRow2138Tests|NativeStructuredSpeculationRow2144Tests|
NativeDraftTreeScheduleIndependenceRow2225Tests|NativeDraftTreeTests|
NativeDraftTreeCalibratedBudgetRow2137Tests|NativeDFlashTests|
NativeMTPSeededSequentialRow504Tests`: 40 tests, 39 pass — every row-2138 proof green (keyed
stream == `parameters.sampler()` for both branches, resample purity, walk call order, DFlash
byte-identity over 40 tokens at temperature 0.6 with and without top-p, tree byte-identity over
48 tokens, admission matrix) and both regression suites green; the single failure is the row 2225
fixture recorded under that row's receipt. **Not run**: the real-weight seeded gate (coordinator
held the GPU slots; exact command in the row 2138 receipt) and any DFlash 2 reply — no DFlash
package for an installed target exists on this Mac.

## Ordinary target prefill identity (row 2014)

A drafted turn must prepare its target on the same ordinary target forward schedule, not merely
use the same prompt IDs. The retained 1,025-token production counterexample demonstrates why:
plain and drafted text diverge when the draft folds the last singleton into a 513-row chunk.
The prompt schedule remains owned by `NativePromptSchedule`, including the loaded model's
prefill step, cold-tail planning and resumed-prefix boundaries. The reuse lookup, actual prefill
and retained stage must use coherent schedules.

The draft target exposes a prefill operation that captures the verified target feature rows even
for a single final prompt token. Ordinary one-token verification keeps its existing fast path;
this distinction does not turn every decode step into prompt preparation. All captured features
come from the target's actual forwards. No prompt token is omitted, duplicated, retokenized or
silently shortened, and unsupported feature capture fails closed.

The existing verifier, sampler, penalties, command routing and source-retirement policy remain
authoritative. Qualification must retain the wider failing production case, compare the repaired
plain/drafted output on it, and retain short-prompt and prompt-reuse regressions. Passing only the
earlier short prompts does not erase the wider failure. Correctness-lane timings do not support
an exclusive speed claim.

An identical prompt retains the actual saved boundary schedule, including a cold even tail;
restaging must not relabel it as the fixed lookup schedule. Prompt forwards of every length use
ordinary prefill math, never verifier row-wise attention or sequential recurrence policies.
Qwen35 feature capture crosses compiled boundaries through explicit array outputs from a
separate capture trace cache. Task-local sinks receive only returned arrays outside traces;
the ordinary decode trace cache, model math and cache update order remain unchanged.

Draft setup must preserve a prepared target's physical fused GDN projection. Its named source
views are not independent replaceable projections while fusion is published. Row-exact
installation must leave those views alone, and recurrence-only replay must decline that layout
until it can capture the actual fused outputs through a public interface. Full target replay
remains the exact fallback; verification and acceptance are unchanged. Actual parameter/module
updates still invalidate prepared fusion and compiled traces under their existing lifecycle.
A startup refusal must leave ordinary target output equal to a clean plain load.

Row-exact quantized projections are a decode/verification policy. Both ordinary prompt-boundary
preparation and DFlash prefill enter a task-local prefill scope that uses the original quantized
matrix operation even for 2–32 rows. Startup's plain probe uses that same prefill scope; its
threshold and default decision remain unchanged. The scope ends before decode and verification.

The production DFlash route must propagate `admission.selectedPrefillChunk ?? prefillChunk`
through `EnginePrefillChunk`, just like ordinary generation, and bind reuse to that same value.
It must not silently fall back to the library's default chunk size. Admission still owns the
choice; no budget, model configuration or memory-governor decision changes.

For a dense Qwen35 vision checkpoint with prompt reuse off, attaching DFlash must retain the ordinary VLM target,
rather than silently switching its text-only requests to the LLM implementation. Explicit
text-only loads keep their existing LLM target. DFlash still accepts only its existing text
request shapes. The VLM adapter carries the target's returned M-RoPE state across forwards and
restores the pre-forward state on rollback. Its prompt chunks match VLM prepare: one full
forward at or below the selected window, otherwise the exact reserved-tail chunk iteration.
No VLM prompt entry is staged until a reuse contract can retain that positional state; ordinary
VLM loads already have no reusable text boundary on this path. The VLM target keeps its own
projection implementation; optional row-exact projection installation declines it. The
existing attention and GDN verification, acceptance and full-target rollback remain in use.

The VLM single-pass prefill must preserve the processor text sequence lengths and the cache
prepare/finalize lifecycle. Even an all-ones mask selects masked GDN arithmetic, so dropping
this metadata is not numerically equivalent. Windowed VLM continuation retains its existing
unprepared-cache behavior. Only one unpadded text sequence is admitted by this adapter.

Prompt-reuse-enabled draft loads retain their existing LLM target policy: ordinary eligible
media-free requests use the paired text container, so the VLM repair must not switch that
reference to the vision arithmetic. This change does not qualify additional paired-load modes.

## Experimental CoPyro draft inputs

`ORVLET_DFLASH_COPYRO=1` enables copy proposal injection for native DFlash 2. The
`copyProposalInjection` boolean configuration can explicitly enable or disable it. Default is off.
The DFlash 2 runtime indexes the full prompt once and adds only committed target tokens to its
history. It looks up the suffix ending in the current anchor in order 4, 3, then 2, taking the
most recent eligible nonoverlapping occurrence. The following history tokens replace the initial
post-anchor mask positions. Unfilled positions still use the mask token. The draft still produces
its own proposals and the target uses the existing acceptance and rollback path. Per-request
diagnostics report `copyProposedTokens`, `copyProposalLookupMs`, and `copyProposalHits`.

Research: [CoPyro](https://arxiv.org/abs/2611.27217). The paper evaluated trained drafters. The toggle
allows measuring this input change with Orvlet's existing draft weights.

## Multi-stream targets (`raon1_mini`, row 3355)

A multi-stream Raon_mHC target (`raon1_mini`, `raon_mhc_streams = 4`) exposes all four residual
streams at each tapped layer in `target_layer_ids` (`[1, 6, 11, 16, 21]` in the released
`KRAFTON/Raon-1-mini-dflash2` draft), packed in layer order then stream order:

- `NativeDFlashTargetShape` carries `streamsPerLayer` (default `1`; read from `raon_mhc_streams`
  when present in the target `config.json`).
- `NativeDFlashDraftConfiguration` parses optional `dflash_config.target_streams_per_layer`
  (default `1`, required to match `target.streamsPerLayer`), optional
  `dflash_config.target_embedding_size` (default `hidden_size`, required to match
  `target.hiddenSize`), and optional `dflash_config.target_feature_size` (required to equal
  `target_layer_ids.count * target_streams_per_layer * target_embedding_size`, i.e., `51,200` for
  `5 × 4 × 2,560`). Legacy 1-stream `12,800`-width configs are refused against a 4-stream target.
- `dflash_config.swa_window_size` and `dflash_config.use_swa` are validated consistently with
  top-level `sliding_window` and `use_sliding_window` (`2,048` in the release); any disagreement
  or window declared on a `full_attention` draft is refused.
- Draft RoPE (`rope_type = "default"`, finite `rope_theta > 1`, `10_000_000` in the release) is
  **always retained** on committed context keys and block queries/keys, even when the paired target
  (`raon1_mini`) uses NoPE.
- `NativeDFlashMLXTarget` admits `RaonNativeModel` via task-local `RaonLayerCapture`, capturing
  post-layer `[1, T, streams, hidden]` tensors and flattening them in layer-then-stream order into
  `[T, featureWidth]`, while snapshotting RDA `MambaCache` layers and trimming MLA `KVCacheSimple`
  layers on partial acceptance.

## Nested drafter discovery precedence (row 3371, pure-CPU phase)

`NativeNestedDraftContract.discoverNestedDrafter(in:)` resolves a nested draft companion
under `<model_dir>/` with strict precedence: `dflash2/` first, then `dspark/`. Both candidates
are discovered with the same fail-closed, pure-CPU rules as `discoverNestedDFlash2` — contained
subdirectory opening without following symlinks, bounded regular-file `config.json` reads, and
architecture validation (`DFlash2DraftModel` + `dflash_config`, or `NativeDSparkDraftConfiguration.isDSpark`).
A present-but-invalid `dflash2/` fails closed instead of falling through to `dspark/`; only an
absent `dflash2/` falls through. When neither companion is present, discovery throws
`CoreFailure` (`invalid_model`). This resolver is a discovery seam only: preset dispatch still
uses the `dflash2/`-only path, and ragged per-row speculative KV tail rollback plus the
radix-histogram Top-K parity work remain open under row 3371's GPU qualification gate.
