# DeepInfer techniques on Apple Silicon (rows 1691, 1692, 1693, 1694)

Status: specified. Rows 1694 and 1691 are implemented and rows 1693 and 1692 in part (2026-10-21; see each
section's implementation notes and the receipts under `docs/parity-workstreams/receipts/169*-20261020/`).
The ledger (v515) still lists all four as Missing until the coordinator reviews them.

## Purpose

DeepInfer (deepseek-ai/DeepInfer, first published 2026-10-20 at `main`
`774ce244b87cc0eb8d4b94ab9f5de2ab22049f01`) is DeepSeek's production inference framework for
DeepSeek-V4.1-Flash. The open-source release is offline inference only. It runs on NVIDIA SM100 GPUs
and Huawei Ascend 950 NPUs under Linux. It has no Apple, Metal or MLX path. A community pull request
(#125, opened 2026-10-21) proposes MPS scaffolding only and was not merged when reviewed. The
bounded primary-source review is in
`docs/parity-workstreams/receipts/deepinfer-comparator-20261020/`.

Most of DeepInfer's datacenter machinery has no Mac meaning: wide expert parallelism with EPLB,
attention data parallelism, context parallelism, the prefill/decode/vision-encoder load balancers,
the 3FS KV store, autoscaling and EP failover. Those features are mapped in the feature map and add
no row. The Orvlet Engine already has continuous batching (rows 678, 1120, 1222), prefix and SSD
caches (rows 482, 510, 571, 1211), structured output (rows 551, 1096, 1214, 1273), DSpark at
temperature 0 (row 1583), MTP and DFlash (rows 504, 542, 1114) and a `deepseek_v4` adapter
(`specs/deepseek-v4-architecture.md`). Four DeepInfer mechanisms have no Orvlet equivalent and are
useful on one Mac:

1. **Row 1691.** Batch-invariant inference and batch-independent seeded sampling. The same request
   gives the same tokens and log-probabilities whether it runs alone or with other rows.
2. **Row 1692.** The DeepSeek V4.1 architecture (`model_type: deepseek_v41`): Engram n-gram memory,
   cross-layer KV sharing, candidate-block sparse attention, YOCO consumer-layer prefill truncation,
   the built-in DSpark heads and the vision tower. Engram tables are read from SSD.
3. **Row 1693.** DSpark beyond greedy single-request decoding: sampled verification that keeps the
   target distribution, confidence scheduling across continuous-batch rows, and grammar-constrained
   draft verification.
4. **Row 1694.** A control-token injection guard. Text in user, tool and document content never
   becomes a control token when a chat prompt is encoded.

This is a Mac adaptation (MLX and the GGUF engine on Apple Silicon unified memory), not a port.

## License boundary

DeepInfer is Apache-2.0. Its `LICENSE` is the unmodified Apache License 2.0 text (SHA-256
`c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`; it differs from Orvlet's own
`LICENSE` only in the appendix's bracketed copyright placeholder). The repository has no `NOTICE`
file and no field-of-use, revenue or competing-product terms. The license is OSI-approved and
compatible with Orvlet's Apache-2.0 distribution, so no owner license decision is needed.

- Orvlet re-implements the techniques on MLX and the GGUF engine. DeepInfer's code is PyTorch,
  C++ with pybind11, TileLang and CUDA/Ascend kernels; none of it runs on a Mac as is.
- If a file is ported (for example the YOCO truncation metadata, the Engram n-gram hashing or the
  compressed-tokenizer mapping), the port keeps the Apache-2.0 attribution, says that it was changed
  (license section 4(b)) and is recorded in `third-party/copied-components.json` and
  `THIRD-PARTY-NOTICES.md`. Pure algorithm re-implementations from the documentation still cite
  DeepInfer in their spec.
- Vendored submodules are separate licenses: FlashMLA, DeepGEMM, DeepEP, DeepSelect,
  DeepGEMM-Ascend and the TileKernels dependency are MIT. GitHub detected no license for
  DeepEP-Ascend; nothing from it is used.
- DeepSeek-V4.1-Flash-1017 weights are MIT (model card and `LICENSE` of the Hugging Face repository).
  Orvlet bundles no weights. Row 1692's real run uses a checkpoint the user downloads.
- The DeepSeek names are used only to identify the model family. The UI never claims affiliation.

## Row 1691: batch-invariant inference and batch-independent seeded sampling

### Behavior

- A load setting, "Batch-invariant results", is offered for MLX profiles that are eligible for
  continuous batching (`specs/orvlet-engine-mlx-continuous-batching-v153-row-1120.md`). It is off by
  default because it can be slower.
- When it is on, a request's token ids and per-token log-probabilities (and its top-k alternatives
  when requested) are bitwise identical whether the request runs alone, in any batch width from 1 to
  the loaded slot count, in any row position, and next to any mix of prompt lengths.
- Every reduction that could depend on the batch uses one fixed order per row:
  - Linear layers use one kernel family and one tile and split-K plan for every number of rows. The
    one-row matrix-vector path is not taken when it would change the summation order. A fixed-plan
    matmul is used for the batched path and for one row alike.
  - RMSNorm, softmax, rotary embedding and attention reduce within a row only, with the same
    split over the key length whatever the batch width. Attention already runs row-local in row 1120;
    the invariant must also hold across prefill chunk sizes, so chunk boundaries are fixed by the
    request's own token count and never by other rows.
  - The sampler uses a counter-based generator. A row's random number at a step is a function of
    the request's seed, its absolute token position and the draw index only. It never depends on a
    shared generator state or on the order in which rows are sampled.
- Speculation keeps the invariant: MTP and DFlash candidate rows use the same fixed plans, and
  seeded rows keep row 504's seeded-sequential verification.
- A model whose kernels cannot meet the invariant (an unqualified quantization mode, a fused kernel
  with batch-dependent tiling) refuses the setting at load with a reason. Nothing falls back silently.
- The Engine reports in the response metadata that the result was produced batch-invariant, and the
  Monitor shows the measured throughput cost against the ordinary batched path.

### Implementation on the pinned MLX (2026-10-21)

- The setting is the load option `batchInvariant` (control `load`, presets, the saved MLX profile and
  the desktop load options), accepted only with `parallel` 2 to 8 on an MLX text model. GGUF loads
  refuse it.
- Kernel plan. The pinned MLX already keeps every quantized row on the one-row `qmv` kernel below
  its matrix-kernel threshold (the row 1120/1280 patch removes `qmv_wide` and split-K `qmm`), and
  row-local norms, RoPE and attention reduce within a row. The load does not assume this: it runs
  each distinct quantized and dense linear layer, quantized or dense embedding head and RMSNorm of
  the actual model on one row inside widths 1 through the slot count and requires bitwise equal
  output for that row. Any difference refuses the load with the layer named; nothing falls back.
- A decode step that is alone also runs through the batched cache view (array RoPE offsets and
  cache-owned attention), so a row's path is the same at width 1 and at width 8.
- Prompt reuse is off for the load, so a request's prefill chunks are fixed by its own prompt and
  the prefill step size (prompts are never combined in one forward, row 1120).
- Sampled requests use a counter-based generator: the iterator's sampler is greedy and the last
  logit processor applies the request's temperature, top-p, min-p and top-k to log-probabilities
  and adds Gumbel noise whose key is a SplitMix64 mix of the request seed and the absolute
  position of the token being sampled (draw index 0). Gumbel-max gives an exact sample of the
  filtered distribution. A request without a seed gets a random one. Reported log-probabilities
  are taken before the sampler, as on other loads.
- Responses on such a load carry `usage.batch_invariant: true`; the engine status reports
  `batchInvariant` for the loaded model. Draft and MTP models stay refused for parallel loads
  (row 1120), so no speculative path exists under the setting yet.
- Not done: a Monitor panel figure for the throughput cost (the real-model test measures and
  records it), and a settings control in the desktop UI (the option passes through the shared load
  schema).

### Acceptance

- Unit tests on a tiny MLX Qwen3 and Llama fixture: logits of each row are bitwise equal for batch
  widths 1, 2, 3, 5 and 8, for permuted row orders and for unequal prompt lengths, with the setting
  on. A control with the setting off must be allowed to differ (and is recorded either way).
- Sampler tests: the counter-based generator gives the same draws for a seed and position under any
  row order; two seeds give different draws.
- A real cached MLX model through the Local Model Server route (for example
  `mlx-community/Qwen3-4B-Instruct-2507-4bit`) with `parallel: 4`: 32 seeded sampled requests at
  temperature 1.0, top-p 0.7, each run batched among random peers and again alone. Token ids and
  log-probabilities must be identical for all 32. Greedy requests must also match.
- Throughput with the setting on and off is measured and recorded; no speed claim is made.

## Row 1692: DeepSeek V4.1 architecture (`deepseek_v41`) on Apple Silicon

### Scope

The `deepseek_v4` adapter refuses this checkpoint: its contract admits only `model_type:
deepseek_v4` and compress ratios {0, 4, 128}
(`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeDeepseekV4Contract.swift`).
DeepSeek-V4.1-Flash-1017 (Hugging Face revision `1bae0e1088993b9b82de08f59de5be5a34e42170`, MIT,
48 shards, about 510 GB) declares `DeepseekV41ForCausalLM`, `model_type: deepseek_v41`, a
`deepseek_v41_text` config and a `deepseek_v41_vision` tower. The new adapter is a sibling of
`NativeDeepseekV4Model`, registered under `deepseek_v41`, and reuses its MLA attention, sqrtsoftplus
MoE, limited SwiGLU, hyper-connections and compressor/indexer pools. The reference semantics come
from the checkpoint's own `inference/model.py`, `inference/engram.py` and `inference/vision.py`
(MIT) and from DeepInfer's `deepinfer/model_executor/models/v4_modules/` (Apache-2.0).

### Contract additions (refused before allocation when invalid)

- Compress ratios per layer in {0, 1, 2} (V4.1 schedule: plain sliding window, ratio-1 and ratio-2
  compressed layers), with the list longer than `num_hidden_layers` by the next-n layers.
- Cross-layer KV sharing: `kv_source_layer_ids` and `index_source_layer_ids` name the layers whose
  compressed KV and indexer keys later layers reuse. Consumer layers hold no KV of their own; the
  cache prices only source layers.
- Candidate-block sparse attention: `candidate_source_layer_id`, `candidate_topk_blocks` and
  `candidate_block_size` select key blocks once and share the selection with later layers.
- YOCO: when `n_prefill_layer < num_hidden_layers`, layers from `n_prefill_layer` on are consumer
  layers whose compressed KV is projected from the shared hidden state of the first consumer layer
  (`yoco_swa_share_hidden`).
- Engram: `engram_layer_ids`, `engram_num_embeddings`, `engram_max_ngram_size`, `engram_n_heads`,
  `engram_head_dim`, `engram_vocab_size`, `engram_compressed_vocab_size` and `engram_pad_token_id`.
  A compressed-tokenizer table maps token ids to the compressed vocabulary; n-gram hashes of the
  compressed ids address the embedding tables; the gathered rows go through the layer's projection
  and gate into the hidden state.
- DSpark heads: `num_nextn_predict_layers`, `dspark_block_size`, `dspark_noise_token_id`,
  `dspark_target_layer_ids`, `dspark_markov_rank` and the draft MoE sizes. They feed row 1583's
  DSpark loop and row 1693.
- Quantization: FP8 (e4m3, ue8m0 block scales of 32 by 32) dense weights and FP4 routed experts.
  The loader converts them once into an MLX pack (8-bit affine or MXFP8 for dense weights, MXFP4 or a
  2/3-bit pack for experts); it never claims the original precision when it requantizes.

### Engram tables from SSD

- Status (2026-11-02): the memory-mapped table and prefetch staging buffer exist only in
  `NativeDeepseekV41Mini`, the engine's own consistency test model
  (`Sources/OrvletEngine/NativeDeepseekV41Row1692.swift`). The production `deepseek_v41` loader
  registers `NativeDeepseekV4Model`, which has no Engram layer, so a real checkpoint's Engram
  tables are not read at all. There is no bounded row cache, no whole-table ("off") mode and no
  user setting (ledger row 2533 remains missing; see
  `docs/parity-workstreams/receipts/w80-20261030/2533/`).
- The two Engram tables are about 200 GB together by our estimate from the config (two tables of
  about 384 million 256-wide rows). They are never wired into GPU memory. They stay memory-mapped
  from the model folder; the row indices depend only on the input token ids, so the Engine computes
  every hash for a prefill chunk or decode step before the forward and prefetches the rows
  asynchronously into a bounded staging buffer that the Engram layer reads.
- The staging buffer and the page cache are priced by the existing EngineGovernor. Under memory
  pressure, prefetch shrinks first. A row that is not resident when its layer runs blocks that
  forward; it is never replaced by zeros.
- Telemetry reports Engram rows fetched, bytes read from SSD, the prefetch hit rate and stall time.

### Routed-expert paging (row 2293, 2026-10-30)

The checkpoint's routed experts are far larger than the Engram tables (510.3 GB total). They now
have their own file-backed store, beside the Engram mmap path:

- `NativeRoutedExpertPagerRow2293.swift` reads `model.safetensors.index.json` and each shard's
  header only (`NativeRoutedExpertLayout`), maps every `layers.<n>.experts.<m>.*` tensor to a byte
  range, and serves whole experts from `pread` into a cache bounded by whole experts with LRU
  eviction. `prefetch(layer:experts:)` starts reads ahead of the forward (depth 1–4, default
  `top_k`), an expert call waits for an in-flight read and counts a hit, and telemetry counts hits,
  misses, bytes, evictions, read-ahead hits, stalls and stall time. An expert whose range no longer
  fits its file refuses; it is never replaced by zeros.
- `NativeDeepseekRoutedExpertPagingPlan.read(configuration:expertBytes:budgetBytes:)` refuses a
  configuration that declares MoE layers without an expert geometry, or a budget below one expert,
  and prices what stays mapped (the Engram tables: layers × rows × heads × dim × 4) apart from the
  paged routed-expert budget. A prefill chunk may touch every expert of a layer, which the plan
  exposes as `prefillExperts(layer:)`.
- `NativeRoutedExpertPagerMLXRow2293.swift` wraps one paged expert as an MLX array and refuses a
  shape whose byte count disagrees with the checkpoint.

Executed 2026-10-30 without the engine build: `xcrun swiftc -O` of the pager plus
`docs/parity-workstreams/receipts/w11-20261030/2293/harness.swift`, then the harness — 28/28 checks
(header-only layout over two shards, byte-identical paging, the two-expert bound and evictions,
read-ahead hits without a stall, the range refusals, and the paging plan's arithmetic beside an
Engram table). Not run: a V4.1 forward with paged experts (no checkpoint), the mini model's MoE
wiring, and governor pricing of the pager's cache.

The Engram co-budget, next-layer prefetch coordinator, fail-closed integrity manifest, deterministic
eviction order and resident/paged output-parity proof are specified in
`specs/routed-expert-paging-prefetch-row-2293.md` and implemented in
`NativeRoutedExpertPagingRow2293.swift`.

### YOCO prefill truncation

- On by default for checkpoints with consumer layers, as in DeepInfer's V4.1 defaults
  (`DEEPINFER_YOCO_PREFILL_TRUNCATION_MODE=compact`, `DEEPINFER_YOCO_PREFILL_KEEP_TOKENS=140`):
  consumer layers run only the last `keep` query positions of a prompt, where `keep` is at least the
  sliding window (128) plus the maximum speculative backtracking (6 with DSpark depth 5).
- The prompt's next-token output must equal the untruncated prefill. The setting can be turned off
  for a load. Prompt-cache snapshots store what a later continuation needs, under a cache layout
  version distinct from `dsv4_cache_v1`.

### Implementation so far (2026-10-21)

`NativeDeepseekV41Row1692.swift`:

- `NativeDeepseekV41Contract` decodes the V4.1 fields (from `text_config` when present) and refuses,
  before allocation: ratios outside {0, 1, 2}, a ratio list that does not cover every layer and
  next-n layer, KV or indexer sources that are not earlier self-holding layers, an out-of-range
  `n_prefill_layer` or candidate source, and inconsistent Engram or DSpark declarations. Cache
  pricing counts layers that hold KV plus one shared YOCO KV.
- `NativeEngramHasher` maps token ids through the compressed vocabulary and hashes the last n
  compressed ids (n = 2...max, padded before the sequence) per head into each table. This hash is
  Orvlet's; it has not been compared with the checkpoint's `inference/engram.py`, which was not
  downloaded, so the real adapter must replace or confirm it against that file before serving the
  checkpoint.
- `NativeEngramTable` memory-maps a table file and copies single rows; `NativeEngramPrefetcher`
  computes a chunk's rows before the forward, issues `MADV_WILLNEED` and gathers them into a bounded
  staging buffer on a background queue; a layer waits for its rows (never zeros) and telemetry counts
  rows, bytes, prefetch hits, stalls and stall time. Governor pricing of the staging buffer is not
  wired yet.
- `NativeYOCOPlan` enforces keep >= window + backtracking (default 140) and gives the consumer query
  range.
- `NativeDeepseekV41Mini` is a random-weight model with self layers (sliding window, own KV, Engram
  injections), one shared YOCO KV projected from the first consumer layer's hidden state, and
  consumer layers that use candidate key blocks selected once at the first consumer layer. It is the
  fixture for prefill/decode, YOCO and prefetch consistency; it is not the checkpoint's architecture
  (no MLA, MoE, hyper-connections, compressors, vision tower or DSpark heads), and no
  `deepseek_v41` model type is registered with the loader yet.
- The real run is the owner hardware step in
  `docs/parity-workstreams/receipts/1692-deepseek-v41-20261020/README.md`.

### Acceptance

- Contract decode and refusal matrix, Engram hashing and compressed-tokenizer mapping against the
  checkpoint's reference implementation on recorded inputs, and cross-layer source/consumer cache
  pricing: engine unit tests.
- A synthetic tiny `deepseek_v41` model with random weights (every feature enabled, two Engram
  layers with small tables on disk): MLX forward equal to the PyTorch reference within float32
  tolerance for prefill and cached decode; YOCO truncation on and off giving the same final logits;
  Engram prefetch on and off giving identical outputs; an unrotated or unhashed control that must
  diverge.
- Real run (owner hardware step): DeepSeek-V4.1-Flash-1017 at the pinned revision, converted
  locally, on a Mac with enough unified memory for the converted pack (estimated at least 192 GB)
  and about 900 GB free disk. Greedy agreement with the reference on recorded prompts under the
  row 1633 near-tie rule, a tool call and a reasoning turn through the bundle's own encoding,
  cancellation, unload, an offline repeat, and measured prefill and decode rates. No speed is
  claimed before that run.

## Row 1693: DSpark with sampling, continuous batching and grammar constraints

Row 1583 serves DSpark for temperature 0, one request at a time, with token-identical output to
greedy decoding. DeepInfer serves DSpark for sampled requests (V4.1 recommends temperature 1.0),
schedules verification across the whole batch from a measured step-time curve, and verifies drafts
under structured-output grammars.

### Behavior

- Sampled verification. For a request with temperature above 0, each drafted token is accepted with
  probability `min(1, p_target / p_draft)`; the first rejected position samples from the normalised
  residual `max(0, p_target - p_draft)`; when every draft is accepted, the bonus token is sampled
  from the target. The emitted tokens follow the target distribution exactly. The draft
  distribution is the DSpark block's own distribution after the Markov head; it must be computed
  with the request's temperature, top-k, top-p and penalties applied the same way to both models.
- Seeded sampled requests keep row 504's rule: their candidates are verified with single-token target
  forwards when that is needed for seeded identity with plain decoding.
- Batch scheduling. Under a `parallel > 1` load, candidate (request, position) pairs from all rows
  are admitted in descending predicted survival, using row 1583's objective with a step-rate profile
  measured on this Mac for the loaded model and batch widths. A running median of the measured step
  time updates the profile, as DeepInfer's runtime estimator does. Per-row verify lengths can differ
  in one forward.
- Grammar-constrained drafts. When a request has guided output, a draft token the grammar rejects
  ends the verified prefix; the grammar matcher advances over accepted tokens and rolls back the
  rejected suffix, so the output always satisfies the grammar.
- Statistics add the realised acceptance per row and the scheduled verify length per step.

### Implementation so far (2026-10-21)

`NativeDSparkSampledRow1693.swift` holds the algorithm, tested on tiny fixtures:

- `NativeDSparkSampling` applies temperature, top-k and top-p the same way to the draft and target
  logits. `NativeDSparkHead.draftSampled` draws each block position from the Markov-biased draft
  distribution q_k.
- `NativeDSparkVerifier.sampled` implements the acceptance rule above with counter-based uniforms
  keyed by (seed, absolute position, draw index), so a round's randomness never depends on other
  rows. `seeded` implements row 504's rule (accept only the token plain seeded decoding samples at
  that position); `greedy` is row 1583's rule. Each takes an optional grammar matcher
  (`NativeDSparkGrammar`) that masks the target distribution, ends the verified prefix at the first
  draft token it rejects and advances over the emitted tokens.
- `NativeDSparkStepRateEstimator` keeps the step-rate profile current from a running median of the
  last measured step times per verification batch size; `NativeDSparkBatchScheduler` admits
  (request, position) pairs from all rows against it (row 1583's objective over several rows), and
  `NativeDSparkBatchStatistics` records the scheduled lengths per step and the realised acceptance
  per row.
- Not done: one target forward that verifies several rows with different lengths (each row is
  verified by its own forward and rolled back on its own), the wiring into the MLX continuous-batch
  driver (draft and MTP models are still refused for parallel loads), and grammar-constrained
  structured output on the route. The real pair run is done for sampled verification:
  `docs/parity-workstreams/receipts/w31-20261030/1693/` (4 sampled requests at temperature 0.8,
  top_p 0.95 through the route; seeded output repeats and equals plain seeded decoding 4/4). The
  engine still refuses `parallel: 4` with a draft before any weights load: "MLX decode batching
  requires a full-precision text cache without adapters or draft models." The tiny MLX
  parallel-four test runs its four rows one after another and records scheduled 44.1 vs fixed
  137.4 tok/s, so it is not the batched acceptance.

### Acceptance

- Tiny-fixture tests: the empirical output distribution of sampled DSpark matches plain sampling
  (chi-square at a pre-set threshold over 20,000 draws on a small vocabulary); seeded identity where
  row 504's rule applies; per-row verify lengths in one forward with correct cache rollback per row;
  a grammar that rejects a draft mid-block.
- A real DSpark pair (the row 1583 pair once its loader exists, or row 1692's built-in heads) with
  `parallel: 4` and mixed greedy and sampled requests: greedy rows token-identical to plain decoding,
  sampled rows passing the distribution check on a fixed prompt, measured throughput against
  fixed-length verification at the same width (slower results recorded too).

## Row 1694: control-token injection guard

### Problem

When a chat prompt is rendered from a template to one string and that string is tokenized with
special-token parsing, any text in a message that spells a control token (for example
`<|im_end|>`, `<|im_start|>system` or `<｜User｜>`) becomes that control token. Web pages, files and
tool results then can end a turn or start a new system turn. DeepSeek's encoding records the
positions of the special tokens the template inserts and encodes every other segment as ordinary
text. The Orvlet Harmony renderer already does this for gpt-oss
(`specs/orvlet-engine-harmony-and-tokenizer-repairs.md`). The general MLX and GGUF chat paths render
a string and tokenize it whole (source inspection of `EngineControlledGeneration.swift` and the
`applyChatTemplate` calls; nothing was run), and no test asserts that literal control-token text in
message content stays ordinary text.

### Behavior

- Prompt encoding keeps a boundary between template text and message content. Template-inserted
  special tokens map to their ids. Message content, tool arguments, tool results, documents and
  file text are encoded with special-token parsing off, so a control-token spelling becomes ordinary
  tokens. The ordinary segments are tokenized independently and concatenated in order, which is
  exact for BPE tokenizers at segment boundaries that are template boundaries.
- Jinja templates are handled without changing the renderer (swift-jinja for MLX, the pinned
  llama.cpp template engine for GGUF, and the isolated renderer for edited templates), by a sentinel
  render. Only when a guarded string (message content, reasoning, tool call names, arguments and
  ids, tool results, tool descriptions and parameter schemas; never `role` or `type`) spells a
  control token, the prompt is rendered twice: once as before (B) and once with every such
  occurrence replaced by one control token that B does not contain (the sentinel, A). Both
  spellings are single added tokens, so every other text tokenizes identically. A and B must have
  the same length and agree everywhere except where A holds the sentinel; there B holds the control
  token the content spelled, and that position is replaced by the spelling's ordinary tokens. Any
  other difference means the template transformed content (trimmed, rewrote, tested or moved it):
  the check is repeated without assistant history (whose reasoning markers some templates parse),
  and otherwise the unguarded prompt is used and the engine logs why on stderr (no content is
  logged). Content without control-token spellings is rendered once, token-identical to the
  unguarded path, so prompt caches and token counts are unchanged.
- Guarded spellings are the tokenizer's special added tokens (HF `special: true`, llama.cpp
  `CONTROL`) and pipe-delimited markers (`<|...|>`, `<｜...｜>`, `<|channel>`, `<channel|>`) that some
  conversions declare non-special. Whitespace runs and word-like added tokens (for example `<think>`
  or HTML tags) keep their current tokenization. Ordinary tokens of a spelling are produced by
  cutting it one character into each added-token spelling it contains (HF tokenizers and llama.cpp
  user-defined tokens match added tokens even without special parsing) and encoding the pieces; the
  pieces decode to the same text.
- Harmony (gpt-oss) text segments are encoded the same ordinary way.
- The GGUF guarded ids replace the tokenization of the rendered prompt in `generate_rendered`;
  `render_chat` reports their count, and `lab_gguf_chat_prompt_tokens` returns them with the
  outcome. An isolated plan carries `prompt_ids`, checked against the loaded vocabulary. A guarded
  prompt keeps a GGUF draft model off for that request (its tokenizer check compares the rendered
  text), which the response reports as a tokenizer fallback.
- Not covered yet: the GGUF sampling-controls route (`logit_bias`, `banned_strings`,
  `token_healing`), which sends the rendered prompt as text; and a visible warning in the model's
  details for a template that keeps the unguarded path (only the stderr line exists).
- Output parsing already recognises Qwen's `<tool_call>` opener only as its dedicated token id
  (`ToolCallConstraint.swift`). On the MLX token loop the end-of-reasoning marker follows the same
  rule when it is one dedicated token: a sampled-token counter (read lazily, so decoding is not
  synchronized per step) tells the reasoning splitter how many dedicated end tokens were sampled,
  and the same text written with ordinary tokens stays reasoning. Gemma 4 `<|channel>` spans and
  the tool-call opener use the same counter (`ChannelSpanFilter.sampledStarts`, the tool opener
  counter in `NativeAPIGeneration.swift`, which requires one sampled opener id per accepted call); one
  generation function serves the MLX chat completions, Responses and streaming routes. On every MLX
  tool-protocol stream (`NativeGuardedToolStreamTask.swift`, shared by `NativeAPIGeneration`,
  `NativeMTPGeneration`, `NativeDFlashGeneration` and `NativeSpeculativeGeneration`), formats whose
  opener is a single dedicated added token (`DedicatedMarkerCounter.dedicatedToolOpener`, e.g. Qwen
  `<tool_call>`, Gemma 4 `<|tool_call>`, Mistral `[TOOL_CALLS]`) instantiate `ToolCallProcessor`
  only when that dedicated token id is sampled and reset it as soon as the call finishes or rejects.
  Ordinary tokens that spell `<tool_call>…</tool_call>` or `{…}` therefore bypass `ToolCallProcessor`
  and stream directly as literal `content` without dispatching a call or failing the turn with a
  rejected-call error (row 2673). Framed token protocols (`gptOSS`, `atem`) keep their existing
  token-id stream decoders, and Llama 3's `<|python_tag|>` never gates a call: Llama 3.1+ templates
  ask for bare JSON calls with no opener, which an opener gate would drop
  (specs/meta-open-models.md, "Tool calls"). Model-configured stop strings in `effectiveStopStrings`
  whose spelling resolves to a single dedicated added token in the token loop's EOS set
  (`DedicatedMarkerCounter.textOnlyModelStopStrings`) stop generation only when that dedicated EOS
  token id is sampled — never via substring matching on ordinary-token text such as echoed
  `<|im_end|>` or `<end_of_turn>` — while multi-token model stop strings and caller-supplied
  `request.stop` sequences continue to match decoded text.
- **Output markers on GGUF.** llama.cpp's chat parser (`common_chat_parse`) reads the decoded answer
  as text. The generation loop therefore records the byte span of every piece a dedicated added
  token produced (llama.cpp `CONTROL` or `USER_DEFINED`, the same set the prompt guard matches).
  Before each parse (streamed and final, and the output-limit tool-call check), every other
  occurrence of an added-token spelling in the answer — that is, one the model wrote with ordinary
  tokens — gets an unforgeable sentinel (U+E000) inserted after its first character, so the parser
  cannot match it as an end-of-reasoning, tool-call or channel marker. Sentinels the model wrote
  itself are escaped by doubling first. After parsing, every parsed field (content, reasoning,
  content parts, tool call names, arguments and ids) has the inserted sentinels removed and the
  doubled ones restored, so the returned text equals what the model wrote
  (`lab_gguf_output_guard.hpp`). Stop sequences are checked on the restored content. A diagnostic
  entry point, `lab_gguf_parse_chat_output`, parses a given token sequence exactly as generation does
  and reports how many spellings were neutralized. Raw completions are not parsed and are unchanged.
- The raw-completion API (`rawPrompt`) and the `/tokenize` utility keep their explicit
  `parse_special` behavior; the guard applies to chat-shaped requests.

### Acceptance

- Golden tests for Qwen3, Llama 3, Gemma, Harmony and a DeepSeek V4 encoding: a user message, a tool
  result and an attached document that contain each family's control-token spellings encode to
  ordinary-token sequences, while the template's own control tokens keep their ids; the encoded
  prompt equals the template-rendered prompt's ids for content without control-token spellings.
- A real local MLX and a GGUF model answer a prompt whose tool result contains `<|im_end|>` followed
  by a fake system instruction; the transcript shows the text treated as content, and the fake
  system turn is not obeyed in a fixed check prompt.
- End-of-reasoning and tool markers written as ordinary text do not end reasoning or start a tool
  call, and spelled tool-call text is preserved as literal content; the dedicated ids still split
  reasoning and dispatch calls (`ControlTokenOutputMarkersMLXRow2673Tests`,
  `ControlTokenOutputMarkersRow1694Tests`, and `tests/fixtures/engine-output-markers.row2673.mjs`).
  On MLX (`Qwen3-8B-4bit`): genuine `<think>` / `</think>` (`151667` / `151668`) and `<tool_call>`
  (`151657`) split reasoning and dispatch calls, while ordinary-token spellings of `</think>` stay
  inside `reasoning_content` and ordinary-token spellings of `<tool_call>…</tool_call>` stay literal
  `content` with zero `tool_calls`.
  On GGUF: token-level parse checks on the Qwen3-1.7B Q8_0 vocabulary and template (genuine ids
  versus the same spellings cut into ordinary tokens, and model-written U+E000 characters), and real
  generation where a logit bias of -100 on the dedicated `</think>` or `<tool_call>` id makes the
  model spell the marker; the spelling stays reasoning or content and no tool call is parsed, while
  the unbiased control run splits reasoning and parses the call
  (`docs/parity-workstreams/receipts/1694-output-marker-ids-20261024/`).

## Mapped without a new row

See the feature map entries for DeepInfer in
`docs/parity-runtime-extra-feature-map-2026-09-27.json`. Decode-latency-budgeted prefill chunking
from a fitted cost model (described in DeepInfer's deployment Q&A for its closed load balancer) is
recorded there against rows 1222, 1450 and 1042 as a follow-up candidate, not as a row.

## Row 1693: guided output, sampled verification and batch scheduling (2026-10-30)

The sampled verifier (`NativeDSparkVerifier.sampled`) was already the lossless rule: accept a draft
token with probability `min(1, p/q)`, resample the first rejection from the normalised residual
`max(0, p - q)` and sample the bonus token from the target, with the request's temperature, top-k and
top-p applied to both distributions. What was missing from the route was guided output, and the
batch scheduling is still not reachable from serving.

### Guided output (implemented)

- `NativeDSparkStructuredGrammar` wraps the same `StructuredOutputMatcher` the plain path uses. It
  answers `allows(token)` for the current state, advances over accepted tokens, and restores the
  exact state on `rollback(count)`.
- `NativeDSparkGeneration` builds it from the request's `responseFormat` and the load's token
  vocabulary, passes it to `NativeDSparkIterator`, and no longer refuses a structured request. The
  first emitted token is masked before it is sampled (or, for greedy, chosen among allowed tokens).
- Drafts are grammar-constrained: `NativeDSparkHead.draftSampled` masks each position's draft
  distribution with the grammar before drawing, and the caller rolls the matcher back over the
  proposals, which are not yet part of the answer. The verifier then masks every position's target
  distribution, so acceptance compares the same restricted support on both sides and the emitted
  tokens follow the masked target exactly.
- Verification ends the verified prefix at the first draft token the grammar rejects (an unconstrained
  greedy draft can still be one); the correction is sampled from the masked target and the matcher
  advances over it exactly once. A rejected draft suffix never touches the matcher.
- A seeded guided request is refused: row 504's seeded rule samples without the matcher, so the
  pair would silently serve unconstrained output.
- Not yet: a reasoning gate (a thinking request is still refused on this route), and validator
  feedback after generation (the plain path validates the finished document; the DSpark route
  returns the constrained text as is).

### Batch scheduling (wired at the orchestrator level)

`NativeDSparkBatchScheduler` and `NativeDSparkStepRateEstimator` implement the paper's admission
rule over several rows' survival probabilities against a step-rate profile kept current from a
running median of measured step times, and `NativeDSparkBatchStatistics` records per-row scheduled
lengths and acceptance. `NativeDSparkContinuousBatch.step` is the reusable driver that ties them
together for one step: it admits per-row verify lengths from the shared profile, verifies every row
under its own grammar and sampling with counter-based uniforms (so a row's outcome never depends on
its peers), and returns each row's accepted prefix — the exact rollback boundary its target keeps —
plus the step's statistics. The `targetLogits` closure is where the MLX row-batched verify forward
plugs in when a `parallel > 1` load serves drafts; until then each row is verified by its own
forward, and a load with `parallel > 1` and a draft is still refused, so the scheduler has no second
row to admit from serving. The one-target-forward batching itself is the remaining work and is not
claimed here.

### Verification

`NativeDSparkGrammarRow1693Tests` drives the real matcher and verifier without weights: a matcher
accepts a document prefix and rejects a wrong byte, `rollback` restores the exact state, a
grammar-rejected draft ends the prefix at that position with an allowed correction, 40 000 sampled
verifications of one draft token follow the target distribution within 0.01 per token, and a grammar
restricts the emitted distribution to the allowed tokens. A real DSpark pair run — the row's other
half — is **not run**: no DSpark draft package is on this Mac (`Dogacel/Qwen3-8B-DSpark` is absent),
and the downloaded `dspark-Mistral-Large-4-1T-A52B-Q8_0.gguf` is a GGUF MTP head for a checkpoint
the pinned llama.cpp cannot load, not an MLX DSpark package.

## Verification (2026-10-30)

The merged tree builds and `NativeRoutedExpertPagerRow2293Tests` runs to **8/8 passing** under
`swift test --skip-build` (real two-shard safetensors, cache bounds, read-ahead, refusals, plan).
The plan now refuses a `first_k_dense_replace` past `num_hidden_layers` instead of forming an
invalid range and trapping. Gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm
check:english`, runtime identity — pass. Still absent: the DeepSeek-V4.1 checkpoint, a model forward
over paged experts and decode tok/s.

## Native V4.1 registry admission

The `deepseek_v41` registry entry owns graph admission before building the decoder or loading
weights. The text contract accepts the published compact source-layer lists and also accepts
explicit per-layer source mappings. A compact list identifies successive producers for the
compressed layers and has no effect on plain sliding-window layers. Each compressed layer needs
a preceding or same-layer KV and indexer producer.

V4.1 compression, sharing, Engram, YOCO, DSpark, and the vision tower require V4.1 execution.
The V4 compressor schedule and sanitizer cannot substitute for them. The registered text adapter
admits a V4.1 pack only when the declared graph consists of plain sliding-window text layers and
has no unsupported declarations. Refuse other graphs before allocation with named feature
diagnostics. This policy covers earlier packs that previously reached the V4 factory and prevents
loading a materially different graph. No checkpoint files are modified.

The plain text graph uses V4.1's pre-mix handoff between sublayers and its final FFN pre-mix for
the output reduction. Its query projection has no additional per-head normalization. This
high-precision path does not reproduce the source FP8 activation round trips. The Engram contract
uses `engram_vocab_size` as the hash bucket base and validates the compressed vocabulary and raw
pad token against the trunk vocabulary.
