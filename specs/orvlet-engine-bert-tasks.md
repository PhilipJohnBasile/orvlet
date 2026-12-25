# Native BERT text tasks

## ELECTRA replaced-token detection

The existing owner-loopback encoder route adds `task: "detect-replaced"` for
original dense `ElectraForPreTraining` checkpoints. The task accepts one text,
without a pair or top-k setting, and preserves its complete WordPiece token
sequence. It returns one record per decorated input token, in position order:
position, original token ID and token string, raw discriminator logit, and sigmoid
probability of replacement. Boundary and other special tokens are explicitly
marked. These independent probabilities do not sum to one and do not establish
authorship, plagiarism or an AI-text detector.

Admission validates the exact ELECTRA graph, original embedding width, optional
embedding-to-hidden projection, every original encoder tensor and the complete
GELU discriminator dense/head tensors. BERT poolers and classifiers are not
synthesized. GELU, absolute positions and the complete declared window remain
required; other ELECTRA task heads, custom code, shards, quantization or incomplete
assets fail explicitly. Development conversion of a legacy tensor archive uses
weights-only loading and byte-equivalent tensors in a separate safetensors
directory. Original artifacts and revision hashes are preserved.

The frozen Google base archive also publishes a complete 768-to-768 embedding
projection although its declared equal embedding/hidden widths leave that
projection unused in the original Transformers graph. Preserve and validate both
projection tensors when present, and record their inactive status; do not execute
them or omit them from artifact validation. The small checkpoint's 128-to-256
projection is required and executed. Partial or incompatible projections fail.

Word/position/type embeddings, their LayerNorm, optional projection, bidirectional
attention, feed-forward layers, discriminator and sigmoid execute through public
MLX GPU operations in float32. Tokenization and bounded result formatting remain
CPU work. NativeQwenReranker retains request admission, cancellation, model-turn
lease and memory ownership; no second process, state owner or automatic download
is added. The existing service contract validates complete positional coverage,
IDs, special-token flags, finite values and independent probability semantics.

Text analysis exposes Detect replaced tokens with one input and an ordered token
result. A stateless result component renders the existing hook's validated result;
it owns no requests or saved state. Task selection never starts inference. Existing Stop, stale-result fences,
saved checkpoint and transient form ownership remain unchanged. Qualification
uses the two frozen Google ELECTRA discriminator revisions at ranks 5 and 1007,
independent original CPU float32 references, exact tokenizer IDs, ordinary and
512-token inputs, explicit model/task refusals and offline lifecycle evidence.
Actual accelerator execution and packaged-app checks remain separate gates.

## DistilBERT classifiers and sentence pairs

The existing `classify` task also admits original dense
`DistilBertForSequenceClassification` checkpoints. Its native graph retains the
word/absolute-position embeddings, fixed 1e-12 LayerNorm, bidirectional attention,
GELU feed-forward layers, and CLS → pre-classifier → ReLU → classifier head.
Inference disables dropout. DistilBERT has no token-type embeddings or BERT
pooler; neither is synthesized. Every original tensor must match the declared
geometry and head. Custom code, quantization, sinusoidal positions and incompatible
activations remain explicit unsupported graphs, without a fallback model.

Classification accepts an optional nonempty `text_pair`, including for existing
BERT classifiers. The complete pair is `[CLS] first [SEP] second [SEP]`, with no
truncation. Returned token-type IDs describe the tokenizer's pair partition;
DistilBERT does not consume them as neural inputs. Single-text IDs remain all zero.
Host validation requires the corresponding monotonic partition for a pair.
Text analysis exposes the optional second text only for classification or the
required second sentence for next-sentence prediction. Switching tasks does not
submit a request; the existing transient state and saved checkpoint owner remain.

`NativeQwenReranker` and its model-turn lease, cancellation registry, governor and
memory pool remain the sole execution owners. DistilBERT uses the same request
route, selector, file-identity admission and short-lived tensor lifetime. The
resident reservation covers every admitted tensor after float32 conversion, even
when the original artifact uses a smaller floating-point type; conversion scratch
is reserved separately before loading. The checkpoint metadata selects the graph before execution; all encoder and classifier
math runs through public MLX GPU operations. CPU tokenization and result formatting
remain explicit. No provider, cache, queue, Python inference or automatic download
is introduced. Existing BERT task responses and saved selectors remain compatible.

Qualification retains the frozen revision and original tensor provenance, compares
complete original CPU float32 logits/probabilities and tokenizer IDs, and covers
single/pair, multilingual and full-window input. Fix numerical bounds before native
execution. Record each checkpoint's license, offline/lifecycle and actual-app
evidence separately; neither one working checkpoint nor a source test qualifies
the other DistilBERT models in the 2,000-entry target.

DistilBERT WordPiece vocabulary keys are byte-distinct UTF-8, including canonically
equivalent Unicode spellings with different original IDs. Admission reads the
Foundation JSON dictionary without bridging its vocabulary into a Swift String-key
dictionary. The immutable native tokenizer preserves every indexed entry, applies
the declared BERT scalar normalization and punctuation splitting, and performs
longest-match WordPiece over Unicode scalars. It retains declared special tokens
before normalization. Unsupported added-token flags, processors, changed boundaries
and malformed or duplicate IDs fail before execution. No vocabulary count check is
relaxed, and published tokenizer artifacts remain untouched. The existing BERT
tokenizer path remains unchanged. Qualification adds the actual multilingual
canonical-collision spellings, controls, accents and special-token cases against
the original Python tokenizer as well as the converted fast tokenizer.
Saved tokenizer batch-padding and truncation preferences are call defaults, not
part of the WordPiece graph. Like the reference call with `padding=False` and
`truncation=False`, this single-record task explicitly disables both. Original
metadata remains intact; short inputs are not padded and over-window inputs are
refused by task admission rather than silently cut.

## Token classification

The owner-loopback `/v1/encoder/predict` route admits `task: "token-classify"` with one `text` (no
`text_pair` or `top_k`) for original dense `BertForTokenClassification` checkpoints. Admission reads
the same single `model.safetensors`, data-only WordPiece `tokenizer.json` and configuration as the
other BERT tasks. `id2label` must cover 2–256 contiguous indices with unique, nonempty labels; any
label count or inverse map must agree; `problem_type` must be absent or single-label. The expected
tensors are the embeddings, the encoder and `classifier.weight` `[labels, hidden]` /
`classifier.bias` `[labels]`; a pooler is neither required nor accepted (token classifiers have
none), and any other tensor fails admission.

The encoder runs on the GPU in float32 exactly as for the other BERT tasks; the per-token linear head
and a softmax over the labels follow, with dropout inactive. The complete token sequence is kept
(text over the window is refused, never truncated). The response has one prediction per decorated
input token in position order: `position`, `token_id`, `token`, `special` (the boundary, padding and
mask tokens), `label_index`, `label` (the most probable label, the lowest index on a tie) and its
`probability`; and `labels`, the checkpoint's label list. The engine checks complete positional
coverage, label indices and names, and probabilities in [0, 1] before replying, and the privacy
lane's client checks coverage and probabilities again. Model library → Text analysis does not offer
this task. Model probabilities are not claimed
to be calibrated. `NativeQwenReranker` keeps admission, cancellation, the model-turn lease and memory
ownership; no second process, cache or download is added.

The privacy filter's neural lane (`specs/privacy-filter.md`, "Neural detection") is the consumer.
Qualification: `tests/privacy-neural-engine-row1493.test.ts` compares the engine's token ids, labels
and chosen-label probabilities with an independent CPU float64 reference (original `tokenizers` and
NumPy) for `gravitee-io/bert-small-pii-detection` at revision
`f8c27a85c51c0168f07b9dcf00265bf0a4097939`.

## Sequence classification

The same owner-loopback `/v1/encoder/predict` route additionally admits
`task: "classify"` with `text`, optional `text_pair` and no word count. It executes
the original dense `BertForSequenceClassification` CLS pooler, tanh and linear
classifier on the GPU. Checkpoint `id2label` must cover 2–256 contiguous indices
with unique nonempty labels; any label count or inverse mapping must agree.
`problem_type: "multi_label_classification"` uses independent sigmoid scores;
`single_label_classification` or an absent problem type uses the Transformers
multi-class softmax convention. Regression, unknown problem types, mismatched
labels, missing pooler/head tensors and task/checkpoint mismatches fail explicitly.
Dropout is inactive for inference. No label vocabulary or decision threshold is
invented. Scores are model probabilities, not a claim of empirical calibration.

Responses retain all labels, original indices, raw logits and probabilities, plus
`classification_mode: "single-label" | "multi-label"`. Single-label probabilities
sum to one; multi-label probabilities are independent and must never be normalized
across labels. Results are descending by probability with index-order ties. The
shared protocol validates this distinction. Model library → Text analysis exposes
Classify text with the same transient inputs/results and existing saved checkpoint,
Stop/correlation/generation fences, request meter and model-turn memory owner.

Original checkpoints with only a PyTorch archive or slow WordPiece tokenizer need
an explicit development conversion. Preserve original files and revision hashes;
load archives with `weights_only=True`, require tensors only, and write a separate
safetensors artifact with a provenance manifest. Materialize the public fast BERT
tokenizer from the original vocabulary/settings and compare IDs with the original
vocabulary-based tokenizer on every qualification input. Never execute repository code or
overwrite originals. Conversion success alone does not establish model support.
Native product inference remains Swift/MLX with no Python subprocess.

Task tokenizer JSON permits at most 32 MiB for multilingual vocabularies, still
bounded to 262,144 unique token IDs by geometry and graph admission. Configuration
JSON keeps the existing 1 MiB bound. Reuse the cancellable, file-identity-checked
metadata reader with an explicit tokenizer-only limit; other callers retain their
previous default bound. No unbounded file read or background download is added.

Qualify the frozen FinBERT, multilingual sentiment and toxic-BERT checkpoints with
independent CPU float32 original-model references, ordinary and full-window inputs,
labels, both probability modes, numerical bounds fixed before native execution,
offline/repeat/unload/cancellation and actual app selection and restart. Keep exact
artifact, GPU-operation, memory/performance and final acceptance evidence separate.

## Masked words and sentence relationship

The frozen inventory includes masked-language checkpoints whose task head must not
be loaded as chat, an embedding or a relevance classifier. `/v1/encoder/predict`
accepts an explicit owner-loopback `bert-task:/absolute/local/folder` selector,
`task: "fill-mask"` or `"next-sentence"`, `text`, optional `text_pair` for the latter,
and `top_k` (1–50, fill-mask only). Inputs retain their complete WordPiece boundaries
and segment IDs. Text limits are 64 KiB each and at most the checkpoint's 512-token
position window. Fill-mask requires 1–8 actual mask token IDs; it predicts each mask
independently from the original masked input, not an autoregressive substitution.

`NativeQwenReranker` remains the sole short-lived encoder request gate. Its existing
Host model-turn lease, process governor, MLX memory pool and request meter own the
new task lifetime as they own relevance. The existing connection cancellation
registry registers the new route before its first model await. Terminal cancellation
wins with HTTP 499, and all admitted weights/scratch and turn ownership are released
before the next task. No new queue, persistent model cache, download or settings owner
is introduced. The request is unavailable through LAN caller scope.

Admission checks data-only dense BERT, GELU, absolute positions, complete unquantized
single-file safetensors, complete tokenizer files, geometry, every tensor name/shape,
floating dtype and contiguous payload ranges. The published legacy LayerNorm gamma
and beta names are normalized in memory without rewriting artifacts. Optional tied
decoder aliases and a complete pooler/next-sentence head are classified explicitly.
The next-sentence task requires that full head. Unsupported graphs, sharding, adapters,
pipeline modules, custom code, incomplete heads and changed files remain explicit
errors and are not silently dropped. A published position buffer must be the complete
absolute sequence. Full float32 policy is checked before any MLX operation.

The original BERT tokenizer may omit `model.type` and `tokenizer_class`. Admission
recognizes that legacy schema only with the BERT model configuration, WordPiece
decoder and prefix, BertNormalizer/BertPreTokenizer and the complete unique indexed
vocabulary. The adapter supplies the known `BertTokenizer` class in memory through
the public tokenizer constructor; published files and their hashes stay unchanged.
Declared incompatible tokenizers or malformed vocabulary/processor data are refused.

BERT task selection keeps the original WordPiece decoder cleanup separate from
the final decoded-string cleanup. An absent
`tokenizer_config.json.clean_up_tokenization_spaces` means false, matching the
pinned original public Transformers reference; supply that default explicitly
to the public Swift tokenizer. Preserve explicit true or false and refuse a
non-boolean flag before execution. Do not rewrite the original
`tokenizer.json.decoder.cleanup`, vocabulary or user configuration. This fixes
the observed `Earth ' s` versus `Earth's` mismatch without changing encoding,
candidate identities, logits, probabilities or comparison tolerances. The custom
DistilBERT/ELECTRA WordPiece path and embedding/reranking owners are unchanged.

The public MLXEmbedders BERT encoder supplies hidden states; its unused relevance
head is not evaluated. All executed encoder parameters are loaded and validated.
Orvlet supplies the checkpoint's actual masked-word dense → GELU → LayerNorm →
vocabulary projection and bias using public MLX operations. The pinned library's
separate language head uses SiLU, so it is not used for a checkpoint declaring GELU.
Word embeddings supply a tied decoder when no separate decoder tensor is published.
Next-sentence logits use the published CLS pooler, tanh and two-class head. Encoder,
head and softmax computation run on Metal; tokenizer, bounded token ranking and text
decoding are ordinary CPU preprocessing/postprocessing and are recorded as such.

Responses name the original model and task, exact decorated input token IDs and
segment IDs, token usage, mask positions and ranked token/logit/probability/text
candidates, or ranked IsNext/NotNext logits and probabilities. All output dimensions,
indices and finite values are checked. Probability semantics and raw logits remain
distinct. No user input or model weights are stored by this stateless route.

Verification begins with the exact frozen `google-bert/bert-base-uncased` revision
`86b5e0934494bd15c9632b12f734a8a67f723594`, preserving its original safetensors and
tokenizer hashes. Independent CPU references cover masked words, multiple masks,
Unicode, pair segment boundaries and the published next-sentence head. Numerical
tolerances are fixed before native execution. Source tests, exact helper execution,
GPU capture, offline/lifecycle and final actual-app acceptance remain separate gates.
The complete 2,000-entry target is unchanged; this task implementation does not qualify
every BERT checkpoint or any other architecture.

## Text analysis controls

Settings → Model library → Text analysis exposes word prediction and sentence
relationship as separate choices. The user chooses an existing checkpoint through
`IPlatformService.selectDirectory`; the existing settings service persists only
`orvletBertTaskModel`. The texts, task choice, word count and results remain transient.
Existing profiles and unrelated settings are preserved. Returning to another tab
or closing the page cancels this panel's owned request and discards transient state.

The provider-settings service exposes `predictOrvletEngineText` and
`cancelOrvletEngineTextPrediction` through runtime-validated shared contracts and
the existing Host RPC. Its existing encoder/relevance correlation owner maintains
one bounded active map for both tasks. Native IDs remain private per Host; task
kind prevents one task's cancellation method from addressing another kind. Every
send captures the current private owner-loopback endpoint and engine generation.
Stop aborts the response and addresses only that captured endpoint, including a
request waiting for admission. Endpoint resolution after Stop never sends inference;
late, cancelled or stale-generation responses never appear in the current panel.
Remote/web Hosts fail closed; no credential is returned to the UI.

The panel has labeled text fields, a word-prediction count, complete mask position
results and explicit sentence-relationship probabilities. The full model-vocabulary
softmax probabilities and raw logits are distinct. Multiple masks remain independent
predictions from the original text. Busy state locks inputs and checkpoint changes,
with an accessible Stop control. An empty, oversized or task-incompatible input is
refused before the engine starts, while token-window/head failures retain native
actionable messages. Choosing a task or opening the tab never submits inference.
The tab strip continues to wrap at narrow widths without overlapping hit areas.
