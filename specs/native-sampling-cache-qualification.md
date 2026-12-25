# Native sampling cache qualification

## Production boundary design

The MLX Engine remains the single generation owner. `NativePromptReuse` owns each
partition's retained KV arrays and an optional independently copied final prompt
logit row. The row is raw, before penalties, constraints, reasoning processors or
sampling; every request applies its own full prompt history and sampler anew.
Never retain an iterator, processor, sampled token or RNG state across requests.

The automatic-cache context is a Sendable value captured immutably when entering
the model container's concurrent generation closure. The outer request retains
the same context for post-generation persistence; the closure cannot observe a
mutable local binding. Admission reads the governor's public wired budget and
retains the request's parallel-candidate admission result through cleanup.

Cold prefill delegates the model's default preparation with fixed-position
chunking (MLX Swift LM `PrefillParameters.Chunking.remainder`): forwards of exactly
the request's step size from position 0 while more than one step remains, then
the reserved final forward. For generic text models the boundary forwards the cold prompt itself
along that schedule: complete step-size chunks from position 0, then, for a prompt longer than one
step, the remainder less one token and a separate 1-token final forward that yields the raw row (a
prompt within one step is a single forward, as before). Wrappers that keep their own preparation
(the decode-batch model and the quantized-cache adapter) use the runtime's native remainder shape.
The identity is `fixed-boundary-v4`.
Chunk boundaries therefore depend only on absolute token position and the step
size, never on the total prompt length, so a cold run and a warm run of the same
prompt chunk identically and a growing prompt (a later chat turn, a forked
subagent, a sibling with the same prefix) shares every complete chunk of its
common prefix. An identical prompt with complete KV and a raw row reuses every
prompt token, including short prompts. A changed prompt reuses the complete
step-size chunks that match from the beginning of both prompts and executes only
the remaining chunks of its own cold schedule, so its output is identical to a
cold run. A mismatched schedule is an honest cache miss. The previous
`balanced-boundary-v3` policy sized chunks from the total prompt length, which
made prompts of different lengths share no chunk boundary; its retained entries,
automatic snapshots and saved slots are never restored under v4 (a v3 slot is a
409 asking for a fresh save).
The supported generic `LLMModel` preparation contract supplies a predicted plan;
retain it only after its actual progress and final-forward boundary match. Custom
Gemma3/Gemma3n preparation and unknown wrappers have no generic partial plan.
They retain their original preparation and may use exact raw replay only under
the existing state-free/trimmable gates. Owned cache wrappers explicitly delegate
plan support. Partial resume executes only the proved remaining full-prompt
sequence through public cache preparation and model-forward APIs; it never
rebalances the suffix as if it were a complete new prompt. Main/draft plans are
checked separately. Plan observation preserves progress callbacks and cancellation.
Slots persist and validate bounded schedule provenance; previous policies remain
on disk and are refused explicitly. Media, masks, carried
opaque model state and caches that cannot safely trim have no retained boundary.
Stateful/hybrid architectures are not qualified by the stateless Qwen probes.
Focused iterator gates separately exercise opaque carried state and delegated
image/video/audio/mask inputs with full-prompt penalties still enabled. They must
preserve the base model's preparation and decode state, report no retained raw
boundary for these inputs, and demonstrate the processor changes token choice.
These controlled probes establish adapter behavior, not real vision or hybrid
checkpoint quality. A real supported checkpoint remains a separate gate.

`NativePromptBoundary` adapts the public `LanguageModel` interface, completes the
final prompt chunk before sampling, and copies one raw row. On exact reuse its
prepare result is the stored row and no prompt forward call runs. Main and draft
stores admit the same prefix and replay mode together or both miss. Draft weights,
KV ownership, rejection/correction and the existing full-history penalty pipeline
remain active.

The pinned MLX Swift LM prepared-logits iterator needs a narrow local patch.
Revision 2 retains prepared main/draft rows until the first speculation round,
without sampling in preparation. The first draft proposal consumes its retained
row; verification concatenates the main retained row with the fresh proposal
forward rows. This preserves the original draft-first sampler call sequence and
shapes, processor histories, first-token emission and pending-token accounting.
Mixed tokens/logits preparation completes both prompt caches before that round;
the tokens/tokens path remains unchanged. A full prompt is already committed, so
the first round commits only newly forwarded proposals. Rejection, cancellation
and finalization retain the upstream rewind rules. The version 1 local patch can
be upgraded only from its exact recorded hash through a committed exact delta.
Keep upstream cache-plan application and finalization inside its package. The
committed patch verifies revision and both before/after SHA-256 hashes, changes
only the repository-local checkout, retains upstream licenses, and is idempotent.
Supported native build entrypoints prepare it before compilation; a referenced
public patch-version marker makes an unprepared direct Swift build fail with an
actionable preparation instruction. No global cache or user-installed MLX changes.

Admission precedes prefill. Successful generation stages KV trimmed to the full
prompt and its matching raw row; the existing clear epoch is rechecked on commit.
Failure, cancellation, eviction, partition clear, global clear, unload and model
replacement release both. Main and draft clears share the same control action.
Reservations, cache statistics and slot estimates include the actual copied row
bytes, including each retained draft KV allocation and row. The resident draft reservation
covers active generation; it cannot also cover up to eight idle partitions. A row never keeps
a larger lazy prompt-logit tensor alive.

Saved slots use version 3 with explicit boundary-policy/schedule metadata and the public
prompt-cache snapshot array-state envelope. Validate the finite row shape/dtype,
vocabulary size, all KV offsets, loaded model/cache identity and partition before
installation. Version 1 and 2 slots remain on disk and listed; restore explains they
use an incompatible prefill policy and asks the user to save a fresh slot. No
silent migration, deletion or recomputation is claimed as reuse.

Before restore allocates tensors, inspect the bounded safetensors header and
validate tensor count, integer dimensions, supported dtypes, checked byte counts,
contiguous nonoverlapping offsets, the complete file cap and the single expected
raw-row envelope. Flattened cache metadata must use canonical contiguous layer and
field indices; the loader must not expand sparse attacker-controlled indices.
Full-precision cache classes are validated, including bounded nested `CacheList`
counts/slices (at most 32 levels); quantized/recurrent metadata is not a valid slot
for this full-precision trimmable-cache contract. Metadata reads use nonblocking,
no-follow regular-file descriptors. Attention arrays must have consistent four-axis
key/value shapes and the saved prompt length. Rotation metadata must describe an
unwrapped full prefix, with keep/index/offset inside the actual arrays, positive
capacity within signed 32-bit positions, and a growth step no larger than the
pinned factory's 256-row allocation block. Chunk offsets and sizes are checked
against their arrays and the same position bound. Reject malformed values before
the loader installs metadata that could allocate or slice on a later decode.
Admit a retained lease covering the greater of model KV estimate
and serialized KV bytes plus the row, and a transient lease covering the payload
and row-copy peak. Transfer the retained lease into the cache entry without a
second reservation. Release transient memory after validation. Failed admission,
load or validation preserves the previous entry and source file. Validate loaded
tensor shapes/dtypes against the inspected header and recheck source identity
before installation. Header parsing itself remains bounded to 16 MiB; the public
MLX loader takes a filesystem path, so this does not claim an immutable snapshot
against another process of the same user concurrently rewriting that file.

Qualification requires the original strong-frequency adverse prompts through
production ordinary and distinct-model speculative paths, real reused-token and
forward-call evidence, short/exact/partial boundary coverage, raw/post-penalty
logit equality where exposed, seeded sampling, tools/grammar, first-token and
max-token semantics, cancellation/clear races, partition isolation, memory refusal
and slot round trips. Prior diagnostics remain historical evidence. Row 687 stays
Partial until the production gates pass; source tests alone do not qualify it.

The cache/reasoning integration gate retains its original 600-token arithmetic
request and requires normal completion, separated reasoning and answer `19`.
The same prompt at 1500 tokens must preserve that answer and reasoning. The
rejected remainder policy exhausted both budgets with empty answers; those
receipts remain adverse evidence, not an accepted alternative behavior.

Row 687 remains Partial until evidence supports the full contract. Historical
diagnostics showed that numerical changes in prefill shape alter greedy output
under frequency penalties and that the unpatched pinned speculative iterator skips
a token when its prepare path returns logits. Preserve those adverse receipts;
the production results below supersede only the boundaries they exercise.

## Remainder-policy qualification checkpoint (superseded, 27 September 2026)

The following evidence established same-policy reuse but did not preserve the
shipped cold computation. Root's later HTTP comparison found a concrete regression:
the shipped balanced binary answered the same arithmetic reasoning request with
`19`/`stop` in 103 tokens, while remainder prefill looped for 1500 tokens even with
reuse disabled. Therefore the remainder policy is not accepted. Preserve its
receipts; the balanced schedule implementation must rerun these gates and compare
every cold case with the unwrapped original default iterator.

The root A/B used the same model, system prompt, user prompt, temperature 0 and
1500-token bound for reuse disabled, enabled-cold and enabled-warm cases. All three
shipped-binary cases completed in 103 tokens; all three remainder cases reached
1500 tokens with empty answer content. Receipts: `VD3PKu/reasoning-comparison.json`
and `XCsi8z/reasoning-comparison.json`, under their task-owned temporary fixture
directories. Logs: `/private/tmp/orvlet-reasoning-packaged-comparison.log` and
`/private/tmp/orvlet-reasoning-new-comparison.log`. The original 600-token reasoning
completion assertion is restored and must pass; increasing the budget is not a fix.

- Root's release focused gate passed 29 tests, including bounded slot-header
  inspection, transfer of one admitted lease, preservation of an earlier retained
  entry on failed installation, cache clear epochs and exact/mixed prepared-logit
  first-token accounting. Log: `/private/tmp/orvlet-sampling-boundary-root-final-focused.log`.
- The production ordinary/paired matrix passed all 36 cases at 33, 511, 512,
  513, 1024 and 1025 prompt tokens, with greedy and seeded sampling and multiple
  penalty combinations. Exact and partial paths matched emitted tokens and raw
  boundary-row hashes. All exact hits reused the whole prompt with zero forwarded
  prompt tokens. Only complete shared blocks were reported as partial reuse.
  Receipt: `/private/tmp/orvlet-production-boundary-receipt.json`;
  log: `/private/tmp/orvlet-production-boundary-root.log`.
- Distinct main/draft model ownership separately passed real tool turns, a tool
  follow-up and nonzero accepted draft proposals. The exact-hit matrix itself had
  zero accepted proposals; do not attribute the separate acceptance result to
  every matrix case. Receipt: `/private/tmp/orvlet-production-draft-runtime-receipt.json`.
- The strict HTTP sampling runner passed MLX and GGUF controls, penalties, seeds,
  filters, invalid-input refusal/recovery, grammar and tool gates. The original
  strong-frequency MLX cold/warm case matched with complete prompt reuse and zero
  first-token log-probability difference. Log:
  `/private/tmp/orvlet-production-logit-root.log` (receipt `orvlet-logit-processors-zM64tU`).
- The final preallocation slot snapshot passed real salt/key isolation, exact
  in-memory/disk/fresh continuation equality, version 1 refusal with unchanged
  bytes and listing, and GGUF capability refusal. Its reasoning subtest exhausted
  the original 600-token budget with blank answer content; that assertion failed
  and requires the explicit finish-reason/completion gate above. Log:
  `/private/tmp/orvlet-production-slots-root-final.log`.

These are source-built release-native results. A rebuilt bundled resource and its
final HTTP receipt remain separate. Initial infrastructure failures (worker
`dsymutil` restrictions, a build/test flag mismatch, and a model-home symlink the
loader refused) are not passing runtime evidence. The final slot fixtures use
explicit read-only library folders and do not silently skip missing fixtures.

### Remaining media and hybrid scope

Image-bearing MLX requests delegate the base model's preparation and use the same
full-prompt penalty pipeline. They retain no prefix boundary. The native chat API
currently accepts images; controlled audio/video adapter tests do not claim new
public input modalities. Vision-loader models cannot be draft models.

Supported text hybrid families such as LFM2, Qwen3Next, Jamba, GraniteMoEHybrid and
Mamba2 create recurrent `MambaCache`/`ArraysCache` entries. The public trim contract
does not permit those entries to rewind like ordinary attention KV. They continue
normal generation with processors, but no generic prefix-reuse or saved-slot
parity is claimed. Opaque `LMOutput.State` also cannot be independently enumerated
and memory-accounted through the public interface used by this adapter. The one
exception is the qualified hybrid reuse below.

### Qualified hybrid prompt reuse

A qualified hybrid family keeps its prompt between serial turns through recurrent
checkpoints instead of trimming. Qualified: `prism_hadamard_qwen35` loaded with the
language loader (Ternary Bonsai 2 27B; `orvlet-engine-prism-hadamard-qwen35.md`), and
`lfm2`/`lfm2_moe` loaded with the language loader (LFM2.5-24B-A2B, row 2015), and
`qwen3_5`/`qwen3_5_text`/`qwen3_5_moe`/`qwen3_5_moe_text` (Gated DeltaNet plus full attention, `layer_types` names both) loaded with the language
loader (row 2978; the same two-array `MambaCache` layout as the Prism Qwen3.5 contract). The ordinary generation
path keeps the prompt for these, and so does the DFlash 2 route with a sliding-window draft
(`specs/dflash2-speculation.md`, "Prompt reuse on hybrid targets") and the MTP chain route
(`specs/orvlet-engine-mtp-speculation.md`, "Prompt reuse for speculative turns"); the draft route
still does not until it is qualified. LFM2's
short-convolution layers keep one convolution state array per `MambaCache` rather than
Gated DeltaNet's convolution plus recurrent pair; the recorder accepts one or two
non-empty arrays and restores exactly what it captured. Every other hybrid family, the
draft/DFlash/MTP paths, decode batching, quantized or paged caches and vision loaders
keep the behavior above (no reuse), with three exceptions: a vision load of a qualified
family may serve its media-free text turns from a paired text container (below), which
is the language loader under another name, not reuse inside the vision container; the
DFlash 2 route keeps its prompt on hybrid targets with a sliding-window draft
(`specs/dflash2-speculation.md`, "Prompt reuse on hybrid targets"); and the MTP chain
route keeps its prompt through the same boundary and checkpoints, with the prompt's
hidden rows retained for the head's prime (`specs/orvlet-engine-mtp-speculation.md`,
"Prompt reuse for speculative turns").

- Layout: every cache layer is an exact `KVCacheSimple` (attention) or an exact
  `MambaCache` (Gated DeltaNet), with at least one of each; anything else records nothing.
  Only prompts the boundary forwards itself on the fixed-boundary-v4 schedule are recorded.
- Recording (`NativeRecurrentCheckpointRecorder`): after the forward that ends each of the
  last two complete step-size chunks before the prompt's end, and after the prompt's final
  forward, the boundary keeps references to the recurrent layers' convolution and recurrent
  state arrays. MLX arrays are immutable values and a held array is never donated to a later
  update, so a reference is an exact copy of the state at that position.
- Keeping: after generation the recurrent layers are set back to the prompt-end state and
  the attention layers are trimmed to the prompt, so the kept cache holds exactly the prompt
  (every layer reports the prompt length as its offset). The entry keeps the prompt-end
  state (the cache's own) and the complete-chunk checkpoints the Phase 1 ladder selects
  (Tail-1, Tail-2, an optional `sys+tools` pin and geometric anchors, plus the checkpoints a
  resumed request inherited; "Universal Bit-Exact Prefix Checkpointing" below); the checkpoints are
  reserved with the raw row (`rowBytes`), and a refused reservation drops the entry as for
  any cache.
- Reuse: an identical prompt replays the raw row with the prompt-end state. A changed prompt
  resumes at the latest checkpoint at or before the shared fixed-schedule prefix; every
  checkpoint is a complete chunk end of the previous schedule, so it is also a chunk end of
  the new one and the resumed request forwards exactly the cold schedule's remaining chunks
  (its raw row and tokens equal a cold run bit for bit). No checkpoint at or before the
  shared prefix is a miss. The resumed request inherits the checkpoints it resumed through
  and records its own.
- Scope: hot entries keep complete-chunk checkpoints plus the prompt-end state; the automatic
  cold tier persists qualified hybrid entries (`KVCacheSimple` + `MambaCache` on a direct
  language load or a paired text container, row 2237) as content-keyed 512-token KV blocks plus
  a prompt-end recurrent carrier (`specs/orvlet-engine-cache-and-reasoning.md`, "Shared cold KV
  blocks"), restoring at the saved prompt end. User-named saved slots stay ordinary trimmable
  caches (a slot save of a hybrid entry is refused with a message). Session wipes zero the
  checkpoint buffers with the cache's own.
- Paired text container (row 2978): a qualified checkpoint that carries a vision tower
  loads through the vision loader by default, whose model has no prompt schedule, so the
  qualification above changed nothing for the default load (receipt
  `q4-engine-2978`). Such a load therefore also loads the same checkpoint through the
  language loader as a paired text container, under its own memory lease and wiring
  ticket, when the load is a single-slot plain load: no adapter, draft, paging,
  compiled graphs, GPU-layer split, steering file or expert streaming, and prompt reuse is
  on. An MTP depth is allowed: the head is a separate container, and media-free MTP turns
  are served by the text container under the same paired key. Pairing is best-effort: a refused lease or a failed text load logs one line and the
  vision load continues exactly as before. Ordinary chat turns with no image, video or
  audio part (never raw or qualification prompts) are served by the text container with
  recurrent reuse under the ordinary reuse key plus `/paired-text`; every other request
  is served by the vision container. Kept entries never cross containers: `take` matches
  the full key, the vision route stages nothing for a hybrid cache, and a media turn
  clears the partition's entry as today, so a media turn breaks the reuse chain. The
  scope rules above apply unchanged to paired entries (hot only; the cold tier still
  requires a language-loader model identity, a slot save of a recurrent entry is refused,
  imprint and idle warming are refused for a paired load, and an explicit warm targets
  the paired container). A same-model load that reuses the resident weights never adds
  pairing; if it installs an adapter, draft or MTP head in place, the paired container
  is dropped first. Identity gate: at temperature 0 a reused reply is byte-identical to
  a no-reuse reply on the same serving route (the text container), measured on a long
  reply; a text-container cold reply and a vision-container cold reply are reported
  side by side, because the two loaders forward different prefill shapes (row 2225's
  chunking rule) and are not claimed identical.

Before full row 687 qualification, run a trained supported vision checkpoint with
image input and penalties, demonstrating processor effects and repeated-generation
behavior without claimed reuse; run a trained hybrid checkpoint with full-history
penalties and verify no unsafe recurrent reuse; then repeat the strict sampling
gate against the final bundled binary. A read-only inventory of the default HF,
LM Studio and Orvlet model locations plus the owned parity fixtures found dense
Qwen text/draft and GGUF fixtures. A corrected HF snapshot inspection that follows
regular-file symlinks found the trained SmolVLM2-500M vision checkpoint at revision
`fa57db46815177fbdfd65cc85a2b3416a8332268`. An owned read-only copy contains 14 files
and 1,019,926,804 bytes; per-file source-before/copy/source-after hashes match in
`/private/tmp/orvlet-parity-fixtures/vision-fixture-receipt.json`. No complete trained
hybrid weights were found; existing Qwen3.5-family entries contain metadata only.
The controlled state/media tests cover adapter semantics only. No model was
downloaded or existing model cache modified for this checkpoint.

## Paired bulk-boundary diagnostic

A test-only probe compares real, distinct cached MLX main and draft models at
33, 511, 512, 513, 1024 and 1025 prompt tokens, with frequency penalties 0 and 2.
Both cold and warm runs use the public remainder-chunking prefill mode with
512-token blocks. Warm caches come from a different preceding prompt that shares
complete blocks; retain only a complete block boundary strictly before the end
of the new prompt. Supply the full new prompt to the existing sampling pipeline
so penalties do not lose reused history. The remaining suffix goes through the
normal speculative tokens path, without copied logits or fabricated emissions.

Record emitted tokens, initial cache offsets, actual accepted/proposed drafts and
elapsed time. Record comparisons as evidence even if equality fails; never call
a mismatch a successful parity result. This diagnostic changes no production
cache policy, pinned dependency, native shipped binary or ledger status. It does
not qualify stochastic distribution equality, hybrid/stateful architectures,
exact-hit raw-logit replay or performance gains.

## Recorded result (27 September 2026)

The real main 4-bit/draft 2-bit Qwen3 0.6B probe passed its repeatability gate.
All 12 cold/warm comparisons had identical emitted tokens. Six comparisons
actually reused 512 or 1024 tokens; the six prompts of at most 512 tokens had no
complete reusable block and recomputed the prompt. One reused-prefix case accepted
two draft proposals; the other reused cases exercised rejection/correction.

Receipt: `/private/tmp/orvlet-paired-boundary-receipt.json`.
Build/test log: `/private/tmp/orvlet-paired-boundary-test.log` (Swift release,
`SamplingPairedBoundaryTests`, one diagnostic test; 7.08 seconds test execution).
The pinned llama.cpp source directory must be passed explicitly using
ORVLET_ENGINE_LLAMA_SOURCE, along with ORVLET_ENGINE_LLAMA_PREFIX. An initial
invocation pointing at an absent generic source directory failed before tests;
using the pinned checkout fixed it. The diagnostic's initial Swift Testing macro
on a key-path closure was also repaired before the successful run.

This establishes a candidate complete-block strategy for deterministic paired
reuse. It does not solve short-prompt exact reuse or the prepared-logits emission
bug, does not compare raw speculative logits, and does not alter the production
policy. The earlier ordinary-iterator raw-logit replay evidence and this paired
probe qualify different boundaries. Row 687 therefore remains Partial.

## Balanced-policy checkpoint before sampler-order repair

The 34 focused tests passed (`/private/tmp/orvlet-balanced-root-focused.log`).
The exact original HTTP A/B script passed all three cases (reuse disabled, cold
enabled and warm enabled): stop after 103 tokens with answer `19`. Full choices
objects match the original packaged VD3PKu receipt exactly. The fixed receipt is
5smFJy; warm reuse reports all 562 prompt tokens. Actual saved-slot/reasoning tests
passed 4/4, including the original 600-token completion gate, and strict MLX/GGUF
HTTP sampling passed (xnO8F1). Logs are `/private/tmp/orvlet-balanced-slots-root.log`
and `/private/tmp/orvlet-balanced-logit-root.log`.

The 42-case production matrix preserved cold/exact/partial token and raw-row
equality in every case, with 24 actual partial hits and zero exact-hit prompt
forwards. It matched the unwrapped default baseline in 35/42 cases. All seven
stochastic paired cases failed that baseline: the revision 1 prepared-logits
patch sampled a main token before draft proposals, changing seeded random-draw
ordering. These are failing acceptance cases; keep the baseline assertion and
repair the first-round ordering. Receipts are
`/private/tmp/orvlet-balanced-boundary-receipt.json` and
`/private/tmp/orvlet-balanced-draft-receipt.json`; log
`/private/tmp/orvlet-balanced-matrix-root.log`. The distinct-draft owner gate passed
separately. No native resource was replaced for these source-built checks.

### Trained vision acceptance fixture

Use the owned read-only SmolVLM2 fixture for real image requests through the
authenticated local API. A generated red image must produce a color answer;
repetition, presence and frequency penalties must each change actual first-token
scores and repeat deterministically under greedy sampling. Every request reports
zero reused tokens and leaves no text prefix entry. Record usage and finish
reason rather than claiming all penalized answers preserve quality. Source/copy
hashes before and after the run must match the retained receipt. This qualifies
the currently supported image API only, not audio/video or trained hybrid models.

## Revision 2 seeded production checkpoint (27 September 2026)

The raw-row first-round patch passed all 36 focused tests, including controlled
stochastic modes with and without processors, mixed tokens/logits preparation,
one-token limits, first-round EOS and cancellation, and removal of unreturned
lookahead by the upstream finalizer. The exact-hash dependency preparation tests
passed 3/3. Log: `/private/tmp/orvlet-rev2-root-focused.log`.

The unchanged 42-case real Qwen main/draft matrix now matches the unwrapped
original default baseline in all 42 cases, including all seven stochastic paired
cases that failed revision 1. Cold/exact/partial token sequences and raw-boundary
SHA-256 values match in all cases. There are 24 actual partial hits; all exact hits
forward zero prompt tokens. The distinct-draft owner tool/follow-up and accepted
proposal gate also passed. Receipts:
`/private/tmp/orvlet-rev2-boundary-receipt.json` and
`/private/tmp/orvlet-rev2-draft-receipt.json`; log:
`/private/tmp/orvlet-rev2-matrix-root.log`. These measurements establish the tested
models, prompts and sampler settings, not universal floating-point identity or a
speed claim. Prior failed receipts remain above. Saved-slot/reasoning, strict
HTTP, trained vision/hybrid and final bundled-resource gates are tracked
separately; this checkpoint alone does not promote row 687.

The first trained-image fixture failed the three score-effect assertions while
its color answer, repeats and zero-reuse checks passed. Receipt
`/private/tmp/orvlet-rev2-vision-receipt.json` records only 0.0002–0.0003 shared
normalization shifts; log `/private/tmp/orvlet-rev2-vision-root.log`. The pinned
processors retain a default 20-token context window. The repeated colors appeared
before a longer question/template suffix, outside that window. The revised
fixture uses the real loaded tokenizer and rendered image prompt to assert this
old-window absence, then requires the emitted space-prefixed red token to appear
repeatedly inside the new prompt's final 20 tokens. It retains the >0.01 effect
gate for all three penalties; no product context window or assertion threshold
changes. Full prompt history is supplied before the processor applies its
configured window, independently of any prefix reused by the iterator.

### Final source-built revision 2 gates

The real cache/reasoning suite passed 4/4, including the original 600-token
completion, salt/key isolation, saved/fresh/exact continuation, version 1 refusal
with unchanged bytes, and GGUF capability refusal. Log:
`/private/tmp/orvlet-rev2-slots-root.log`. The strict HTTP MLX/GGUF sampling runner
also passed (receipt yupxmY; `/private/tmp/orvlet-rev2-logit-root.log`). The exact
original HTTP reasoning comparison again completed all three cases after 103
tokens with answer `19`; warm reuse was 562 tokens (receipt G7weCK;
`/private/tmp/orvlet-rev2-reasoning-root.log`).

The corrected real SmolVLM2 image fixture passed one test with eight authenticated
requests. Actual token 2382 (` red`) occurs zero times in the original final
20-token window and 12 times in the corrected window. Maximum first-score shifts
were 3.5823477 for repetition, 0.9432810 for presence, and 3.3814821 for frequency.
All repeated requests matched their same-policy outputs/scores, all requests
reported zero cached tokens, and the text prefix store remained empty. The
baseline answer was ` red`; repetition/frequency chose ` Red`, all ending normally.
Receipt: `/private/tmp/orvlet-rev2-vision-qualified-receipt.json`; log:
`/private/tmp/orvlet-rev2-vision-qualified-root.log`. Post-run verification matched
all 28 hashes for 14 original/copy files against the pre-run receipt:
`/private/tmp/orvlet-parity-fixtures/vision-post-run-hashes.json`.

The native product and tests are frozen for integration. The final local patch
SHA-256 is `3a9398b610ed7038c00782061db32d59ce24628590e9405856f881af97fe1f43`.
Supported build entrypoints validate and apply this exact patch before compiling;
an unpatched direct checkout fails the missing-marker compile check and an old
patched direct checkout fails the revision guard. No global dependency cache or
user-installed MLX was changed. Source-built gates do not qualify the unchanged
bundled resource. Row 687 remains Partial for a real trained hybrid checkpoint
and final bundled-binary qualification. No model download occurred in this batch.

## Trained hybrid qualification gate

The next fixture is the public Apache-2.0
`mlx-community/Qwen3.5-0.8B-4bit` checkpoint pinned to
`da28692b5f139cb0ec58a356b437486b7dac7462`. Before downloading, verify the exact
revision, complete artifact sizes below 1,000,000,000 bytes, `qwen3_5` /
`qwen3_5_text` architecture and four-bit quantization. The approved weights
SHA-256 is `f5a0d9dd3efa73510542a8023d610ff26be2b4b020d181cfc4bedaa1fcc5dd9e`.
Use an isolated public Hub cache and an owned read-only fixture; retain the
official base model's Apache-2.0 license at a resolved immutable revision and
verify every file against Hub LFS or Git-blob metadata. The prepared fixture has
13 files totaling 652,040,935 bytes, including the retained license. Its receipt
is `/private/tmp/orvlet-parity-fixtures/hybrid/fixture-receipt.json`. Existing user
model stores are neither modified nor used as a download destination.

The actual loaded Engine model remains the single resident owner. Before serving
the test requests, an idle, serialized inspection of that container must identify
both recurrent and attention caches and prove that the complete cache cannot be
trimmed. Compare the production boundary adapter against the model's unwrapped
default preparation with independently fresh caches and identical prompt,
processors, seed and token limit. Baseline, repetition, presence and frequency
settings must each preserve the unwrapped token sequence and retain no raw
boundary. This inspection returns value receipts, never another resident model.

Then use authenticated normal chat requests with thinking explicitly off. Confirm
through the loaded tokenizer and rendered template that the repeated test token
occurs inside the configured 20-token penalty window. Require real first-token
score changes greater than 0.01 for all three processors, exact same-policy
greedy repeats, nonempty baseline output and honest stop/length plus token usage.
Record the observed answers; no particular factual or stylistic answer is assumed.
Interleave a different prompt and repeat the original to check that recurrent
state does not survive a completed request. Every request must report zero reused
tokens; the generic prefix store must remain empty. Verify source/copy hashes
after the run. This gate qualifies this trained hybrid and the current ordinary
generation path, not recurrent prefix persistence or every hybrid architecture.
It does not replace the separate final bundled-resource binary gate.

The first hybrid run reached all four unwrapped comparisons and ten API requests.
The model has 18 `MambaCache` layers and six `KVCacheSimple` layers; complete-cache
trimming, retained entries and reused tokens were all false/zero. Repeats and
interleaved-request isolation passed. Three score-effect gates failed: the actual
first token was unprefixed `red` (1114), but the repeated token in the active
history was space-prefixed ` red` (2438), outside the first top-20 scores. The
0.0013–0.0021 shared shifts reflect normalization and do not qualify those gates.
Preserve `/private/tmp/orvlet-hybrid-sampling-receipt.json` and
`/private/tmp/orvlet-hybrid-sampling-root.log`. A test-only correction uses
newline-separated repetitions and verifies that the actual first emitted token
is the repeated token inside the final 20 positions; the >0.01 effect threshold
and all product code remain unchanged.

The final generated-resource gate runs `verify-engine-stateful-sampling.mjs`
against the exact copied executable, alongside the existing strict MLX/GGUF
processor and original reasoning-completion runners. It serves the same read-only
vision and hybrid fixtures through stdio startup plus authenticated HTTP, verifies
the rendered active token window, all three score effects, repeated outputs,
interleaved hybrid state isolation, and empty generic prefix storage. The receipt
pins the executable SHA-256 before and after. The runner owns only its temporary
state and child process, with bounded requests and a process deadline. The source
test's direct cache-topology and unwrapped-baseline checks remain distinct from
this external-process acceptance. No installed or signed desktop release is
claimed by rebuilding the generated Engine resource.

### Trained hybrid source-built result (27 September 2026)

Root session 5053 exited successfully: one test, four direct
unwrapped/production-boundary comparisons and ten authenticated API requests.
The loaded `Qwen35` model reported 18 `MambaCache` and six `KVCacheSimple` layers;
the combined cache was nontrimmable. All four token sequences matched their
unwrapped defaults and no raw boundary was retained. The actual first emitted
token was unprefixed `red` (1114), present six times in the corrected final
20-token window and absent from the original window. The baseline completed
normally with one output token, `red`.

Maximum first-score changes were 2.4246250 for repetition, 0.8593553 for presence,
and 3.6068097 for frequency. The repetition response hit the configured 16-token
limit and correctly reported `length`; presence and frequency completed with
`stop`. No answer-quality equivalence is claimed between these policies. Each
same-policy repeat matched exactly, and the original response/scores matched
after an intervening different prompt. All requests reported zero cached tokens;
retained entries, tokens and bytes stayed zero. Receipt:
`/private/tmp/orvlet-hybrid-sampling-qualified-receipt.json`; log:
`/private/tmp/orvlet-hybrid-sampling-qualified-root.log`. The first failed fixture
and its tokenizer mismatch remain documented above. Final resource-process
acceptance and post-run fixture hashes are separate gates.

### Final generated Engine resource result

The existing generated resource was preserved at
`/private/tmp/orvlet-engine-resource-backup-qku67bcn/orvlet-engine`; all 129 backup
file hashes matched the original receipt. The standard resource build completed
successfully (root session 50055), including the executable, three resource
bundles, notices and the revision 2 patch provenance. The current toolchain's
default build backend is `swiftbuild`; no build-script override was necessary.
The resulting resource and source executable SHA-256 both equal
`e1641c57105619ec8f47d0c40e2b499d1e8e4c771d418d0c9b4589965154bc7d`.

Against that exact generated executable, the strict MLX/GGUF processor runner
passed (root 93275, receipt M3Pl0Z), including seeds, sampling filters, all three
penalties, invalid-input refusals/recovery, grammar, tools and real cache history.
The external-process stateful runner passed (root 37014, receipt yVrkI2): eight
image requests and ten hybrid requests, actual emitted-token membership in the
active penalty window, all three score effects, exact repeats, interleaved hybrid
state isolation and zero unsafe retained/reused state. Both receipts report
`verified: true`, no failures, and the unchanged executable hash.

The original reasoning comparison on the generated executable completed all
three reuse-off/cold/warm responses with `stop`, 103 output tokens and answer
`19`; the warm request reused all 562 prompt tokens (receipt u6ymKI). Logs:
`/private/tmp/orvlet-final-resource-build-root.log`,
`/private/tmp/orvlet-final-resource-logit-root.log`,
`/private/tmp/orvlet-final-resource-stateful-root.log`, and
`/private/tmp/orvlet-final-resource-reasoning-root.log`.

Post-run checks matched all 25 hybrid artifact hashes and all 28 vision
source/copy hashes against their original receipts. The checks establish the
qualified local generated Engine, with existing adverse evidence retained. They
do not claim notarization, installation, a signed desktop release, universal
floating-point identity, or recurrent prefix-cache support.


## Row 2977: streaming usage and hybrid prefix reuse

Row 2977 (the coding-agent streaming-usage benchmark) exposed four real gaps that
were once mis-audited as "no further code change required". Each is specified here
and fixed in source, not merely annotated.

### Streaming usage chunk on post-generation validation failure

In rendered-mode streaming chat completions, `stream_options.include_usage` obliges
the server to end the event stream with one `usage` chunk carrying exact
`prompt_tokens`, `completion_tokens`, `total_tokens` and
`prompt_tokens_details.cached_tokens`. The previous code emitted that chunk only on
the successful path: when `LocalInferenceRequest.validateCompletion(_:)` threw after
generation had produced tokens (an incomplete tool call emitted at `max_tokens`, a
malformed tool-call close, a mismatched structured answer), execution jumped to the
error handler, which emitted an SSE error frame with no final usage chunk and no
`[DONE]`, dropping the turn's token accounting and rendering the benchmark `INVALID`.

`LocalModelServer.serveStream` now emits the final `usage` chunk (from the already
received `LocalChatCompletion` receipt) before surfacing the validation error, so a
client observes the exact token counts and still learns the turn failed tool
validation. The error frame and `includeDone: false` termination are unchanged;
only the missing usage chunk is added. `tests/row2977-streaming-usage.test.ts`
labels itself honestly as the `runKeeperChat` Node client parser test; the
OrvletEngine proof is the Swift test under `Tests/OrvletEngineTests/`.

### `qwen4_exp` hybrid prefix-cache reuse

`qwen4_exp` (Qwen3.8-Flash-Next) is a qualified hybrid family for recurrent-checkpoint
prompt reuse. Its cache is three shapes the boundary must understand:

- a 4-slot PLE host `NativeQwen4ExpPLECache` (GDN convolution + recurrent state + PLE
  token history + PLE dilated-convolution history);
- a two-slot `MambaCache` for the non-PLE linear-attention layers;
- a `NativeQwen4ExpQSACache` sparse-attention layer (keys/values plus the raw indexer
  lane, trimmed atomically with the derived pooled lane dropped).

`NativeRecurrentCheckpoints` records the PLE and `MambaCache` recurrent slots at the
fixed-schedule chunk ends and the prompt end, and trims the QSA attention lanes to the
resumed position, exactly as the already-qualified `qwen3_5` family does with
`MambaCache` + `KVCacheSimple`. `MLXEngine.qualifiedHybrid` admits `qwen4_exp`
(through a new `NativeQwen4ExpPromptReuse` declaration), so a multi-turn shared prefix
reports `cachedTokens > 0` on the second turn, a restored checkpoint continues a fresh
full prefill bit for bit under greedy decoding, and a divergent prefix invalidates and
rewinds without corrupting recurrent PLE/QSA state.

### DFlash 2 text-turn reuse on a paired vision load

A media-free text turn on a vision-loaded Qwen3.5/3.8 with a DFlash 2 draft is served
by the paired text container (the language loader under another name), matching the
MTP and plain routes, instead of the vision container whose `MLXVLM.Qwen35` identity
made `NativeDFlashGeneration` drop prefix reuse. Routing through `pairedTextContainer`
keeps reuse active under the `/paired-text` key.

### Four-agent cache partitioning

`scripts/agent-bench-orvlet.mjs` assigns each concurrent agent a distinct cache
partition header/key, matching the engine's kept-cache partition routing, so four
concurrent agents do not stomp a single default cache slot.

## Universal Bit-Exact Prefix Checkpointing (Phase 1)

`NativePromptReuse` is the single owner of retained MLX prompt state across all
serving routes (plain text, media-free text turns on qualified VLM wrappers,
Flint served turns, hybrid/recurrent models, and Inkling-2 DSpark). Instead of
gating hybrid/windowed reuse behind a five-family model-name allowlist or relying
on generic `.state`/`.metaState`/`.trim` (which traps or silently corrupts
`CacheList`, `RotatingKVCache`, `Inkling2SlidingKVCache`, `Inkling2ConvStreamCache`,
`NativeNaiveN05Cache`, `NativeDeepseekV4Cache`, and `QuantizedKVCache`), capability
lives directly on concrete cache leaves and route contracts:

- **Typed leaf contract (`NativePromptCheckpointLeaf`) and `CachePath` traversal:**
  Every cache tree `[KVCache]` is walked recursively through `CacheList` in stable
  leaf order (`CachePath(layer:leaf:)`). Each supported leaf declares one of two
  exact rewind strategies:
  - **Append-only unbounded attention (`.appendOnly`):** `KVCacheSimple`,
    `NativeHalfPrecisionKVCache`, `NativeQwen4ExpQSACache`,
    `NativeAsymmetricKVCache`, `NativeFlintMixedKVCache`,
    `NativeGlm5NextIndexedCache`, `NativeSnapMLACache`, and unbounded
    `NativeNaiveN05Cache` (`window == nil`). Never copied into interior
    checkpoints (`0` extra bytes); rewound in `O(1)` via verified exact `trim`.
  - **Bounded or recurrent state (`.snapshot`):** `RotatingKVCache` (preserving
    wrapped/unwrapped physical ring state and full `metaState` without calling
    lossy post-wrap `trim`), `Inkling2SlidingKVCache` (chronological live window
    plus absolute `offset`), `Inkling2ConvStreamCache` (all 4 optional slots plus
    `kernelSize` and `offset`, refusing uncommitted verify stashes), `MambaCache`,
    `NativeQwen4ExpPLECache`, windowed `NativeNaiveN05Cache` (`window != nil`,
    restoring `offset` before `state`), and `NativeDeepseekV4Cache` (atomic local
    ring + compressor/indexer pools + incomplete buffers). Any unknown leaf returns
    `nil` (honest cold fallback, never unsafe partial reuse).
- **Pre-decode boundary capture and atomic restore:** Bounded/recurrent leaf
  snapshots are detached into independent row-major contiguous buffers at completed
  prefill chunk boundaries and at prompt end *before* decode mutates any backing
  ring or recurrent state. Restore validates all leaf positions and geometries
  before accepting a hit.
- **Fixed cold grid (`preservesFixedGrid`):** Cold misses on checkpointed models
  keep the exact fixed remainder schedule (`evenTail: false`) so `NativeEvenPrefillChunks`
  never re-cuts the last two step-size chunks and skips their checkpoints.
- **Budget-aware Structural + Geometric Sparse Ladder and MARCONI eviction:**
  Instead of retaining only the trailing 2 chunks, `NativePromptCheckpointPolicy`
  selects legal complete-grid boundaries consisting of:
  1. Tail-1 (`N_grid`) and Tail-2 (`N_grid - step`) for normal `gen_prompt` appends;
  2. An optional `sys+tools` structural pin (the first system/tools turn-boundary
     marker rounded down onto the complete cold grid, preserving sibling forks,
     retries, and thinking-strip re-renders);
  3. Reverse geometric interior anchors (`N_grid - 2^k * step` for `k >= 2`, up to
     a dynamic RAM-budgeted checkpoint cap).
  Under governor refusal during commit or `.warning` memory pressure,
  `NativePromptReuse` first evicts lowest-utility non-pinned interior checkpoints
  by MARCONI marginal utility (`gapTokens / checkpointBytes`, protecting `end`,
  Tail-1, and `sys+tools`) before evicting whole partitions.
- **Serving-route unification and identity invariants:**
  - Served `NativeFlintModel` turns route through `NativePromptBoundary` and
    `NativePromptReuse` (trimming the 14 `NativeFlintMixedKVCache` full layers in
    `O(1)` and snapshotting only the 35 SWA layers, with partition isolation,
    wipe coverage, and exact `cachedPromptTokens`).
  - Media-free text-only turns on `Inkling2VLM` and pure text-only (no-media)
    turns on `MLXVLM.Gemma4` execute on the fixed schedule directly on their
    loaded container without requiring a duplicate paired container; media-bearing
    Gemma 4 turns retain the existing row-2437/2530 media contract untouched.
  - `NativeDoryModel` binds its effective loop count (`/dory-loops:N`) into the
    reuse key before lookup and staging.
- **Phase boundary and honest verification:** Phase 1 keeps bit-exact full
  checkpoint precision (`BF16`/`FP32`) by default. Pure-CPU Swift unit tests
  verify leaf capture/restore invariants, `CacheList` path traversal, fixed-grid
  preservation, ladder placement, MARCONI eviction, DSpark continuation, cold-tier
  chunk carriers, and wipe zeroization; real-weight Metal hardware logit/greedy
  parity and 19.4K TTFT measurements remain a separate hardware qualification gate.

### Wave 4B-1 Schedule, Transactional Restore & Hardening Invariants

- **Unified `LoopedExecutionSchedule` & `TransactionalPromptLeaf` (`NativeLoopedExecutionSchedule.swift`):**
  Looped models resolve their active depth before warm, lookup, cache allocation, and
  forward into an immutable `LoopedExecutionSchedule` carrying `LogicalVisit` entries,
  unique `CacheOwnerDescriptor` entries (`.appendOnly`, `.boundedWindow`, `.recurrentState`),
  explicit read-only cross-pass `CacheReadBinding` borrows (without duplicating mutable
  owners), and a deterministic `ScheduleFingerprint`. Concrete cache leaves conform to
  `TransactionalPromptLeaf`, splitting restore into non-mutating `prepareRestore(_:at:)`
  (`PreparedLeafRestore`) plus atomic `commitRestore(_:)`, and exposing
  `LeafVerifyTransaction` (`prepareKeep(count:)`, `prepareAbort()`, and explicit
  `LeafRollbackHorizon`).
- **Two-phase atomic restore:** `NativeUniversalPromptCheckpoints.restore` validates and
  prepares every bounded/recurrent `.snapshot` leaf and every `.appendOnly` leaf before
  trimming or mutating any leaf. Paired Inkling-2 DSpark rewinds in `NativePromptReuse`
  prepare BOTH target and draft restorations before committing either; any failure leaves
  both cache trees untouched and falls back cold.
- **Exact `retainedBytes` & MARCONI joint-bundle denominator:**
  `NativeUniversalPromptCheckpoints.retainedBytes` includes independently detached `end`
  snapshot bytes alongside interior `chunks`; `NativeInkling2DSparkKept.retainedBytes`
  includes `draftEnd` alongside live draft caches, `draftChunks`, and `fRnn`. Under
  governor refusal, MARCONI evaluates paired Inkling-2 DSpark utility using the joint
  bundle denominator (`targetCheckpointBytes + draftCheckpointBytes`) for each position.
- **Strict bit-exact detachment (`-0.0` preservation):**
  `ExactLeafSnapshot.independentContiguous` detaches tensors into fresh row-major buffers
  using raw-byte bitwise identity (`uint8` view `| 0`) instead of floating-point `+ 0`,
  preserving IEEE-754 `-0.0` sign bits and NaN payloads across FP32/FP16/BF16 while
  guaranteeing independent backing buffers for zero-overlap `NativeKVZeroizer` wipes.
- **`MambaCache` capture validation & `glm5_next` MTP universal reuse:**
  `MambaCache.capturePromptSnapshot(at:)` verifies `offset == position` before capturing.
  `NativeMTPGeneration` supports universal checkpoint recording, staging (`mtpHidden`
  admitted on both `recurrent` and `universal` entries), and `resolvePromptReuse` rewind
  for mixed indexed+Mamba targets (`glm5_next`), instead of requiring the legacy five-family
  recurrent recorder and falling back cold.
- **Inkling-2 rollback & cache-count hardening:**
  `InklingModel` advances `Inkling2ConvStreamCache.offset` alongside KV offsets and refuses
  short or mismatched cache arrays via `NativeForwardFailureLatch` / `CoreFailure` instead
  of silently falling back to `cache: nil`. `Inkling2RollbackCarrier.cancelVerify` reverses
  speculative KV and convolution writes back to the pre-verify state; `commitVerify` fails
  closed when no verify transaction is pending; `assertConsistent` verifies both KV and
  convolution stream offsets.
