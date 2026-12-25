# SFT sequence packing (row 1109)

Status: worker-side implementation and opt-in SFT integration are present and qualified against a real
local model (see "Real-model qualification"). Packaged Electron training with packing remains a
separate gate. This does not change DPO or GRPO.

## Behavior

- The SFT setting `sequencePacking` is explicit and persisted with the job hyperparameters. New SFT
  presets leave it off, and a missing value on a job created before this setting means `false`, so
  resuming a legacy job keeps its previous batching behavior. The user opts in after choosing a
  model and can turn it off for any new job.
- When enabled, the worker tokenizes examples through the existing `mlx-lm` local-dataset path,
  truncates each example at `maxSequenceLength` as before, and places complete examples into packed
  rows whose combined length does not exceed that limit. Every source example remains a distinct
  segment. The packer preserves the existing prompt-loss offset and the worker's original example
  and token accounting.
- Packed rows use a causal attention mask that permits a token to attend only to earlier tokens in
  its own segment. Loss excludes each segment's first token, prompt-masked targets, and padding.
  Thus concatenating examples does not teach one example from the preceding example's content.
  The scored tokens of each segment are exactly the example's own completion tokens. Stock `mlx-lm`
  0.31.3 unpacked batching also scores one position past a padded example's end (a prediction of
  the padding id after the final token); packing deliberately does not score that position, so
  packed and unpacked token counts differ by one per padded example.
- `batchSize` counts packed rows in the MLX batch when packing is on. A row may contain multiple
  source examples. The existing memory estimate remains an upper bound of
  `batchSize × maxSequenceLength`; it does not assume that rows are full.
- Because the pinned model API requires an explicit block mask, the worker refuses a packed batch
  whose boolean attention mask and temporary mask construction would exceed 256 MiB. It does this
  before allocating those arrays or taking an optimizer step and asks the user to lower the batch
  or sequence limit.
- SFT models must expose the pinned `mlx-lm` rotary-attention mask path needed for block-causal
  masks. If that path is unavailable or incompatible, the worker fails before the first optimizer
  update with a visible error. It never silently trains packed tokens with cross-example attention.
- **Model support** is an explicit allowlist of `mlx-lm` implementations whose only token mixer is
  softmax self-attention reached through `create_attention_mask`: `llama` (which also serves
  `mistral`), `qwen2` and `qwen3`. Each was verified to give packed losses equal to the example
  alone. Every other implementation is refused, and so is an allowlisted model that contains a
  component from another `mlx-lm` model module. This covers hybrid linear-attention, gated-delta,
  state-space (Mamba), convolutional and recurrent models, where an attention mask cannot stop state
  flowing from one packed example into the next (with the guard bypassed, Qwen3.5-0.8B's second
  example differed from the example alone by 0.69–1.22 nats per token on average). The
  refusal comes before any optimizer update and tells the user to turn packing off and train the
  model unpacked. The worker does not switch to unpacked batching silently, because that would
  change what `batchSize` means for the job.
- With packing off, the existing `mlx_lm.lora.train_model` path is unchanged. DPO and GRPO retain
  their own data, batching, loss and checkpoint behavior.

## Multi-view AST-boundary FIM slicing and quadruple hybrid isolation

`orvlet_sequence_packing.py` also provides deterministic, offline data-geometry and hybrid-isolation primitives for
specialist code post-training:

1. **Multi-view AST-boundary FIM slicing (`extract_ast_fim_slices`, `verify_brace_balance`, `compute_fim_shear_rate`).**
   Extracts whole-node Fill-in-the-Middle `(prefix, middle, suffix)` holes across three syntactic views
   (`single_line`, `statement`, `block_body`) with byte-exact reconstruction (`prefix + middle + suffix == source`) and
   `0%` delimiter/string/comment shearing:
   - Uses local `tree_sitter` grammars when already present in the Python environment (strictly offline; never triggers
     grammar downloads),
   - Falls back to Python's standard-library `ast` module for `.py` sources, and
   - Falls back to a lexical, comment/string-aware balanced-delimiter and block-statement parser for
     TypeScript/JavaScript/Swift/Rust/Go/C++ when `tree_sitter` grammars are absent.
2. **Quadruple hybrid document isolation (`build_hybrid_isolation_masks`, `pack_hybrid_batch`).**
   Packing hybrid linear-recurrence (GDN/SSM) + full-attention + multi-token prediction (MTP) sequences requires four
   coordinated per-document resets over `doc_ids`:
   - **(a) Causal short `conv1d` reset (`reset_conv`) and zero-leak convolution (`isolated_causal_conv1d`)**:
     `reset_conv[t] = (t == 0) or (doc_id[t] != doc_id[t - 1])`, zeroing any convolution tap that crosses a document
     boundary.
   - **(b) Intra-chunk and inter-chunk recurrent state reset boundaries (`chunk_doc_reset`,
     `isolated_chunked_linear_recurrence`)**: blocks cross-document interactions within each chunk (`C = 64` default),
     resets incoming chunk state when a chunk starts a new document, and restricts outgoing chunk state accumulation to
     the active end-of-chunk document when a boundary falls mid-chunk.
   - **(c) Block-diagonal causal attention mask (`attention_mask`, `isolated_scaled_dot_product_attention`)**:
     `doc_id[q] == doc_id[k] and q >= k` (intersected with optional sliding `window_size`).
   - **(d) Per-document RoPE positions (`position_ids`) and MTP cross-document supervision mask (`mtp_valid`)**:
     `position_ids` resets to `0` at every document start, and
     `mtp_valid[t, k] = (t + k + 1 < L) and (doc_id[t] == doc_id[t + k + 1])` masks out boundary MTP targets that
     would predict tokens in the next packed document.
3. **Deterministic bipartite FIM evaluation cell matching (`match_fim_eval_cells` in `orvlet_sequence_packing.py` and
   `matchFimEvalCells` in `packages/services/src/editor-completions/fimComparisonService.ts`).**
   Assigns distinct eligible rows to exact `(source, view, mode)` evaluation cells via deterministic Hopcroft-Karp
   maximum bipartite matching (no shared global modulus aliasing across corpora and no silent view/mode fallback when
   early rows lack scarce cuts). Fails closed by default whenever any required `(source, view, mode)` cell cannot be
   filled to its target multiplicity.

## Ownership and boundaries

The supervised worker owns token packing and the temporary model attention-mask context for one
training process. It reuses `mlx-lm`'s public `TrainingArgs`, `train`, `loss` and
`iterate_batches` parameters for optimizer, reporting, validation, gradient accumulation and
checkpoint lifecycle. Attention-mask substitution is active only during a packed SFT forward pass
and is restored in a `finally` path; no second queue, persisted dataset copy, external service,
network request, or runtime authority is introduced.

The persisted hyperparameter is the migration boundary. Existing records without `sequencePacking`
remain on stock SFT batching; the new-job switch defaults off, not a retroactive change to saved jobs. Stop, pause, restart and resume continue to be owned by the existing
`TrainingSupervisor` and worker control protocol.

## Acceptance

Focused behavior tests must prove that packing preserves every input example and prompt offset,
respects the sequence limit, has no cross-segment causal attention, does not score segment-start or
padding tokens, and keeps legacy jobs on the stock route. MLX/model throughput and packaged Electron
training remain separate runtime acceptance gates; source tests alone do not establish a measured
speedup or a working packaged training flow.

## Real-model qualification (2026-10-10)

Receipt: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1109/`. Model
`mlx-community/Llama-3.2-1B-Instruct-4bit` (local snapshot `08231374…`), `mlx` 0.32.2, `mlx-lm`
0.31.3, a deterministic 480/64/96-example chat dataset with prompt masking, maximum length 512.

- Boundaries, labels and masks are compared position by position with each unpacked example: every
  example is packed exactly once with identical tokens and offsets, the label mask equals the union of
  the examples' own completion targets, and the attention mask equals an independently rebuilt
  segment-causal mask (zero mismatches).
- Per-token loss of every packed target equals the example run alone within bf16 position noise
  (mean 0.0047, max 0.089 nats); the token-weighted packed loss matches unpacked to 1e-4 and the LoRA
  gradient of one packed batch matches the unpacked gradient (relative L2 error 0.47 %). The same rows
  with plain causal attention differ by 1.70 nats on average, so the block mask is what isolates
  examples.
- Orvlet's actual worker trained LoRA adapters with packing off and on. Packed runs finished the
  same two epochs faster: 2.2x in one run and 1.28x in an independent rerun, both on a busy shared
  machine. Neither is a benchmark figure. Reloading saved checkpoints in a fresh process reproduces
  every worker-reported validation loss within 3e-8.
- Held-out loss: on identical example groups per update, packed and unpacked training reach 0.363 and
  0.375 test loss (base 1.996). Differences between the packed run and length-sorted stock runs of
  the same size come from which examples share an update, not from packing.
- The packed route builds its optimizer with the same `build_optimizer` as stock SFT, so a job's
  optimizer, optimizer settings, learning-rate schedule and cache threshold apply to both.
- Model support (`qualify_packing.py support`, `support.json`): tiny random-init `llama`, `qwen2` and
  `qwen3` models and the real Llama-3.2-1B pack without leakage (mean differences 0.0003–0.0039 nats).
  The real Qwen3.5-0.8B (`qwen3_5`, gated-delta linear attention) is refused; Orvlet's worker with
  packing on exits with that error after zero progress events and no checkpoint, and the same job
  with packing off trains it unpacked to completion.
- Not run: packaged Electron training through `TrainingSupervisor`; the exact pinned add-on
  environment (the run used `mlx` 0.32.2 / `mlx-lm` 0.31.3 with nearby numpy/transformers versions).
