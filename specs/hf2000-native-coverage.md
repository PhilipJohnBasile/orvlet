# Frozen 2,000-repository native Mac coverage target

The target is the exact 2,000 repository IDs and ranks in the owner's October 6, 2026
audit. `docs/model-coverage/hf2000-2026-10-06/original-model-engine-matrix.jsonl` is an
unchanged copy of that input. Its download counts are the Hub's monthly metric; this
inventory is not a rolling 365-day ranking. Annual ranking requires a separately sourced
inventory and cannot silently replace these IDs.

`coverage.jsonl` derives one stable identity per original rank and repository. Revision
resolution is dated separately from ranking. The pinned revision, Hub file listing,
configuration summary, access status and candidate task/format paths are research evidence.
They are not model execution or a final artifact classification. Standalone models,
adapters, component bundles, fixtures and kernel packages require explicit artifact review.
No entry disappears because it is gated, too large, specialized or not yet implemented.

Implementation and acceptance are separate fields. An accepted checkpoint needs its exact
repository/revision and consumed artifact hashes, native task/head and preprocessing,
meaningful outputs and accuracy, identified Mac hardware, actual accelerator evidence,
peak memory and end-to-end timing, offline repeat execution, cancellation and unloading.
An adapter or component needs its applicable integration evidence. Shared architecture
tests never substitute for checkpoint-specific execution. CPU preprocessing and neural CPU
fallback must be recorded separately. Remaining dependencies and gaps stay visible.

The existing engine process, memory governor, Host admission, cancellation and tool
permissions remain the owners of execution. This coverage record does not download models
automatically, add a vendor catalog, execute repository code, accept licenses or reset user
data. Export/reference tools may use Python during development; bundled inference stays
native, with macOS 27 minimum. The full goal remains open until every original entry has
its reviewed applicable outcome and required runtime evidence.

## Receipt-recounted acceptance and dated access re-check (row 1458)

`scripts/check-hf2000-coverage.mjs` recounts Accepted entries from their own receipts
(`auditAcceptedReceipts`): every referenced execution and accelerator receipt file must
exist, the execution receipts must name the exact pinned revision and bind at least one of
the entry's recorded artifact SHA-256 values, a fixed numerical tolerance must be recorded,
and the accelerator evidence must carry Metal/GPU intervals. Its JSON output reports
`gate2Qualified` and every `gate2Deficient` entry with its reason. An entry that fails this
audit is not counted as receipt-qualified anywhere; the audit reports, it never rewrites the
coverage record or its acceptance field.

`scripts/hf2000-access-recheck.mjs` is a separate, dated, anonymous, read-only Hub
observation: for each frozen rank it asks the public model API whether the pinned revision
still resolves and what the current head, gating and visibility are, honours the published
rate limit, and writes a new receipt file. It never downloads weights, accepts a license,
sends credentials or edits the frozen files; drift it finds is recorded, not applied.

Sampled original CPU references may be re-run against downloaded exact-revision assets with
the existing `scripts/reference-hf2000-bert-*.py` tools and compared to the committed
reference with `scripts/hf2000-compare-reference.mjs` (identity, artifact hashes and token
IDs exact; numerics within the receipt's own tolerance; sanitized summaries are compared by
the same SHA-256 derivation, so fixture text is not republished). A CPU re-run reproduces the
reference side only; native/Metal parity remains the batch receipt's evidence.

An Accepted entry whose record lacks artifact hashes gains them only from a real re-run of its
accepted comparison, never by pasting values: download the exact pinned revision, hash every
file the run consumes (cross-checked against the Hub LFS SHA-256 or Git blob ID), and re-run the
original reference and native comparison against those files. The coverage record's
`artifactHashes` then lists exactly the consumed files, and the re-run receipt is appended to
`executionReceipts` so the audit can find the binding. CLIP rank 13 uses
`scripts/reference-hf2000-clip-classification.py` (original CPU float32 graph with the Pillow
image processor; the Transformers 5 torchvision default resamples differently) and
`scripts/verify-hf2000-clip-classification.mjs` (built engine, `/v1/multimodal/classify`,
offline sandbox, absolute tolerance 0.001 on every logit and probability, frozen gold labels).
Its Metal interval evidence remains the original accepted receipt's.

## Published classifier validation and live accelerator evidence

The exact ELECTRA discriminator batch covers frozen ranks 5 and 1007 through the
existing text-analysis task owner. Retain all original tensors, including the base
checkpoint's inactive equal-width projection. Compare complete token IDs and every
position's discriminator logit and sigmoid score with the original eager CPU
float32 graph. Ordinary, Unicode, special-token and full 512-token cases keep fixed
0.001 logit and 0.0001 probability tolerances. Independent token scores do not
establish authorship detection or downstream fine-tuned task support. Representative
corruption accuracy remains distinct from numerical parity. Helper, live GPU and
signed app evidence stay separately bound to the exact binary and artifact hashes.

The rank-135 SST-2 validation tool uses the complete 872-row published validation
split at a fixed dataset revision and SHA-256, the frozen original model revision,
and its previously qualified native artifact. The independent CPU reference loads
the original checkpoint with eager float32 Transformers; the native request uses
the installed engine's existing authenticated encoder API. Both use the original
tokenizer without truncation or padding. Every row must retain its exact token IDs,
labels and probabilities within the existing 0.001 logit / 0.0001 probability
tolerances. No examples are dropped, and mismatches remain in the receipt.

Record gold-label accuracy, confusion counts, reference agreement, per-row hashes,
latencies and governor state separately. This published validation split is not a
new unseen test set, and numerical parity does not guarantee useful accuracy on
another task or distribution. Preserve the dataset's unresolved license metadata;
do not commit its text or package it with the app. Reference dependencies and
Python are development tools only. The run blocks external networking after the
explicit asset download and retains cancellation/unload evidence as separate gates.

Live Metal System Trace evidence binds the installed helper's hash and process to
each exact checkpoint request using recorded timestamps. Filter exported GPU and
memory records to that process; other apps' GPU activity is not evidence. Record
actual compute intervals, command-buffer errors and allocation measurements.
Compiled shader names alone do not prove shader execution. Keep profiler overhead
separate from uncaptured timing, preserve failed captures/replays, and exclude
environment variables, private device identifiers and user data from published
receipts. These checks supplement, rather than replace, actual-app and lifecycle
qualification.

## First encoder cross-encoder batch

### Repeatable original-checkpoint app qualification

The development app fixture accepts an explicit original-reference file. Bind its
repository, rank and revision to the unchanged frozen coverage row before launching
the signed app, then compare all consumed local artifacts with the reference hashes.
Only the existing exact rank-two reference may infer its historical Identity score
activation; new references declare Identity or Sigmoid and the corresponding API
scoring name. Compare displayed scores with the original activated scores, preserving
stable index ordering and document text. Unsupported activation or changed identity
is a fixture failure, not a substitute model. Negative API-only inputs and explicitly
marked API maximum-batch cases remain in the reference and are reported as omitted
from this app fixture rather than credited as UI successes.

An explicit capture-off fixture option avoids recapturing unchanged production code
when a separate request-associated live GPU trace is planned. It cannot claim an app
capture or accelerator execution by configuration alone. Ordinary offline refusal,
Stop/repeat, checkpoint persistence, fixed score tolerance and isolated profile
ownership remain required. The production app, inference path and native picker are
unchanged; ordinary native selection and actual GPU execution retain separate receipts.
The Stop fixture clicks as soon as the active control is available, without an
artificial delay that can let a small model finish first. A completed request is
not cancellation evidence; retain that failed probe and require the existing
registry's cancelled result before crediting Stop.

The existing `/v1/rerank` and aliases additionally accept
`bert-reranker:/absolute/local/checkpoint`. This explicit selector is owner-loopback only,
like the existing Qwen selector. It uses the existing native reranker actor's request gate
and Host model-turn lease, the process governor and MLX pool. There is no second model
queue or persistent model cache. Weights and scratch leases remain alive through loading,
GPU evaluation and cancellation; all are released before the request completes.

The first batch admits data-only, dense BERT `BertForSequenceClassification` checkpoints
with one relevance logit, absolute positions, GELU and a complete single safetensors file.
Geometry, tensor names, shapes, floating dtypes, payload ranges and tokenizer artifacts
are validated before MLX loading. Custom code, quantization, unsupported heads and alternate
graphs are explicit errors. Existing MLXEmbedders supplies the encoder, CLS pooler and
classification head; registration alone is not a support claim.

Each query/document pair is `[CLS] query [SEP] document [SEP]`, with the checkpoint's actual
WordPiece tokenizer, segment IDs 0/1 and complete attention mask. Pairs over the declared
position window are refused, not silently truncated. Input limits remain 64 documents,
64 KiB per text and 1 MiB total, with at most 32,768 decorated tokens per request.
Inputs and artifact identities are checked before and after evaluation, and cancellation
is checked between every pair. The consumed metadata cannot change during admission/loading.

Scores preserve the checkpoint's declared single-logit activation: Identity returns its
raw logit; Sigmoid returns a stable probability. A missing declaration defaults to Sigmoid,
the single-label CrossEncoder convention. Unsupported activation functions are refused.
Responses name `bert-cross-encoder-logit` or `bert-cross-encoder-sigmoid`; existing Qwen
yes/no probabilities and bi-encoder cosine scores retain their distinct names. Output
sorting, original indices, `top_n`, `return_documents` and usage retain the current protocol.

Verification requires admission and numerical behavior tests, the exact rank-two
`cross-encoder/ms-marco-MiniLM-L6-v2` revision, an independent CPU reference, native GPU
execution, lifecycle and later real installed-app acceptance. No checkpoint is accepted
by this specification or by a source test alone.

## Dense sentence encoder preprocessing and generic Unigram tokenizers

The bounded rank 1, 3 and 4 checkpoint batch uses the existing selected embedding
model, `EngineModelHost` admission gate, governor, MLX pool and public embedding API.
It adds no request-selected model or secondary state owner. The independent reference
preserves each exact checkpoint's tokenizer, sentence length, pooling and modules.
Orvlet's established complete-window weighted mean and final L2 normalization are
reported explicitly alongside the original pipeline, including a pipeline with no
Normalize module. Long-input reference cases use that declared product policy.

A sentence-transformers `do_lower_case: true` setting lowercases the trimmed input
before the checkpoint tokenizer. The flag must be a JSON boolean; invalid declarations
are refused. The preprocessing becomes part of the embedding identity so an index
cannot reuse vectors produced by a different policy. Existing false/absent settings
retain their identity and processing. Query instructions are explicit input text;
declared prompt modules remain refused until a prompt-aware adapter is qualified.

For the published generic `PreTrainedTokenizerFast` class with a declared Unigram
model, use the public Swift tokenizer's Unigram implementation by selecting its
registered `XLMRobertaTokenizer` class in memory. Retain the original normalizer,
pretokenizer, postprocessor, vocabulary, added tokens and files. Never fall back to
BPE for that input, rewrite the downloaded metadata or infer a chat task. Unsupported
graphs and tokenizer metadata must produce a refusal rather than crash the helper.
The reviewed generic graph is Precompiled normalization, WhitespaceSplit/Metaspace
pretokenization, TemplateProcessing and Metaspace decoding. Admission checks the
bounded scored vocabulary, unique binary token names, unknown-token index and valid
single/pair templates before public constructors run. Other generic graphs require
their own adapter and checkpoint evidence.

Dense BERT sentence encoders admit all encoder and pooler tensors, their declared
shape, dtype and byte ranges, and any absolute position buffer before the public loader
can discard that buffer. Admission reuses the existing BERT geometry/tensor validators;
the sentence adapter removes the classification head expectation and handles a
consistently unprefixed original encoder. Loading and evaluation explicitly select the
GPU. Float32 comparisons retain the existing full-precision startup policy. Cancellable
inspection and post-load file validation retain the existing stale-file fences.
The existing request meter starts after the encoder is loaded and finishes on every
terminal path. Explicitly armed developer Metal captures cover embedding evaluation
through that meter, with no new capture owner or background capture.

The retained installed-helper baseline succeeds for rank 1, refuses valid rank 3
preprocessing, and exits while loading rank 4 with `BPETokenizer requires merges`.
The same task inputs must pass on the repaired helper before checkpoint evidence is
advanced. Independent numerical results, real app selection, offline lifecycle,
accelerator operation review and final acceptance remain separate gates.

## Dense BERT precision and XLM-R Unigram empty boundaries

The next exact checkpoint batch retains frozen ranks 21, 28, 30, 85, 119 and 198.
The original installed helper passes ranks 85 and 119 but refuses rank 21's
sentence boundary and exceeds the fixed cosine tolerance for ranks 28, 30 and 198.
Preserve that combined failure receipt. Vector tolerance stays 0.00001 and cosine
comparison tolerance stays 0.000001; neither is relaxed to admit a checkpoint.

Dense BERT sentence evaluation keeps the same selected embedding owner, governor,
model-turn, cancellation and complete-window policy. Use a private native encoder
actor behind that owner for the strictly admitted original dense BERT graph. It
loads the existing fully checked encoder/pooler tensor set without rewriting or
fabricating weights. The pinned public model uses fused attention with no public
choice of the eager evaluation path. The native path uses public MLX operations
for the original Q/K/V matmul, division by square-root head width, precise softmax,
output projection, residual LayerNorm and GELU. Preserve absolute positions,
zero segment IDs for each single sentence and the declared LayerNorm epsilon.
The complete pooler remains admitted even when declared CLS/mean hidden-state
pooling does not execute it. RoBERTa/Core ML and task-head owners remain separate.
Every parameter is validated again after the hashed selection before loading.

A reviewed BertModel with the original XLMRobertaTokenizer Unigram graph may need
an empty-text repair: the public standalone Metaspace pretokenizer inserts a
metaspace token for empty input. That must not become a sentence content token.
Only for the validated original scored vocabulary, Precompiled plus exact
space-collapse normalizer, Metaspace settings and explicit single/pair marker
templates, the native tokenizer returns no plain tokens and the original two
markers for empty text. All nonempty text uses the public tokenizer unchanged.
Keep strict single-sentence boundary comparison and checkpoint file identity;
other graphs require their own adapter rather than guessed markers. Original
configuration, vocabulary, normalization and checkpoint files are unchanged.

First prove original CPU loading and numerical/tokenization behavior for all six
exact revisions, then repeat the combined failed native gate with the same inputs
and tolerances. Regression coverage includes the prior BERT and MPNet checkpoints.
Real installed Library choice, offline startup, task output, restart persistence,
Metal work, cancellation, memory, performance and final applicable criteria remain
separate evidence. Original E5 query/passage prefixes and BGE retrieval instructions
remain explicit task-policy criteria; this numerical batch cannot award those.

### Stable float32 GELU for dense BERT sentence encoders

The installed thirteen-checkpoint comparison reproduces the rank 28, 30 and 198
similarity failures. An independent operation-isolation diagnostic identifies
float32 GELU error as material; higher-precision matrix multiplication or LayerNorm
alone does not close the failure. Preserve those diagnostics and the original
vector (0.00001) and cosine (0.000001) tolerances.

The admitted dense BERT sentence encoder evaluates GELU through one public MLX
Metal kernel. Compute the Gaussian tail directly rather than subtracting nearly
equal values in `1 + erf(x / sqrt(2))`. Approximate the scaled complementary error
function on bounded intervals with reproducibly generated coefficients, use a
compensated exponent and precise exponential, and retain float32 inputs/outputs.
The activation stays on the GPU, under the same tensor actor, request gate, memory
pool and cancellation fences. It introduces no model state, queue, persisted
settings, network work, CPU neural fallback or dependency patch. Unsupported
activation dtypes/devices are refused at this internal boundary. Other encoder
families and task heads keep their currently qualified implementation.

The dense BERT embedding pipeline identity gains a stable-GELU revision so an
existing index cannot mix vectors from the old and repaired numerics. Original
checkpoint bytes, revision, tokenizer, pooling, prompts and window policy remain
unchanged; no stored user data is reset. Verify identity separation separately.

Compare the kernel against independent Double `erfc` values across interval
boundaries, near zero, negative tails and full encoder tensor shapes. Measure
uncaptured warm kernel and checkpoint timings on identified hardware; do not infer
speed from a captured trace. Repeat the exact failed thirteen-checkpoint gate and
targeted regression tests. Installed-app selection, offline behavior, restart,
operation capture and final applicable checkpoint criteria remain separate gates.

## Dense MPNet sentence encoder batch

The bounded MPNet batch retains ranks 14, 230, 287, 583 and 855 at their frozen
revisions. It uses the existing selected sentence encoder, model-turn admission,
memory governor, MLX pool, API request meter and capture owner. `NativeEmbeddingModel`
owns exactly one runtime. A local MPNet actor owns its private MLX tensors and tokenizer;
its synchronous encode operation cannot interleave GPU evaluation. It is an alternative
encoder implementation behind that owner, not another accepted request queue or cache.
The public pinned embedder package cannot construct an external `EmbeddingModelOutput`,
so the adapter uses public MLX/MLXNN operations without changing dependency internals.
The existing token-window and pooling implementation is shared between encoders.

Rank 855, `FremyCompany/BioLORD-2023`, remains in the full target but has a separate
licensing gate. Its pinned model card requires UMLS and SNOMED CT licenses before
use. Record the applicant's issued approval separately from model acceptance and
from rights to distribute data or serve other users. Opening the official UTS
application, accepting terms, submitting a request and receiving approval are
distinct states; none may be inferred from a public model download or license tag.
The U.S. route includes the SNOMED CT affiliate agreement in the UMLS agreement.
The other four MPNet checkpoints can proceed independently. Retain the earlier
BioLORD CPU reference as a diagnostic result, not licensed or accepted coverage.
The applicant-provided NLM approval email was reviewed on October 7; it lists
SNOMED CT access. This clears the pending-approval hold for recipient-controlled
local qualification. New exact-checkpoint runtime evidence is required; neither
public redistribution nor licenses for other users are inferred. See the
BioLORD application-status receipt for evidence provenance and historical states.

Admit data-only dense MPNet base encoder weights with GELU, the declared LayerNorm
epsilon, padding token 1, 32 bidirectional relative-attention buckets and a complete
single safetensors file. A historical `MPNetForMaskedLM` architecture label is allowed
only with the complete original base encoder tensor set and sentence pipeline; it does
not add or claim a masked-language head. Validate every floating tensor's name, shape,
dtype and payload range, the complete pooler and relative-attention table, and any
published I64 absolute position buffer. No task head, missing weight, alternate layout,
extra module, quantization or custom code is silently discarded. A full float32 process
policy remains required; each original checkpoint is compared at the existing fixed
vector and cosine tolerances.

MPNet computes padding-aware absolute positions, learned relative-attention bias with
the published bidirectional logarithmic distance buckets (maximum distance 128),
query/key/value/output projections, residual LayerNorm and GELU feed-forward layers
using the GPU through public MLX operations. The shared sentence path applies each
checkpoint's declared maximum length and mean/CLS pooling. Complete token windows,
weighted by undecorated token count, and final L2 normalization remain the explicit
product policy. Original unnormalized vectors and dot-product task policy remain
separate open options; these checkpoints must not be presented as finally accepted.

For reviewed MPNet WordPiece graphs, select the public `BertTokenizer` class in memory,
preserving original normalization, pretokenization, vocabulary, special tokens and
sentence marker semantics. The pinned public RobertaProcessing implementation ignores
`addSpecialTokens: false`; after validating its exact MPNet marker graph, express the
same single/pair markers with public TemplateProcessing in memory. Plain token windows
must exclude those markers and decorated windows must include exactly the original
ones. A missing tokenizer-class declaration may be resolved only for this validated
MPNet graph, including the Hub reader's synthesized `MpnetTokenizer` spelling. The
downloaded files are unchanged.
Malformed/unsupported graphs are refused before constructors; they never enter BPE.
Token IDs and padding positions must be validated before embedding table lookup.

Checkpoint-specific independent CPU references, offline native execution, real Library
selection, repeat/unload/cold restart, numerical comparisons and acceleration captures
are required before advancing their scoped evidence. Complete operation review, peak
accelerator memory, representative performance/hardware, cancellation and other final
gates remain recorded separately. The frozen target remains 2,000 entries.

## Explicit original sentence pipeline

`POST /v1/embeddings` accepts the optional local extension
`"orvlet": {"embedding_profile": "checkpoint"}`. Absent, null or an explicit
`"embedding_profile": "orvlet"` retains the current complete-window, final-L2
policy used by knowledge indexes and existing callers. The checkpoint profile
uses the selected dense sentence encoder's admitted Transformer/Pooling/optional
Normalize graph: trim and declared lowercase preprocessing, its actual tokenizer
boundaries, truncation at its declared sentence length and declared truncation
side, its declared pooling, and L2 normalization only when its original module
graph contains Normalize. No implicit E5/BGE instruction or guessed prompt is
added; task-specific instructions remain explicit input and a separate gate.

The existing `EngineModelHost` remains the sole selected/resident encoder owner.
The request passes the same arrival-order gate, selection revision check,
signature admission, memory leases, cancellation and stale-result fences. Its
profile is per request and is never persisted or applied to knowledge indexing,
reranking or Ollama calls. Dense BERT and MPNet evaluate through their existing
tensor actors and public MLX GPU operations. Unsupported encoder backends refuse
the checkpoint profile rather than silently returning product-policy vectors.
There is no second cache, endpoint listener or model selection path.

The validated response includes `orvlet.embedding_pipeline` with the effective
profile, truncation side, token limit, pooling and normalization. This metadata
comes from the admitted encoder, not a request echo. Raw output can legitimately
be nonunit or zero; it must remain finite and have the exact native dimensions.
The checkpoint identity includes the explicit pipeline and normalization, while
the default pipeline identity and existing stored vectors remain unchanged.
Malformed or unknown extension fields, unsupported profiles and unqualified
module/tokenizer graphs are refused. No checkpoint files or local data migrate.

Before implementation, retain the installed helper's refusal of the new profile.
Compare both profiles for each of the thirteen already reviewed sentence
checkpoints using the original independent CPU pooled vectors at the fixed
1e-5 vector and 1e-6 cosine tolerances. Include long-input truncation, normalized
and raw module graphs, metadata, repeat, unload/reload and unsupported-backend
refusal. Packaged-app qualification selects each encoder through Library and
uses the application's owned API for the explicit profile, then sends an ordinary
embedding request on that same resident encoder against its separate default-policy
reference. After restarting the isolated app, the saved encoder selection must
remain active and the explicit checkpoint request must still use its declared
pipeline. The request profile itself must not become a saved setting.
Model-specific task quality, alternative formats, accelerator operation
review, memory/performance and actual packaged-app qualification remain distinct
required evidence.

## Float32 accuracy and published position buffers

The next task batch is specified in [Native BERT tasks](orvlet-engine-bert-tasks.md).
It adds the actual masked-word prediction head and a published next-sentence head
through the existing request owner. Exact-checkpoint execution and applicable final
acceptance remain required; it is not a chat or embedding architecture registration.

Before any MLX operation, the engine process defaults `MLX_ENABLE_TF32` to `0` when the
variable is absent. This uses full float32 precision on Metal. It does not disable the
GPU or the pinned runtime's float16, bfloat16 or quantized tensor paths. An explicitly
provided value remains untouched; no request changes this process-wide, cached policy.
The first BERT path requires `MLX_ENABLE_TF32=0` and refuses other values with an
actionable restart message. Its fixed numerical tolerance is not relaxed to accommodate
the lower-precision float32 path. Embedded callers must set the policy before initializing
MLX; engine-process startup does not configure a separately embedded library.

When the published safetensors includes `bert.embeddings.position_ids`, admission checks
both its I64 shape and its complete little-endian contents. Only the absolute sequence
`0..<max_position_embeddings` may be removed by the public model loader. An altered or
incomplete position buffer is refused instead of silently replaced.

## Five exact original BGE checkpoint closures — v310

The five original BGE checkpoint closures (`docs/parity-workstreams/receipts/bge-sentence-closure-2026-10-08/README.md`) bring exact coverage to **31 reviewed / 31 verified native helpers / 14 Accepted of 2,000**. Signed .5 passes 330 native vectors and 165 fresh app vectors, five saved-choice restarts, Work Offline denial, five actual connection cancellations and ten zero-unload checks. Ten separate requests contain 118 actual Compute Active intervals with zero ownership or command-buffer errors. The original CPU produces 160 vectors, qualifying declared checkpoint truncation and full default windows with sixteen frozen inputs per model and profile. Query-only instructions and bare-query diagnostics retain original behavior; no broad benchmark, speedup or claim that instructions always improve scores. The universal assessment remains Partial / Partly integrated; whole-ledger counts and historical workflow remain unchanged.

The applicable scope is the exact original F32 Safetensors graphs and sixteen frozen model-specific inputs per profile. CLS/L2 and declared 512-token right truncation are distinct from complete-window default indexing. Instruction belongs to query text; passages remain bare. Final independent review binds original tensor/tokenizer/model-card/source/tool/reference/runtime identities. Existing deterministic Host/lifecycle fences retain their qualified scope; actual connection cancellation 502 and zero-unload receipts are separate. No mandatory new queued/replacement race matrix, unselected format, all-hardware or unrelated benchmark gate is introduced. Historical source/build checks retain the combined signed .5/v309 scope; this publication adds no production behavior or build.

## v318 — Qualified CLIP scope and bounded T5 progress

The exact original **CLIP rank 13** checkpoint is Accepted on the recorded Apple M5 Max / macOS 27.0.1 scope. Coverage is **21 Accepted, 11 other verified native helpers and 1,968 Not verified**, with **32 reviewed/native-helper checkpoints**. Three original licensed photographs pass independently frozen CPU, native and ordinary native-picker app comparisons. Their three separate API requests contain **90 actual Metal Compute/Active intervals**, totaling **82,253,952 ns** with a **683,098,112-byte** traced allocation peak per request. Three photographs are narrow task diagnostics, not broad benchmark accuracy. The installed app remains **2026.10.8.8**, built from source `120e4092c9144f1b2dd38d92174c9b741c62c82f`; this publication/source commit is distinct. Original T5-small and FLAN-T5-small internal adapters passed 24 component cases (72 arrays), all 20 exact generated sequences and decoded outputs, 104 tokenizer/policy/admission checks and seven policy tests. Their app route, public wrapper, lifecycle and request-contained Metal gates remain open; neither checkpoint is Accepted. Whisper retains its original numerical failure: eight same-input CPU controls and 60 saved-array comparisons narrowed the diagnosis, but established no production repair or new acceptance. Whole-ledger assessment statuses stay unchanged: **1,578 assessments: 1,197 Have, 147 Partial, 206 Missing, 21 Blocked on owner and 7 Out of scope**. Native HF row 1458 remains **Partial / Partly integrated**. No acceptance transfers to other checkpoints. Evidence (`docs/parity-workstreams/receipts/native-clip-t5-progress-2026-10-08-v318/README.md`). Original task inputs, numerical criteria and other checkpoint requirements are unchanged.
