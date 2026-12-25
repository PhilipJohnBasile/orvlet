# Any-size model run plan before download (row 2760)

Builds on the fit verdict (`specs/large-models-model-library-rows-2300-2301.md`), the measured quantization choice
(`specs/measured-quant-choice.md`, row 2615) and the engine's SSD expert streaming for JANGH packs and GGUF mixtures of experts
(`specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md`, rows 1269, 1547, 1974).

## The plan
`planModelRun` (`packages/shared/src/model-run-plan.ts`) takes the model's variants, this Mac's memory and free disk, and
calibration measured on this Mac, and returns: the chosen variant and why; the residency (`resident`, `streaming-routed-experts`,
`cannot-run`, `unknown`); the fit estimate; whether routed experts stream from the SSD; a speed; the load options (the resident
budget and the residency the engine should report); and the sentences Model details shows.

- **Fit.** A variant is resident when weights + KV cache + the 3 GiB baseline runtime allowance fit the budget (memory minus an 8 GiB system
  reserve unless the user lowered the engine's limit). Otherwise only a mixture of experts with a streaming route can run: the GGUF
  admission rule `dense + largest expert layer + KV + margin <= budget` (row 1974). A dense model that does not fit, a mixture whose
  layout is not known, or a full disk is never promised. When the listing does not say whether the model is a mixture of experts,
  the plan says that streaming is not known until its file headers are read.
- **Geometry before download.** On the Model details page the Host reads only the GGUF tensor headers of the currently selected
  variant with HTTP range requests (`packages/services/src/model-geometry/modelGeometryService.ts`,
  `packages/shared/src/gguf-geometry.ts`) and splits the bytes into dense weights and routed experts using the engine's
  classification (`blk.N.ffn_{gate,up,down,gate_up}_exps`). Tensor sizes come from the next tensor's offset, so no weight bytes
  and no quantization-size table are needed; a metadata-only shard is read whole when it is small. Model details shows
  "reading the expert layout from the model's file headers" while it runs, then the streaming memory verdict. The panel identifies this as memory feasibility, not model correctness or runtime qualification. A failure leaves the
  plan at "not known" — it never guesses.
- **Quantization.** Among variants that fit resident, the measured family's recommendation (row 2615) when it covers them, else the
  highest-precision variant that fits, said to be unmeasured. When nothing fits resident, the largest variant that can stream.
- **Speed.** `measured` when a recorded measurement matches the model, quantization and residency; `calibrated` between two measured
  quantizations of the same model (never extrapolated). A streaming model estimate also needs evidence for its computation/cache/I/O
  conditions. The legacy storage-only proxy is not credited as calibrated model speed (see the remaining calibration boundary below).
  Otherwise speed is `unknown`; a parameter count or storage read rate alone cannot establish decode throughput.

## Where it shows and how it is run
Model details (before the Download button) renders `ModelRunPlan`. After download, `scripts/model-run-plan-proof-row2760.ts` makes the
same plan for the model on disk, starts the engine with the plan's budget as `wiredLimitBytes`, loads the model, generates a short
reply and compares the engine's reported `weightResidency` with the plan. `scripts/gguf-moe-geometry-row2760.py` reads a GGUF's tensor
headers to split dense and routed-expert bytes for the plan.

## Historical execution evidence
See `docs/parity-workstreams/receipts/p8-blocked-20261030/row2760/README.md` and
`docs/parity-workstreams/receipts/row2760-20261109-d-app/README.md` for their exact scopes.
The latter retains successful remote 233 GB GGUF geometry in 10.1 s, matching local header geometry:
dense 18,997,642,368 B, routed 213,997,584,384 B, 71 expert layers and largest layer 3,737,124,864 B.
Its terminal sections say the app proof did not pass and the engine proof was not executed;
the earlier prose claiming a reply is not accepted as completed inference.

The 2026-11-18 selected-plan packet supplies the actual metadata/details app proof. The validation
scheduling packet supplies actual 233 GB loading and 12-token forward generation with empty visible
output, retained as failed. The GGUF reasoning packet supplies the repaired controls and a correct
small GGUF reply. The subsequent large-answer packet supplies a correct visible 233 GB model reply under the
32 GiB governor, with SSD expert streaming and normal exit. It does not establish the remaining
pre-download speed/acquisition criterion. Each retained receipt's limits remain authoritative.

## Not run
- safetensors (MLX) remote header reads: the plan's geometry path is GGUF-only; an MLX repository is
  never promised streaming.

## Selected-variant and bounded-header correction (2026-11-17)

The details dialog's current exact variant is authoritative for the visible plan and the header
request. A recommendation cannot silently replace that selection. Only that variant's exact
source/repository/revision/path/size tuple can supply geometry. Model changes, variant changes,
revision changes and close invalidate pending results immediately; late success/failure/finally
callbacks must not publish facts or clear a later request's loading state. The existing Host
geometry service remains the only metadata reader; no second geometry cache or accepted plan
owner is introduced. Positive routed-expert geometry supplies the existing gguf-moe route to the
pure planner. Other architectures and unqualified formats retain explicit unknown/refusal states.
The current geometry reader supports Hugging Face only; a ModelScope selection must never fetch
an identically named Hugging Face repository as a substitute.

Remote reads require exact immutable revisions, safe unique shard paths, bounded file counts and
sizes. Every response is bounded while streaming, checked against the requested prefix and listed
file size, and cancelled on failure/completion. A server ignoring Range is refused unless the
entire listed file fits the requested prefix. Partial responses require a matching Content-Range;
truncation, wrong offsets/totals and excess bytes refuse geometry. Each request has a finite
deadline and repeated prefixes must grow within the existing header limit. No retry or weight
acquisition is added. Prefix reads can include initial tensor bytes when the index ends before
the requested prefix, so the UI must say bounded file-header prefixes, not promise zero weight
bytes. These changes do not qualify speed calibration or the after-download runtime path.

Header cancellation crosses ordinary RPC using an optional bounded request ID and explicit cancel
operation. AbortSignal objects must not enter the wire contract. The existing Host geometry
service owns at most four in-flight readers, removes them in finally, and ignores cancellation
of unknown IDs. IDs are unique per panel request; duplicate live IDs refuse. The panel sends
cancel on variant/source/revision changes or unmount and independently fences late results.
The compatibility default without a request ID remains bounded but cannot be remotely cancelled.

## Native budget and exact installed variant (2026-11-18)

When a running Engine reports its effective memory budget, the details panel uses that value,
including Metal's limit and a user's lower configured limit. Physical RAM minus the planning
reserve is only a provisional estimate when no native budget is available. A before/after proof
compares against the actual governor budget; setting a larger wired limit cannot raise the native
cap. The existing download record already retains immutable source/revision/format/variant and
exact selected files; no parallel accepted-plan store is required merely to duplicate those facts.
Runtime admission remains with the governor and the selected model's loader, and changed machine
conditions may refuse a load rather than silently exceed the plan.

A second window may adopt a destination completed while it waited on the existing model lock only
when the installed record matches source, repository, revision, format, selected variant and exact
retained target/companion file facts. The recorded regular files must still have their listed
sizes and canonical paths within that destination. An unrelated, altered or older destination
must be preserved and refused, including the waiting attempt's staging files. It must not become
a successful download merely because a GGUF-named folder exists. This is metadata/ownership
admission; it does not claim a fresh full content hash of every installed file.

## Bounded GGUF tensor validation (2026-11-18)

The existing pinned llama.cpp loader remains the integrity owner. Its two queued host/mapped
validation branches defer work until the existing result drain and validate tensors sequentially
in queue order. This bounds validation worker concurrency to one and avoids unbounded parallel
page faults over SSD-backed weights. Every original validation result is still checked, and
invalid data still refuses the load; check_tensors remains enabled. This is an I/O scheduling
change, not reduced validation, a cache of acceptance, or a resident-memory cap.

The build preparation applies an exact-hash local patch only to the pinned source revision,
checks the postimage even on cache reuse, and includes the patch digest in the static-library
build receipt. Unknown source bytes refuse rather than being overwritten. The ordinary Swift
wrapper refuses a stale library receipt. Native behavior and a real large-model rerun must
establish any latency improvement; deferred execution alone is not performance evidence.

For the explicitly admitted GGUF SSD-expert route, the bridge sets the pinned public
`llama_model_params.lazy_mode` to `LLAMA_LAZY_MODE_ON`. The upstream AUTO threshold skips
architecture-marked expert tensors at or below4GiB, so it cannot represent this route merely
because a complete model exceeds RAM. The pinned Mistral architecture does not mark expert tensors for upstream lazy reading. The
local loader patch therefore skips whole-file speculative prefetch whenever explicit ON mode is
selected. Mapped tensor identity, subsequent reads and full validation remain unchanged.
Resident loads retain upstream defaults. The existing model/context and expert-cache owners
remain authoritative; this adds no second paging cache or model support declaration.

The diagnostic proof may explicitly request a checkpoint-supported reasoning effort and bounded
thinking budget/reserve. It records the exact request body and retains partial events/text on
errors. Reasoning-only tokens, HTTP200 or an empty final content remain failures for the visible
reply gate. Such diagnostic settings are not a default product policy or speed qualification.

A successful single-Mac GGUF load that admitted all weights without an expert-streaming plan
reports resident weight residency, including its actual admitted GPU/host weight sum. Previously
only streamed GGUF loads populated this optional field, preventing an exact before/after plan
comparison for dense GGUF models. The existing load owner supplies this projection; distributed
placements keep their separate evidence and are not inferred resident from this rule.

The short-sentence proof requires a completed stop, nonempty content and separate semantic review;
reasoning fallback or a length-truncated thought is not a correct-answer result. A diagnostic
thinking budget reserves the same additional token allowance beyond max_tokens, following the
public reserve contract. Its rate comes from matching usage counts and the server's measured
prefill-complete-to-last-output span. This is server-phase throughput, not isolated kernel timing;
visible-output delivery latency cannot substitute for that span when output is buffered.

## Remaining calibration identity boundary

A bare SSD read-rate divided by assumed active bytes is an I/O reference, not an established
end-to-end decode ceiling: cache hits can reduce reads while compute, dequantization and other
work can increase latency. The planner must return unknown speed for storage-only calibration, including nonfinite or
nonpositive read rates. It must emit no decode-rate number from that input. Retain the optional
calibration field for caller compatibility; actual model measurements keep their existing path. The current
panel supplies no such disk calibration. Qualified first-time model-speed calibration remains an
implementation gap rather than an accepted numeric prediction.

Future measured-point projection must preserve the existing benchmark/profile owner and match
actual artifact/source identity, quantization, residency, current machine/runtime and relevant
context/load/cache conditions. A point from a different checkpoint, chip, context or execution
mode cannot silently become this plan's measurement. Existing tuner points and recorded download
facts are inputs to inspect before creating any additional store; no parallel accepted-plan owner
is authorized by this specification. First-time model calibration and the normal acquisition-to-
load application path remain part of the unchanged original requirement.

## Benchmark-owned pre-download measurement provenance (2026-11-18)

The existing Engine benchmark receipt store is the sole persistent measurement owner. The normal
model-details response may project qualified saved points; it starts no benchmark, model load or
network request beyond the user's existing details request. No renderer cache or second performance
store is introduced. Main/preload/Host continue forwarding the existing validated details contract.

Only a completed explicit benchmark may write plan evidence. It must bind the loaded slot epoch,
its effective load profile (the same per-chip defaults as normal control loads), current governor, context, KV precision, residency, chip, physical memory,
OS, Engine version and executable/core-Metal-resource digest. The digest reuses the existing native
content-identity reader/cache and assumes those runtime inputs stay immutable while the process runs.
Before measurement, the installed download record's exact source/repository/
revision/variant/file hashes must be verified against the actual files through the existing download
verifier; this reads model files and is part of explicit benchmark preparation, outside timed runs.
The file/slot identities must remain unchanged through completion. Missing/legacy provenance,
unsupported profiles, checksum failure or a changed slot supplies no plan-speed point. Benchmark
failure behavior and existing receipts remain intact; no legacy measurement is silently upgraded.
This uses the existing cooperative immutable-input contract, not a filesystem snapshot.

Projection checks the exact details revision, selected variant and complete measured file set,
current machine/OS/runtime, context, KV precision, budget and residency. Rates come only from
positive finite raw decode-stage tokens/time on successful ordinary benchmark runs, with cache
policy and prompt/output lengths retained. Buffered visible-text rates cannot qualify. The UI
shows the measured workload/conditions alongside the rate and never promotes a different-context
or different-artifact measurement. Legacy fields remain readable; absent or inapplicable evidence
keeps speed unknown. Directory reads are bounded, skip links/oversized/malformed receipts, and
retain all existing user receipts without cleanup. Details/model/variant changes keep the current
request's stale-result fences; publication is derived from the request's exact details identity.

This projection does not solve calibration for a first-seen model, nor the normal acquisition-to-
load plan/budget consistency requirement. Both remain required by the original criterion.

Benchmark preparation is disclosed at its existing control because checksum verification may read
large models before timing. Unqualified provenance has a bounded reason in the benchmark receipt;
that reason neither admits a speed point nor changes benchmark success into model acceptance.

Raw decode throughput includes reasoning tokens. A completed reasoning-only benchmark may supply
a measured speed point when its raw stage is observed; the projection retains its visible-character
count, including zero. This is timing evidence, never correct-answer or model-quality acceptance.
The separate original correct-execution/reply requirement remains unchanged.

Main stamps details measurements with its existing Engine generation only after the response still
belongs to that process. The UI admits them only while that generation is running. Restart/stop
invalidates the displayed measurement immediately without resetting variant or licence choices,
starting a replacement request, or creating a second lease owner.

## Download-to-load execution intent (2026-11-18)

The current displayed plan may attach a bounded execution intent to the existing start-download
request: exact revision/variant, effective context, governor bytes and expected weight residency.
It is intent, not architecture support or speed evidence. Native admission rechecks the official
revision/variant and current governor before queueing. The existing download record and installed
`.orvlet-model.json` retain it; no additional plan database or accepted-plan owner is introduced.
A competing completed installation with a different intent cannot silently satisfy the request.

Default control loads and fresh automatic loads read this record through bounded utility I/O.
They apply its context, require its governor to remain unchanged and verify actual context and
residency before accepting the slot. Mismatch uses existing failed-load cleanup, without deleting
model files or relabeling a different execution as the planned one. Existing resident reuse does
not create a new load. Explicit context choices remain intentional overrides; legacy records
without intent retain their current behavior. Unsupported/malformed saved intent refuses with an
English explanation. Upgrade keeps context/budget/residency intent bound to the newly confirmed
revision and exact variant, while rollback retains the previous record. Actual loader admission
still decides whether the new artifact can meet it.

The UI uses the same rendered planner result, keyed by source/revision/variant/context/budget and
geometry request, for download admission. A stale callback cannot attach a different model's plan.
Unknown/non-runnable plans remain explicitly unknown and do not become promises through persistence.
First-time calibration and real application acquisition/load qualification remain required.

### Acquisition/default-load runtime proof

The source-Electron fixture `model-download-plan-real-app.row2760.mjs` uses a disposable profile,
normal Browse/Details Download and Library Load controls, official pinned small-model metadata,
and the current private native executable. It retains executed input hashes, the downloaded
record and displayed actual context; restart repeats the default load. Changing only the private
profile governor must refuse the saved intent without changing installed metadata. This is a
bounded consistency proof, not first-seen speed calibration or broad model quality acceptance.

### Measured-speed source-Electron projection proof

A fresh disposable app profile may use the previously acquired official small-model folder,
without downloading or copying weights. The public Local models Benchmark control produces
its ordinary durable receipt. Browse/Details must show that measured workload for matching
artifact, runtime, governor, context and KV conditions. A new app/Engine generation reads the
retained receipt afresh; it may show the point only after current identity matching. Changing
context or governor must suppress that point. This does not supply first-seen model calibration,
or make a reasoning-only timing run a successful answer-quality result.

## Single Details memory forecast (2026-11-18)

ModelRunPlan is the single owner of the selected Details memory forecast. The older physical-RAM
fit badge and large-model verdict do not independently project the same selection beside it. Browse
and installed-Library summaries retain their separate general estimates. Details uses the native
governor when available and names physical RAM separately. Its structured forecast and sentences
share weights, explicit FP16 KV at the selected context, and the existing shared 3 GiB baseline
runtime allowance (512 MiB model overhead plus the native fallback 2.5 GiB per-turn working budget).
The allowance is conservative budget planning, not measured resident memory; phase-priced native
admission remains authoritative. Streaming substitutes the known dense-plus-largest-expert-layer
floor for full weights. Missing/invalid KV geometry is unknown, never zero; no saved runnable intent
or measured speed is admitted from that unknown forecast.

The fit projection, memory explanation and saved intent derive from the same selected plan and
current governor. Download disk size is separate from target weight bytes, includes the current
file selection, and names the existing 10 GiB disk headroom as headroom. Unknown disk space remains
explicit. A forecast exceeding the governor says this context does not fit this plan; it does not
claim the architecture cannot run under other native settings. These changes do not qualify first-
seen speed calibration, unknown architecture/cache layouts, or actual RSS from forecast values.

### GGUF cache facts from the existing header reader

The existing bounded GGUF header request also projects declared scalar full-attention GQA cache
geometry. It reads architecture-prefixed layer/head/key/value/context fields, with the native
scalar fallbacks, without acquiring weights or adding requests. Conflicting shards, arrays,
recurrent/SSM, sliding-window, unqualified latent-KV and draft-layer declarations stay unknown instead of
being flattened into ordinary FP16 KV. This is cache arithmetic, not architecture/runtime support.
Details uses validated header cache facts when present and does not replace an explicit unknown
layout with a generic flat Hub estimate. Header evidence and selected-variant stale-result fences
remain under the existing geometry service.

Memory feasibility and disk admission stay explicit dimensions of the same forecast. If the current
models volume lacks selected download bytes plus headroom, no runnable intent is emitted; a known
resident/SSD memory forecast is still explained rather than erased by the disk refusal.

Mistral Large 4's already supported one-latent-head GGUF adapter is the bounded MLA exception:
its explicit key/value lengths and latent rank must agree with that contract. The forecast uses
the same exported cache-head arithmetic as GGUFModelMetadata, including its `mistral4` alias; it
does not infer support or a cache formula for other MLA architectures. The retained large model's
headers are compared with the actual native metadata adapter without loading its weights.

## First-seen calibration experiment (2026-11-18)

Before admitting a new numerical predictor, an opt-in native experiment evaluates whether synthetic
weights in the declared dense Qwen3 graph can provide a useful decode-cost reference. It reads only
the retained public configuration of the earlier disposable official checkpoint, creates seeded
synthetic parameters through the public MLX model/quantization APIs, and times completed forward
passes at the retained benchmark's prompt/decode lengths. It opens no checkpoint weight, performs
no acquisition and records no accepted production benchmark point. The test process owns all
synthetic buffers; its serial run does not alter the app's model, cache, receipt store or governor.

The experiment records configuration hash, synthetic seed, parameter dtype/quantization, exact
prompt/decode lengths, warm-up exclusion, per-run clocks and allocated memory. Comparison uses
retained real raw decode-stage evidence, not the headline summary. Agreement in this one shape is
only feasibility evidence: other shapes, kernel routes, weight-dependent behavior, context lengths
and hardware remain unqualified. Disagreement rejects this predictor basis; neither outcome
alone authorizes a product estimate, silently changes the measured-point filter, or closes row2760.

The follow-on feasibility check freezes a quantization-transfer prediction before a fresh disposable
8-bit acquisition: the median synthetic 8-bit rate is corrected by the retained actual-4-bit /
synthetic-4-bit median ratio. Both artifacts declare the same bounded dense graph. The actual
normal UI acquisition, saved default load and ordinary Benchmark then supply held-out raw clocks.
The product remains unchanged and reports unknown before acquisition. The residual is retained
regardless of size; there is no fitted-after-observation correction or automatic acceptance threshold.
This experiment does not establish transfer to a different graph or a supported calibration UI/job.

## Explicit benchmark-owned calibration (2026-11-18)

The existing Benchmark command accepts an optional strict `planCalibration` target containing only
Hugging Face repository and immutable revision. It starts no target download or model load. Main
retains its Engine process owner; the window's existing provider-settings service/hook carries the
request. No new queue, process, accepted-plan store or provider is introduced.

The initial admitted profile is the empirically checked dense Qwen3 0.6B graph: fixed declared
layers/dimensions, tied embedding, bfloat16, affine group-64 quantization; a loaded 4-bit baseline
predicts an 8-bit target. Root architecture, activation, attention, rotary and quantization declarations
must agree; absent/unsupported metadata refuses. This is calibrated quantization transfer for the
same graph, not support for an unknown graph or a cross-model-size predictor. The source must have
normal load defaults, resident weights, 4096 context and FP16 KV. Other profiles retain unknown speed.

Order: resolve exact target metadata → validate target/source admission → normal fresh-cache
Benchmark → verify its source artifact/runtime evidence → acquire the existing exclusive Engine
turn and governor scratch lease → measure source and target seeded synthetic references → check
source slot/epoch/profile/artifact/runtime again → append calibration to that benchmark receipt →
save through the existing Benchmark owner → reply. Raw decode filters stay unchanged. A missing
qualified raw source sample, changed identity, budget refusal, cancellation or reference deadline
fails explicitly and publishes no calibration. The unchanged ordinary Benchmark path remains valid.
Synthetic references have a 60-second cooperative deadline and release their local arrays before
releasing the reservation. They never read or write target weights, replace the loaded baseline or
clear foreign prompt-cache partitions.

Model Details exposes an explicit experimental action for admitted target metadata at 4K context.
It explains the required loaded 4-bit baseline and the measured/synthetic work before the click.
Closing/changing the dialog suppresses late UI publication; the bounded Engine-owned benchmark may
finish and retain its receipt. It does not unload the shared baseline. There is no automatic retry.
After completion, the UI refreshes through the existing service and checks exact target identity,
Engine generation, selected context and governor before presenting a derived calibration.

Saved calibration is a projection from the same bounded benchmark receipt scan. It matches the
current chip, memory, OS, executable/Metal-resource identity, exact target revision/files/profile,
source evidence and raw sample filters; its equation is recomputed. The pane additionally fences
Engine generation, variant, quantization, context and governor. A matching actual measurement
wins. A calibration is explicitly labelled an estimate based on the named source and synthetic
reference, with no target measurement or general accuracy guarantee. Restart reprojects the owner
receipt; changed conditions suppress it. Legacy receipts and model records require no migration.

Benchmark receipt publication uses a unique private staging file and an exclusive final link. Only
complete encoded receipts enter the `.json` scan; an existing destination or legacy same-second
receipt is never replaced. Existing receipts remain readable without migration. Main's benchmark
handler awaits disk publication off its request task. This repairs the old same-second filename
collision while preserving the single receipt owner.

Each synthetic reference flushes MLX's unused allocator pool on success or failure before its
scratch reservation ends. The existing exclusive turn protects the operation; active baseline
and KV arrays remain retained and no prompt-cache partition is cleared. The opt-in native memory
check measures this reference lifecycle rather than substituting it for a process-RSS budget.
