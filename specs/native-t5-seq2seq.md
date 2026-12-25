# Native original T5 and FLAN sequence-to-sequence generation

Status: original-graph, tokenizer and generation implementation with an owner-only native request route. The application service and interface remain separate integration gates. Passing internal comparisons does not establish working app support or lifecycle qualification.

The first bounded family consists of the original F32 google-t5/t5-small revision df1b051c49625cf57a3d0d8d3863ed4d13564fe4 and google/flan-t5-small revision 0fc9ddf78a1e988dac52e2dac162b0ede4fd74ab. Their complete original shared embeddings, encoder, causal decoder, cross-attention, feed-forward layers and output heads remain intact. T5 uses its tied output projection and model-width scaling; FLAN uses its separate trained output head and six-head inner width of 384. The original legacy T5 cross-relative tensor is retained inactive, matching the recorded original Transformers 4.53.3 forward graph.

Input is one nonempty, unpadded token sequence of at most 512 tokens. Tokenization interprets the checkpoint fast tokenizer JSON with a bounded native Unigram/Darts adapter, including its normalizer, Unigram vocabulary, sentinel markers, Metaspace and EOS postprocessor. No chat template or automatic prefix is inferred. An explicitly selected original task applies its recorded prefix and task generation settings; an instruction prompt uses the original default greedy policy. The complete request is refused when over budget; no truncation occurs.

Metadata admission requires the exact original numeric tokenizer limits without fractional truncation. Only a Sequence normalizer may contain nested normalizer stages. When present, the assistant-token schedule must be the string `constant`; malformed types and nonneutral schedules are refused before inference. These checks preserve the original checkpoint metadata and tokenization behavior.

### Original base and large checkpoint admission

The bounded adapter also admits the complete original F32 T5-base, T5-large,
FLAN-T5-base and FLAN-T5-large graphs for separate numerical and lifecycle
qualification. The inactive legacy cross-attention relative-bias tensor is allowed
only for the reviewed tied ReLU T5-small/base/large geometries: respectively
channels/heads/layers/feed-forward width `(512,8,6,2048)`, `(768,12,12,3072)` and
`(1024,16,24,4096)`, with key width 64, 32 buckets, relative distance 128, original
RMS epsilon and original vocabulary/special IDs. It remains validated, retained
and inactive; it is never added to the graph's cross-attention computation.

Core construction and checkpoint admission use the same
`NativeT5Checkpoint.expectedShapes` contract for the inactive legacy tensor.
There is no second small-only geometry rule in the core. Before constructing
any neural layers, the core still requires the exact complete tensor key set,
shapes and F32 types from that contract. Unsupported legacy geometries fail
through the same strict validator; this change adds no fallback, tensor repair,
new state owner or numerical tolerance. The frozen six-checkpoint component and
generation references remain the qualification gates for this shared admission.

The generation harness hashes runtime artifacts independently of model-file
admission. Empty regular build-signature artifacts have a valid SHA-256 and
remain in the before/after manifest. They must not pass through the checkpoint
validator, which continues to reject empty model files. Both paths reject
symbolic links; source, reference and complete runtime resource pins remain
mandatory. This harness distinction does not change any original model input,
expected output or comparison bound.

Original T5-base revision `a9723ea7f1b39c1eae772870f3b547bf6ef7e6c1` and
T5-large revision `150ebc2c4b72291e770f58e6057481c8d2ed331a` have no
`tokenizer_config.json`. For these two checkpoints only, `NativeT5Checkpoint`
derives an in-memory tokenizer admission configuration from the reviewed original
fast-tokenizer graph and model configuration. Its provenance binds the exact
SHA-256 of config, generation config, tokenizer and complete original weights to
the recorded repository/revision. The derived 512-token limit comes from the
original model's `n_positions`; it is Orvlet's explicit native admission bound,
not a fabricated upstream tokenizer field. Original fast-tokenizer defaults are
100 sentinels, IDs 0/1/2 for pad/EOS/unknown, and disabled cleanup. The ordinary
graph validator still checks every vocabulary entry, normalizer, postprocessor
and special-token mapping. No file is written, downloaded or silently repaired.

When tokenizer metadata exists, it must pass the existing strict validator;
malformed files, directories and symbolic links cannot select the fallback.
When it is absent, its absence is bound to admission and checked before and
after loading/execution alongside the existing file hashes. A new file or even
a dangling link invalidates the admitted checkpoint. Different weights or
metadata cannot inherit the two originals' fallback. Missing metadata for other
checkpoints remains an actionable refusal. No tokenizer or checkpoint cache is
introduced, and the existing owner retains cancellation and memory lifetime.

### Configured and effective generation lengths

The original configured generation JSON remains unchanged. The wrapper's
`resolve` path derives effective policy using pinned Transformers 4.53.3
`GenerationMixin._prepare_generated_length` (commit
`a5923d4de7df2fbd1f373dfcfe983216b79b6937`, `generation/utils.py`, SHA-256
`d81c40d6be84bfba3c3b242ca9dfe0c03c7380e544fcdf76bfb0259cfba7a0f6`).
This route supplies one decoder-start token and no generation keyword overrides.
An absent or configured default `max_length: 20` therefore becomes 21 total
decorated tokens, meaning at most 20 output tokens. Original nondefault task
maxima such as 200 and 300 stay total lengths. A present
`max_position_embeddings` further bounds that default length, as in upstream;
it must be a nonboolean integer from 2 through 65,536. Absent/null position
metadata does not add a limit. The original `n_positions: 512` is not substituted
for this distinct upstream field.

Raw policy validation runs before derivation, preserving fractional, boolean,
unsupported-field and special-token refusals. The resulting policy is validated
again, and the existing response/host correlation uses its effective total
length. Lower-level explicit-policy component tests retain their explicitly
configured total lengths; only the original wrapper resolves the default.
Cancellation and the maximum 512-token source/decoder bounds remain unchanged.

Focused validation must cover default and explicit-20 resolution, unchanged
200/300 policies, invalid length/position types, a non-EOS 21-token finish, and
host rejection of a mismatched 20-token policy. The frozen original wave321
T5-base/large span outputs reach 21 tokens without EOS and must remain exact;
neither those outputs nor the original 0.001 component bound may be truncated or
relaxed. Earlier rank9/824 short-output comparisons do not qualify this boundary.

Generation implements deterministic greedy and four-beam search with original max/min lengths, EOS, no-repeat n-grams, early stopping and length penalty. Unsupported nondefault policies are refused before model execution. All transformer arithmetic and log-softmax run with public MLX on the owner's admitted GPU execution lane; CPU code only ranks the model's scores and maintains bounded token sequences. The initial implementation recomputes the decoder prefix and shares one encoder result. It claims no cache or speed parity. Stop is checked before and after each evaluated encoder/decoder layer and every token step; cancellation never returns a successful partial response. Beam streaming must publish only the final winning text until a reviewed stable-prefix streaming contract exists.

The existing engine owner admits the task, reserves memory for original weights plus bounded workspace before creating MLX arrays, and invokes the adapter inside its existing exclusive model turn. The adapter introduces no actor, endpoint, queue, persistent cache, download or hidden retry. The same owner clears the adapter and releases its lease on unload/cancel/failure. File identity and metadata are checked before and after loading. Any runtime route and UI must use existing validated service protocols; this component implementation does not claim those gates.

Validation remains the frozen wave317 original references: 24 encoder/decoder/logit cases at absolute 0.001 F32, 20 exact generated token sequences and decoded outputs, tokenizer sentinel/Unicode behavior, input refusals, admission cancellation, actual Stop, unload/zero-memory/repeat, source/helper/model/input hashes and normal app persistence. References and tolerances are unchanged. Static typechecking is separate from original-model numerical acceptance and installed-app acceptance.


## Bounded implementation stage

The integrated `HF2000T5Geometry` and `HF2000T5Core` expose original encoder,
decoder and output-head computations to the internal native target. They do not
register a chat architecture or advertise a selectable runtime. The checkpoint/tokenizer/generation adapter is integrated internally. The owner route below invokes its public generation wrapper; that route has separate runtime and lifecycle qualification gates.

On 2026-10-08 the exact original T5-small and FLAN-T5-small checkpoints passed all
24 component cases (72 full output arrays, 47,578,624 F32 values), including
source and decoder lengths 129 and 512, on the recorded Apple M5 Max. Maximum
logit differences were 0.000080109 and 0.000091553 at the fixed 0.001 bound.
An independent replay compared every retained value. This run requested the GPU;
it does not itself establish independently attributed Metal execution, whole
model generation, governor/lifecycle behavior or installed-app acceptance.

A separate original-model generation run passed all 20 frozen token-sequence
and decoded-output comparisons, including the original greedy and four-beam
policies. Six pure generation-policy cases also passed. This test admitted the
checkpoint through `NativeT5Model`, then invoked the core and generation policy
directly. It did not exercise the `generate(text:originalTask:)` entry point,
task-prefix/default-policy selection through that wrapper, request ownership,
installed-app behavior or independent hardware attribution. The original
component and generation execution source hashes remain attached to their own
receipts; later metadata-admission repairs require their affected checks.

The reviewed metadata-admission repairs passed 104 Foundation-only tokenizer,
policy, malformed-input and cancellation checks against unchanged original
data, followed by a complete native test build and seven generation-policy
tests. The neural graph and original generation fixtures were unchanged; these
repairs were not counted as another model-generation or hardware-attribution run.

The remaining complete adapter uses the existing native utility owner and its
exclusive engine turn. A future task-specific route must retain owner-loopback
scope, runtime validation, cancellation before admission and after every layer,
and existing memory reservations. It must not send translation models through
an invented chat template. The original internal stage introduced no route or automatic download. The following
owner-only route extends it without adding downloads.

## Owner-only native generation route

Checkpoint construction scopes MLXNN placeholder initialization to a temporary
random state. Every placeholder is replaced by the admitted trained tensor before
evaluation. Loading a deterministic T5 checkpoint must neither advance nor retain
the process-global random state. After completion, cancellation or failure, the
existing pool synchronizes and releases tensors; explicit unload must return
reserved, active and cached MLX bytes to the pre-request idle baseline.
The T5 feed-forward module also owns its compiled activation program. ReLU and
the small-input gated-GELU fallback keep the upstream arithmetic and compilation,
but their captured scalar tensors expire with the model rather than living in
MLXNN's process-static activation cache. Unrelated models' caches are not reset.

The integrated route still requires checkpoint-specific runtime qualification. `POST /v1/seq2seq/generate` accepts exactly `model`, `text`, and optional `task`. The model selector is `t5-task:` followed by an absolute local checkpoint folder. Named/agent key callers and LAN-forwarded callers remain excluded by the current owner scope; no new key route entitlement is introduced. The request contains one nonempty UTF-8 text of at most 32 KiB and an optional nonempty original task name of at most 128 bytes. Source plus original prefix must fit the original 512-token tokenizer window. No chat template, fallback provider, generation override, remote fetch, new queue, cache or actor is added.

`NativeQwenReranker` retains the single admission gate and exclusive model turn, request metering, and cancellation lifetime. The new stateless `NativeT5Tasks` request adapter inspects files off the actor, checks the selected original prefix/policy and input token count before MLX allocation, reserves resident F32 weights plus bounded workspace and temporary loading space through the existing EngineGovernor, and uses the existing process MLX pool lease. It invokes the actual `NativeT5Model.generate(text:originalTask:)` wrapper inside the GPU device scope. Tensors remain inside one execution and are released before the pool and memory leases. No request/model objects persist between calls.

A successful nonstreaming response contains `object: seq2seq.generation`, the exact request model/task, final text, decorated original token IDs, original effective generation policy, input/output token counts (output excludes the decoder start and includes EOS when present), and `finish_reason: eos|length`. Empty decoded text is permitted when the original output is special tokens. The host validates correlation, all token/count bounds, declared policy ranges, decoder start/EOS semantics and finite policy values. A length finish must reach the exact original maximum; an EOS finish cannot contain earlier EOS. There is no partial beam stream.

Every request uses the existing cancellation registry and completion arbitration. Cancellation before queue admission, inside checkpoint hashing or after any layer/token prevents success; canceled work returns 499. The final result is validated and cancellation completion is claimed before writing 200. Existing duplicate request ID 409, per-request Stop identity and late Stop semantics remain unchanged. Known original graph/admission errors become actionable invalid-input failures; cancellation remains cancellation; unexpected implementation failures are not disguised as successful empty output.

Qualification is separate from the internal 20-case generation comparison. Add pure request/result/route fake tests, original wrapper task-prefix/default-policy tests against unchanged fixtures, owner gate/cancel cleanup tests, actual API original checkpoints and memory/refusal/offline/repeat tests, and later service/installed-app acceptance. This source route alone adds no accepted model or ledger promotion.
