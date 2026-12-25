# Native MTP speculative decoding

## Scope

The Orvlet Engine may use a multi-token prediction (MTP) head shipped with the selected local target model to propose a short block of candidate tokens. The loaded target model verifies the candidates before any token reaches the response stream or tool-call parser. This path is separate from Orvlet's two-model `draftModel` speculation and does not substitute a smaller generic model for a missing MTP head.

GGUF checkpoints with their own `nextn` MTP layers use the pinned llama.cpp MTP drafter instead (see "GGUF target-native MTP" below). A Gemma 4 vision-language target may instead name an installed Gemma 4 assistant checkpoint through `mtpAssistant` (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md); that is the only MTP head that admits image turns. The first MLX adapter targets Qwen3.5/Qwen3.6 text or VLM MTP configurations supported by the `mlx-swift-lm` revision pinned in `packages/desktop/native/orvlet-engine/Package.resolved`. The head must be present as validated local MTP weights and the pinned `MTPDrafterModelFactory` must load it. Model names and repository descriptions do not prove compatibility. This does not claim Gemma assistant models or other external draft models as target-native heads.

## Depth

`mtpDepth` is the number of proposed candidate tokens in a verification round. It is an integer from 1 through 3. The pinned iterator takes a `blockSize` that includes the target bonus token, so the Engine passes `mtpDepth + 1`. The loaded drafter's `maximumBlockSize` bounds the depths admitted at load. The target cache can impose an additional limit for a particular generation request; after the iterator is constructed, its effective block size must equal the requested block size or the run fails before output is emitted. A clamped depth is never reported as the effective depth.

The pinned Qwen3.5 text and VLM MTP drafters, as patched by Orvlet (row 504, `patches/mlx-swift-lm-*-row-504.*`), advertise `maximumBlockSize == 4`, so they support depths 1–3. Upstream they advertised a two-token block and greedy sampling only. With the patches:

- **Chained proposals.** The first candidate of a round is the seed the head computed when the previous round was committed. Each further candidate runs the head once more, on the previous candidate's embedding and the head's own output hidden state, at the next position of its private cache. These chained cache entries are tentative.
- **Commit.** After verification, the head trims every tentative entry. It then re-runs over the verified tokens (the accepted candidates plus the target's correction or bonus token) with the target's own hidden states, and seeds the next round. Its private cache therefore always describes exactly the emitted sequence.
- **Hybrid-target rollback.** The Qwen3.5 target's GatedDeltaNet layers checkpoint their conv and recurrent state after each of the first `depth` verified positions (`mtpCacheCheckpointIndexKey` now means "after each of the first n tokens"; n = 1 is the original behaviour). The target advertises `maximumNativeTargetCacheRewind == 3`. A round with `a` accepted candidates rewinds `depth - a` positions in place: attention entries trim and every GatedDeltaNet layer restores the checkpoint after `a + 1` tokens. The checkpoints for shorter prefixes stay available, so ending a stream inside committed lookahead (`finalizeGeneration`) also rewinds exactly. Checkpoints are discarded at the start of every round. The recurrent update runs sequentially over time, so splitting it at the checkpoints does not change its arithmetic.
- **Greedy candidates.** The head always proposes its argmax token, whatever the request's sampler.

The presence of an `mtp_num_hidden_layers` config field alone does not prove that many candidate tokens can be proposed; the loaded drafter's runtime `maximumBlockSize` and the target's rewind depth are the authority.

### Head norm convention

The head's RMSNorm weights are stored either zero-centred (reference Qwen3.5 exports; the loader adds 1) or already in the final `1 + w` form (converted MLX sidecars, including the MTPLX releases). The pinned `qwen3_5` registration always adds 1. Loading a converted head through it adds 1 a second time and degrades every proposal, though target verification keeps the output exact. Before loading, the Engine reads the sidecar's 1-D query/key and input/post/pre-fc norm weights. It classifies them as zero-centred only when the largest query/key mean is below 1.25 and the smallest other mean is below 0.5; this is the rule the MTPLX loader uses, and its measured fleet sits at at least 1.74 and 0.87 when converted. For a nested `qwen3_5` or `qwen3_5_moe` config with converted norms, it writes `model_type: qwen3_5_mtp` into the private staging copy of `config.json`. That pinned registration keeps the norms as stored. A flat `qwen3_5_text` config with converted norms, or a config that already names `qwen3_5_mtp` over a zero-centred sidecar, is refused at load. When the config declares an MTPLX `mtplx_mtp_quantization` with `prequantized: true`, the private copy also names that bits/group size as `quantization`, because the head can be quantized differently from the trunk (the MTPLX Qwen3.8 27B pack: trunk group 32, head group 64). The source config is never modified.

## Ownership and lifecycle

- The window's Local Host persists optional `mtpDepth` in the existing user-owned per-model preset list. Legacy presets without it keep their existing behavior.
- Main forwards the load option through the existing private Engine control protocol. The Engine validates its range and compatible local MTP artifacts before serving.
- `EngineModelHost`/`MLXEngine` own the loaded target, head, resident memory reservation and generation lifecycle. Iterator state, any MTP private cache and speculative counters are request-local; they are not written to disk or restored after restart.
- MTP loading reads only the MTP sidecar. If the target's standard weight index omits the MTP head, the Engine uses an app-private sidecar-only staging directory. It never asks the upstream factory to load all target checkpoint weights a second time. Temporary staging is removed on unload or failure; source model files are never modified.
- The MTP head must already be installed with the selected model through an explicit user action. Loading never downloads weights, contacts a model catalog or chooses another model implicitly.

## Admission, output and fallback

A request follows the existing Engine request validation and turn-admission order before generation. MTP supports eligible tool-protocol turns through the existing tool-call parser and eligible plain-text turns through the existing raw-token stream, which avoids interpreting ordinary text as tool calls. It runs only for request types and model/cache combinations supported by the selected head. Unsupported request shapes use the existing regular generation path. Iterator passthrough is reported as ordinary target generation, with no claim that the request used MTP.

The pinned `MTPSpeculativeTokenIterator` verifies each proposed token by comparing its ID with the token sampled from the target at that position. It does not implement probability-ratio acceptance or residual correction. A head declaring `requiresGreedySampling` may run only when temperature is zero; nonzero-temperature requests must use the regular target path. A head that leaves this flag false may be enabled for sampled requests only after model-specific evidence establishes distribution-preserving verification. Passing the same `LogitSampler` into `draftBlock` is not by itself evidence of exact stochastic sampling.

The patched Qwen3.5 heads leave `requiresGreedySampling` false. Their candidates are deterministic argmax tokens, and every emitted token is the target's own sample at its position. A candidate is kept only when it equals that sample. This is speculative sampling with a point-mass proposal: the acceptance probability `min(1, p(x)/q(x))` reduces to `p(x)`, and the residual distribution is `p` without `x`. The output distribution is therefore the target's. The request's sampler is drawn once per verified position, in emission order, and never by the head. A seeded sampled request therefore draws the same random sequence as ordinary decoding of the same seed. On the batched verify pass its output could still differ where the multi-row forward rounds a logit differently from one-token decoding and flips a near-tie draw; seeded requests no longer take that pass (next section). The evidence is the tiny-model tests (`NativeMTPHybridRewindRow504Tests`, `NativeMTPSeededSequentialRow504Tests`) and the real-model process test (below).

### Seeded-sequential verification (row 504, owner decision 2026-10-19)

A request that carries an explicit `seed` is a reproducibility request, so on the MLX MTP path its rounds verify **sequentially**: the target receives `[bonus, candidate₁, …]` one token per forward pass, on the main cache directly, sampling after each forward and stopping at the first mismatch — the same forwards, cache operations and sampler draws, in the same order, as ordinary single-token decoding of the tokens it emits. The contract is token-for-token identity with plain decoding of the same seed (greedy seeded requests included), not merely the same distribution. Draw discipline is unchanged: one sampler draw per emitted token, in emission order, and never a draw by the head; per-position logit processors are applied and notified in that same order.

- Rejected candidates are never fed to the target, so a seeded round needs no staged round cache, no recurrent checkpoints and no rewind: the cache only ever holds emitted tokens, and the round commits the accepted prefix plus one. The drafter still proposes and commits exactly as on the batched path (its private cache re-runs over the verified tokens with the per-position target hidden states the sequential forwards emitted), and accepted/proposed counts keep their meaning.
- Unseeded requests are unchanged: one batched verify forward per round, staged or natively rewound as before.
- Greedy output stays exact on both paths. The GGUF MTP path and its exact-depth rules are out of scope of this section and unchanged.
- Performance trade-off, accepted by the owner: a seeded round runs one target forward per emitted token of the round (accepted + 1), the same target cost as ordinary decoding, plus the head's own work. Seeded MTP therefore buys reproducibility and acceptance telemetry, not speed; the speedup path is the unseeded batched verify. Seeded telemetry counts honestly: `targetModelCallCount` and `targetVerifiedTokenCount` advance by the forwards actually run (accepted + 1 per round), not by `depth + 1`.
- One boundary: ending a generation inside a seeded round's committed lookahead cannot rewind recurrent (Mamba/GatedDeltaNet) entries, because single-token forwards capture no speculative checkpoints; `finalizeGeneration` rewinds what trims and leaves the rest. The Engine's MTP path always starts from a fresh cache and never stages it for prompt reuse, so nothing observes the residue.

### Row 504 acceptance gate (revised 2026-10-20)

The earlier gate compared each MTP request with one plain run and demanded 18/18 seeded and 9/9
greedy identity. That cannot pass reliably on this stack, for a reason outside MTP: single-token
decoding of the gate model sporadically changes the output of an individual request, in a fresh
engine process and in a long one, greedy included. Process probes
(`docs/parity-workstreams/receipts/504-seeded-sequential-20261020/`) measured it on both arms.
Repeating the same seeded request, plain decoding and seeded MTP both return one modal output on
almost every request, the two arms' modal outputs are identical, and each arm sometimes returns a
one-off different output (about 1 in 16 requests per arm). Spacing requests 2 s apart does not remove
it. A single plain capture is therefore not a reference, and an MTP request that does not repeat
itself is not by itself an MTP defect. The engine-wide nondeterminism of single-token decoding is a
separate defect with its own owner; this gate neither hides nor claims to fix it.

The revised gate in `tests/orvlet-engine-mlx-mtp-process-row1114.test.ts` keeps exact identity as
the contract and compares modal outputs:

- Each greedy prompt (3 prompts × depths 1–3, 192 tokens) and each seeded sampled seed (6 seeds ×
  depths 1–3, 64 tokens, temperature 0.8) runs plain and MTP three times each, interleaved, in one
  engine process.
- **Sequential verification (every seeded MTP request):** its verification counts show one target
  forward per verified position: `targetModelCallCount == acceptedDraftTokenCount + roundCount ==
  targetVerifiedTokenCount`.
- **Identity (every comparable pair):** a pair is comparable when each arm has a majority output
  (at least two of three). The MTP majority output must equal the plain majority output.
- **Enough evidence:** at least 7 of 9 greedy and 14 of 18 seeded pairs must be comparable. Fewer
  makes the run inconclusive, which fails the gate.
- Every run logs each arm's outlier count, so the nondeterminism rate is recorded, not assumed.

MTP's side of the contract is not weakened. A comparable pair whose majority outputs differ fails,
and on the seeded path the MTP arm runs the same target forwards and draws as plain decoding, so its
outputs can only follow plain decoding's. Throughput, tuner and GGUF stages are unchanged.

The current Orvlet adapter admits tool-protocol turns supported by the existing verified speculative loop. Plain-text turns and requests needing raw completions, structured output, log-probabilities, thinking, unsupported sampling controls, or prompt-progress events use the ordinary target path.

The target model verifies every proposal. Rejected candidates are removed from request-local decode state before generation continues. Stream ordering, stop-sequence handling, output-size limits, cancellation, the tool parser and tool approvals keep their existing owners and order. Proposed but unverified text is never streamed and never dispatched as a tool.

An explicit unsupported model, missing or malformed MTP weights, invalid depth, excessive depth or unsupported cache mode fails load before serving requests. The Engine does not silently substitute the ordinary draft model or download a model.

## Persistence and diagnostics

Only the user's optional `mtpDepth` preset field persists. Runtime status reports the requested/effective MTP depth and accepted/proposed tokens from actual iterator telemetry. Logs contain counts only, never prompt text, model input, credentials or private data. No performance benefit is claimed without a measured same-target comparison.

## Native measurement boundary

The loaded MTP owner exposes `supportedDepths` from the loaded drafter's runtime `maximumBlockSize`. A generation may override its configured depth for one run, but the override must be in that runtime-supported set. The Engine also checks the constructed iterator's effective `blockSize` against the requested `depth + 1`; if the target cache clamps it, generation fails before emitting output instead of labeling the run with the requested depth. The patched Qwen3.5 drafters expose `[1, 2, 3]`; the Gemma 4 assistant keeps its own capability.

`NativeMTPGeneration.measure(_:)` wraps an async Engine generation operation that accepts the request's snapshot callback and returns its `LocalChatCompletion`. It reports output-token count, total elapsed milliseconds and generation tokens per second from the first through last nonempty output snapshot, using `ContinuousClock`; when no output snapshot is emitted, it uses total elapsed time. The wrapper can measure ordinary target-only generation and MTP generation through the same caller-owned Engine boundary. The caller owns serialized admission, per-run profile selection and restoration on success, failure or cancellation, and receipt persistence; measurement does not change persistent settings or retain prompt/answer text.

## Verification

Focused tests cover depths 1–3 at the iterator boundary, adapter capability limits, missing/incompatible weights, sidecar-only selection, cancellation, rejection/rollback and output/tool safety. `NativeMTPHybridRewindRow504Tests` runs a tiny randomly initialised Qwen3.5 hybrid target with ordinary decoding and the MTP verifier side by side. At depths 1–3 it uses scripted heads that accept everything, nothing, or mixed prefixes, plus output budgets of 1–13 tokens. It also runs the real pinned Qwen3.5 head, chained to three candidates, and seeded sampled requests. It requires token-for-token identity with ordinary decoding. It also covers the sidecar norm-convention rule. `NativeMTPSeededSequentialRow504Tests` covers the seeded-sequential path on the same kind of fixture: scripted accept-all/none/mixed heads and the pinned head at depths 1–3, sampled and seeded greedy, output budgets 1–12, token identity with seeded plain decoding, repeatability, one target call per verified position on seeded rounds, and the batched one call per round on unseeded rounds. Environment-gated model acceptance uses an already-installed compatible target, records exact model revision and Engine hash, compares greedy output with MTP disabled, and records effective depth, accepted/proposed counts and cold/warm throughput. A test that merely parses configuration does not establish runtime acceptance. Packaged Electron settings and persistence remain separate acceptance gates.

## Explicit MTP depth measurements

Local models exposes a checked MTP load depth and reaches the model-native sweep described in
[the depth tuning specification](orvlet-engine-mtp-depth-autotuning-v153-row-1115.md). The loaded
MTP head owns adaptive depth from actual completed verifier counts; its supported runtime depths
remain authoritative. A tuning override does not mutate that depth or the loaded profile. Saving a
measured winner changes only the existing model/alias preset for its next request-driven load.

## GGUF target-native MTP (row 1114)

A GGUF checkpoint may carry its own MTP head as `nextn` layers (`<arch>.nextn_predict_layers > 0`,
for example Qwen3.5). The pinned llama.cpp loads those layers only when asked (`load_mtp`) and drafts
with them through its `draft-mtp` speculative implementation, which runs the head on a second
`LLAMA_CONTEXT_TYPE_MTP` context that reads the target's hidden states. It is the same checkpoint and
the same weights file: no second model is loaded or downloaded.

- `mtpDepth` (1–3) on a GGUF model means: load the GGUF with its MTP layers and let the head propose
  up to `mtpDepth` candidates per verification round, chaining its own output when the depth exceeds
  its trained layer count. The target decodes `[last token, candidates…]` in one forward pass and
  samples every position with the request's own sampler; candidates are accepted while they equal the
  target's choice, and the first differing position contributes the target's own token
  (`specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md`, "Ownership and event order").
  Greedy and sampled requests are both exact target decodes; no probability-ratio acceptance is used.
- **Unsupported model:** a GGUF whose metadata declares no MTP layers, or whose MTP layers the pinned
  runtime cannot load, loads with ordinary decoding. The loaded status then reports no active
  `mtpDepth`, the requested depth (`mtpRequestedDepth`) and the reason (`mtpUnavailable`); nothing
  claims MTP ran. The tuner (below) treats such a model as having no MTP candidate.
- **Request shapes:** audio, cache warming and context-shift requests decode one token at a time even
  on an MTP load, and each such response says so in its usage. Everything else (chat, tools, raw
  completions, response schemas, log-probabilities, thinking) runs through the MTP verifier.
- **Ownership and memory:** the request owns the MTP context and the speculative state; both are freed
  when the request ends, including on cancellation. The Engine reserves the MTP head's key/value cells
  for the loaded context and the target's recurrent-state rollback snapshots with each turn. MTP
  requests neither take nor keep the rolling prompt cache.
- **Batching and other drafts:** GGUF MTP cannot be combined with `parallel > 1`, `selfSpeculation`
  or a `draftModel`; such a load fails validation.
- **Diagnostics:** the loaded status reports `mtpDepth`, cumulative `mtpAcceptance` and the latest
  request's `speculativeVerification` counts (rounds, proposed, accepted, rejected, target calls, MTP
  head calls, verified positions and emitted tokens) from the bridge's own counters.

Verification: GGUF model tests and the real-process test load the cached Qwen3.5 4B MTP GGUF with
depths 1–3, compare greedy output with ordinary decoding on the same build, prompt and context, record
proposed/accepted counts and measured throughput, and load a GGUF without MTP layers with `mtpDepth`
to check the ordinary-decoding fallback and its reported reason.

### Exact depths

The target verifies `[last token, candidates…]` in one batch of `depth + 1` rows. In the pinned
llama.cpp Metal backend, matrix products with Q4_K, Q5_K, Q6_K, Q2_K or Q3_K weights switch from the
one-row kernel to the small-batch `mul_mv_ext` kernel at 4 rows (`ggml-metal-ops.cpp`). Depth 3 is
therefore the first depth whose verified logits can differ from ordinary decoding, through
reduction-order rounding. Accepted tokens are still the target's own choices, and rollback is
unaffected.

- Depths 1 and 2 (`NativeGGUFSelfSpeculation.exactMTPDepths`) are the exact depths. On the measured
  K-quant model, MTP output at these depths was token-for-token identical to ordinary decoding in
  every greedy and seeded-sampled run. These 2–3 row batches still round slightly differently from
  one row: log-probabilities along the output differed by at most 8.3e-4 nats. "Exact" therefore
  means identical emitted tokens in these measurements, not bit-identical logits.
- The GGUF depth tuner sweeps only the exact depths by default. Depth 3 is measured only when the
  `tuneMTPDepth` request sets `includeInexactDepths: true`. Even then, the tuner's existing rule still
  rejects any depth whose output differed from the baseline.
- An explicit `mtpDepth` of 3 in a load or preset is a user opt-in. It may emit a different but
  equally target-verified continuation where the target's two best tokens are within that rounding,
  so it is documented as not exact.
- Weight types outside the K-quant group (F16, BF16, Q4_0, Q8_0 and others) use the small-batch kernel
  from 2 rows. Their exactness has not been measured, and the tuner's output-equality rule is their
  only gate.

### Row 1114 measurements (Apple M5 Max, `unsloth/Qwen3.5-4B-MTP-GGUF` `Qwen3.5-4B-UD-Q4_K_XL.gguf`)

The model tests in `NativeGGUFSelfSpeculationV153Row1224ModelTests` record:

- greedy output and per-token log-probabilities for two prompts at depths 1–3;
- 24 seeds at temperature 1.0, top-k 40 and top-p 0.95, plain and at each depth. With the same seed,
  the verifier draws from the request's sampler once per emitted position, as plain decoding does;
- warm greedy decode throughput for 256 tokens, as the median of three runs per mode.

The numbers are in
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1114/`. Depths 1–2 must be
identical to plain decoding. Depths 1–2 must also stay within 0.005 nats of plain decoding's log-probabilities. Depth 3 must stay
within 0.25 nats along the shared prefix, and a greedy split must fall on a near tie, where the
target's top two tokens are within 0.25 nats. The observed depth-3 maximum is 0.116 nats. The
attribution to the 4-row kernel switch rests on the depth-3 step change matching that threshold. It
is not separately proven with a kernel-level control.

The MLX head was qualified on `Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed` (revision `550153be`):
- Depth 1 serves and depth 2 is refused at load.
- Greedy output was identical to plain decoding on 3 of 3 prompts.
- Accepted plus rejected candidates equal proposed ones.
- Sampled requests run the target alone, because the head requires greedy sampling.
- On the shared GPU lane there was no measured throughput gain (0.995× wall rate including prefill).
  On the exclusive lane, decode alone (256 greedy tokens, median of 5) was 164.6 tok/s plain and
  147.7 tok/s with the head, 0.90×: the depth-1 head is slower than ordinary decoding on this Mac.

`tests/orvlet-engine-mlx-mtp-process-row1114.test.ts` covers this through the release engine process.
It asserts that every seeded sampled request on the MTP preset equals ordinary decoding of the same
seed, comparing modal outputs over repeated requests, under the revised row 504 gate ("Row 504 acceptance
gate" above). Its throughput check streams each 256-token greedy request and measures decode alone: the
completion's tokens after the first, over the time from the first to the last streamed content delta.
Prefill and time to first token are excluded. The server's `timings.predicted_per_second` and the wall
rate including prefill are recorded alongside.

### MLX verification counts

The pinned `MTPSpeculativeTokenIterator` (mlx-swift-lm `ee673d6a`) reports
`speculativeVerification` per request. Its `emittedTokenCount` is the number of tokens the generation
loop kept, so it equals the completion's `completion_tokens`. The tokens the iterator produced are
`1 + roundCount + acceptedDraftTokenCount`:

- prefill yields one target token (the Qwen3.5 hybrid target returns its last prompt position for one
  extra forward pass);
- each round yields its accepted candidates plus the target's correction or bonus token;
- a round needs at least one candidate of output budget. When only one token of the `max_tokens`
  budget is left, the iterator takes one target-only step outside any round. A `length` turn therefore
  emits `produced` or `produced + 1` tokens;
- on end of sequence, the generation loop pulls the end token and discards it, and any lookahead after
  it in the same round is never pulled. A `stop` turn therefore emits between `produced - (depth + 1)`
  and `produced - 1` tokens.

Each unseeded round proposes `depth` candidates and verifies `depth + 1` positions in one target
call. A seeded round (previous section) proposes the same `depth` candidates but stops verifying at
the first mismatch, so it verifies and calls `accepted + 1`; the produced-token identity above is
path-independent. The process test asserts these identities on its unseeded greedy runs and asserts
seeded sampled identity separately. The receipt's earlier mismatches, 152 emitted against 153 and
192 against 190, are the end-of-sequence case and the target-only final step.

### Round scheduling and measured overhead (rows 2310/2311)

Measured on `mlx-community/Qwen3.8-27B-4bit` with its `mtp.safetensors` sidecar (Apple M5 Max
128 GB, release engine, greedy essay prompt at about 1K context, thinking off), an unseeded
batched round spends almost all of its time in the verify forward itself. Per-phase averages
from an instrumented iterator (draft graph build 0.2–1 ms, verify graph build 2–5 ms,
sampling loop under 1 ms, commit graph build under 1 ms) leave two serialization points: the
draft (including the previous round's commit graph, which is still lazy at that point) only
starts on the GPU when the round's first `eval` runs, after the verify graph has been built;
and the commit's seeded first candidate for the next round only evaluates when the next
round reads its draft tokens, after the caller has drained this round's pending tokens one
by one. The patched iterator therefore calls `asyncEval` on the flattened draft tokens as
soon as they are drafted, and on the commit's seed token at the end of the round
(`patches/mlx-swift-lm-mtp-iterator-async-eval-row-2311.patch`, marker
`orvletMTPAsyncEvalRevision`). This is scheduling only: `asyncEval` starts evaluation of
graphs already built; every value, sampler draw and logit-processor notification is still
read in the same order, and the seeded-sequential path is unchanged apart from starting its
draft evaluation early. An `asyncEval` of the verify logits was also tried and measured
slower at depth 3 (about 30.6 vs 36.5 tok/s), so it is not used.

What the round costs on this checkpoint, before the scheduling change (instrumented
averages, 1K context): depth 1 about 42 ms per round (verify forward about 36 ms), depth 2
about 53 ms (verify about 43 ms), depth 3 about 66 ms (verify about 53 ms), with essay
acceptance about 0.75 / 0.55 / 0.47 per candidate. The verify forward's per-row marginal
cost (about 7–10 ms per extra row) is a property of the pinned MLX multi-row forward on this
model, not of the GDN checkpoints, the attention mask, or the fused GDN input
projection, each of which was ablated without moving the verify time; the same forward in
the Python stack on the same Mac measures about 30 / 31 / 33 / 36 ms at 1–4 rows pipelined.
Executed numbers and the same-Mac referee table are in
`docs/parity-workstreams/receipts/qwen38-mtp-20261027/`.

Two measurement corrections from the same work. The 11–12 tok/s MTP figure in the
2026-10-26 receipt (`docs/parity-workstreams/receipts/qwen38-20261026/mtp-receipt.json`) is
the seeded-sequential path in a debug test build: that request carried `seed = 42`, so by
the row 504 contract it verified one token per target forward and bought reproducibility,
not speed. Unseeded batched MTP in the release engine decoded the same checkpoint at
37.8–42.9 tok/s against 32.7 plain before this change. And the same-Mac comparison in
`docs/parity-workstreams/receipts/qwen38-compare-20261027` ran other engines with the chat
template's thinking default on while the Orvlet Engine renders thinking off unless asked;
thinking text accepts far more drafts (MTPLX reported 183/193 accepted with thinking on,
314/590 with it off, on the same prompt), so its MTPLX decode row is not like-for-like. The
referee script now requests `enable_thinking: false` from every engine.

**Long-context referee (2026-10-30, row 2297).** On the release engine, unseeded depth 3 decoded
29.8 tok/s at 16,086 prompt tokens and 20.7 tok/s at 32,361, against plain decoding at 29.5 and
28.0 in the same harness (greedy, thinking off, 128 tokens, medians of three). Depth 3 is level at
16K and a 26% loss at 32K, and its TTFT is 27%/35% higher, consistent with the known prefill cost
of priming the head from one target forward. The direction points at the four-row verify forward's
per-row cost growing with the cache; this probe did not instrument the round, so it does not
separate that from a change in long-context acceptance. oMLX's Python
Lightning MTP path with 4-bit TurboQuant KV measured 48.9/43.6 in the same harness (its log shows
depth-3 acceptance of 57-69% at 2.2-2.6 tokens/cycle). Receipt:
`docs/parity-workstreams/receipts/n1-20261030/2297/`.

### Model-test fixture discovery

Swift model tests find GGUF fixtures through `TestModelHomeFiles`. It walks the test home as a flat
folder and also every `.cache/huggingface/hub/models--*/snapshots/<revision>` folder, resolving
symlinked repositories and snapshots. Earlier, the walk skipped the hidden `.cache` folder. A hub-layout
home then made the GGUF model tests print `skipped:` and pass without loading a model. Setting
`ORVLET_ENGINE_TEST_REQUIRE_MODELS=1` turns a missing fixture into a test failure.

## Combined GGUF performance settings

Target-native MTP uses the same GGUF load owner and preserves the selected GPU layer count,
CPU threads, memory mapping and locking. The same-model fast path requires both the performance
profile and MTP layer residency to match. Progress callbacks report loading and honour cancellation.
All speculative paths retain their existing Harmony, tool constraint and memory admission gates.

## Integration status 2026-10-18 (MLX 0.32.3)

The row 504/523/603 work is cherry-picked onto MLX 0.32.3 (work/mtp-integrate):
all patch chains verify bit-exactly against pristine 3.32.3 (the four MTP target files are
byte-identical across revisions), the engine builds, and EngineMTPAdapterTestsRow523 passes.
`NativeMTPHybridRewindRow504Tests`'s
`seededSampledRequestsDrawTheTargetSamplerOncePerEmittedToken` failed on 0.32.3 (6 of 9
seed/depth cases diverged from the serial sampled reference) while every greedy exactness test
passed and the same suite passed on 0.31.6 (branch receipt rb-swifttests.log).

Root cause (measured 2026-10-18, `MLXDenseSmallMProbeRow504Tests`, M5 Max): dense matmul
rows are bit-identical for M = 1...4 in bfloat16 (0 mismatches across all 42 fixture
shape/form/M combinations), but the float32 route is not M-invariant — every element
differed (~1e-3 absolute), consistent with a reduced-precision GEMM path for M >= 2 versus
the M = 1 route. The tiny fixture ran float32 (random init, no dtype cast), so the batched
verify pass rounded logits enough to flip categorical draws; shipped checkpoints run
bfloat16, where the verify pass is row-exact. The fixture now casts its model and heads to
bfloat16, the dtype the exactness contract ships in, and the full suite (7 tests, greedy and
seeded-sampled) passes on 0.32.3. No kernel-route patch is needed; the quantized parity
patch (`mlx-swift-quantized-kernel-parity-rows-1120-1280`) is byte-identical on this branch
and main.
### Multi-row attention on the pinned MLX (blocking fix, 2026-10-29)

After the MLX 0.32.4 pin bump, every MTP request with a prompt of 1024 tokens or more aborted
the engine while the target's first (unchunked) prompt forward compiled its head-dim-256
attention kernel: the runtime JIT built the NAX head-dim-split kernel from a declaration that
passes a separate `BV` the template does not take, so `newLibrary` failed with "reference to
overloaded function could not be resolved" and MLX raised "Unable to build metal library from
source". The precompiled `default.metallib` does not contain that kernel, so the JIT path was
the only one available. `mlx-swift-dsplit-jit-instantiation-row-2311.patch` emits the split
kernel's own argument list; attention math is unchanged. This is a hashed patch on the same
pinned revision, not a pin change. Plain decoding was unaffected because its prompt prefill is
chunked below the threshold that selects this kernel.

### Gated DeltaNet verify snapshots (row 2311 follow-up, 2026-10-29)

The hybrid Qwen target captures one recurrent checkpoint per verified candidate position so a
rejection rewinds to the accepted prefix in place (row 504). Before this change the capture
split the Gated DeltaNet recurrence into `depth + 1` separate `gatedDeltaUpdate` calls, one per
input row: every call launched the fused Metal kernel again and read and wrote the whole
recurrent state (48 layers × 3.1 MB fp32 per row at the Qwen3.8-27B shapes).

The fused kernel now writes those prefix states itself. `gatedDeltaUpdate` takes
`snapshots: Int` (0…depth) and the kernel emits `[NSnap, B, Hv, Dv, Dk]` states, one after each
of its first `NSnap` time steps. The recurrence, its operation order and its dtype are
unchanged: the same per-step multiply, Kahan-compensated `kv_mem`, delta update and output, so a
snapshot is bit-identical to the state the split form produced after the same token. Callers that
need a prefix state and cannot use the kernel (the ops fallback used by training, or a key head
dim the kernel cannot tile) keep the split form; `gatedDeltaUpdate` returns `nil` snapshots there
and `Qwen35` splits. The checkpoint list, its order (prefix 1…n), the conv-window slices and
`MambaCache.saveSpeculativeCheckpoints` are unchanged, so `rewindSpeculativePromptCache` and
`finalizeGeneration` behave exactly as before.

Cost measured on this Mac (48-layer Gated DeltaNet chain, same shapes, one `eval`, median of 15):

| verify rows | one kernel | split per row |
|---|---|---|
| 1 | 2.33 ms | 2.08 ms |
| 2 | 2.39 ms | 4.08 ms |
| 3 | 2.66 ms | 6.20 ms |
| 4 | 3.04 ms | 7.47 ms |

A depth-3 round therefore stops paying about 4.4 ms per verify for the checkpoint split. The
kernel change is a hashed patch (`mlx-swift-lm-gdn-verify-snapshots-row-2311.patch`, upgrade steps
in `mlx-swift-lm-qwen35-hybrid-rewind-row-504.json` and
`mlx-swift-lm-vlm-feature-cache-qwen35-v153-row-1041.json`), with `gatedDeltaUpdate`'s
`snapshots` parameter as the compile-time marker.

Acceptance: `NativeMTPHybridRewindRow504Tests` and `NativeMTPSeededSequentialRow504Tests` keep
token-for-token identity with ordinary decoding at depths 1–3, including scripted
accept-all/accept-none/mixed heads and output budgets that end inside a round; the real-checkpoint
suite keeps greedy identity; the referee table in
`docs/parity-workstreams/receipts/qwen38-perf-20261029/` records the measured round and decode
rates. Limits: the snapshot writes cost one extra state store per candidate (about 3 MB per
layer); only the fused kernel path emits them; the ops fallback and any target whose key head dim
is not a multiple of 32 keep the split form.
### Cost-aware round depth (row 2310, 2026-10-29)

Each MTP round presents `depth + 1` target positions in one batch, so the depth is chosen
before the round starts, not trimmed mid-round. `MTPRoundDepthPolicy` (in
`MTPSpeculativeTokenIterator.swift`) keeps an acceptance EWMA per candidate position and one
measured round duration, then picks the depth that maximises expected accepted tokens per
millisecond:

`score(d) = (1 + Σ_{i≤d} Π_{j≤i} p_j) / t(d)`, with `t(d) = base + (d + 1)·rowCost + d·draftCost`.

`base` is re-derived from the first measured round (`measured − its own extra costs`), so the
policy calibrates to the loaded checkpoint instead of a table. Defaults for this class of Mac:
`rowCost = 5.5 ms` (the measured marginal verify row on Qwen3.8-27B), `draftCost = 1.5 ms`,
priors `0.92 / 0.64 / 0.32`. The first four rounds and every 32nd round keep the widest
configured depth, so a shallow estimate cannot lock in before it has measured the wider rounds.
The policy never widens past the request's configured `mtpDepth` (itself bounded by the loaded
head's `maximumBlockSize`), never narrows below 1, never drafts past the remaining output
budget, and drafts nothing on the seeded-sequential path, whose verification cost is one forward
per emitted token and is unrelated to this model.

Behaviour at the measured Qwen3.8-27B acceptance (`0.75 / 0.55 / 0.47` at 1K): expected tokens
are `1.75 / 2.16 / 2.41` and expected round times `43 / 50 / 57 ms`, so the policy settles on
depth 2; at 16K (`0.60 / 0.45 / 0.35`) it also settles on depth 2 and would drop to depth 1
only when the second candidate's expected acceptance falls below the cost gate. The engine
passes the row's own constants and logs accepted/proposed per request as before, so the average
candidates per round (`proposed / rounds`) reports the effective depth.

Limits: the acceptance EWMAs are per request (a fresh request starts from the priors); the
round timing includes host bookkeeping by design; a request shorter than the four-round warmup
always uses the configured depth.

### Target log-probabilities and stateful processors (row 1724)

An unstreamed request that asks for `logprobs` runs through the same verifier and reports the
target's own scores. The request's `NativeTokenProcessor` is the last logit processor in the round,
so it records the log-softmax of every verify row before the round decides what to accept, and the
completion carries one record per emitted token. A candidate's score is the target row that judged
it, never the head's proposal; a rejected candidate leaves no record.

A request that carries a stateful sampling processor (`repetition_penalty`, `presence_penalty` or
`frequency_penalty`, any value other than zero) is not drafted. The head proposes without that
processor, so a round would spend verify rows on candidates the target's processor rejects, and the
draft would silently become a different decoder than the plain path. The request is served by
ordinary target decoding; its status reports no speculative counts. This is a routing rule, not a
change to the verification arithmetic.

Limits:

- A streaming `logprobs` request stays on the plain path. The pinned stream carries whole text
  chunks, not the per-token boundary the records are attached to, so MTP does not claim per-token
  streaming scores. The non-streaming request is supported.
- Log-probabilities are recorded before the response-format mask, as on the plain path
  (specs/orvlet-engine-structured-output.md), so a constrained MTP answer reports the target's
  unconstrained scores.
- The draft-head score is never reported as a target log-probability, and no record is fabricated
  for token positions the verifier did not sample.

## Concurrent MTP verification (rows 2020, 2126, 2133, 2298)

Several requests may run on one loaded target. Each stream keeps its own MTP head state, draft
block, target cache, sampler and output path; only the target's verify forward is shared. A
stream's tokens are still produced by its own iterator, so acceptance, sampling draws, output
ordering, tool parsing and stop handling do not change.

**Admission.** An MLX load with `parallel` 2–8 and `mtpDepth` 1–3 is admitted when every layer is
one plain full-attention cache or one recurrent (`MambaCache`) cache and the head is
target-native with its own draft cache (`requiresSharedTargetKV == false`; no external assistant
and no EAGLE-3 feature-layer head). Full-attention targets use the existing row-local
qualification; a Qwen3.5/3.8 hybrid target is admitted by type and by the per-row parity tests
below. An unqualified cache topology, a shared-KV head or a draft/adapter combination is refused
at load, never silently served without batching. The load also keeps the existing full-precision
text-cache and no-adapter conditions.

**Shared round.** The temporary batch view (`MLXDecodeBatchModel`) is the model each iterator
sees. A verify call carries one row and `depth + 1` tokens. Calls that arrive within the round
window and carry the same token count join one base-model forward. The window is 6 ms for a lone
stream, 8 ms per recently seen peer up to 40 ms, so eight staggered streams still meet; all active
rows present returns immediately.

- an attention layer presents one `KVCacheSimple` per row through a row view: each row appends its
  own keys and values, attends over its own entries with its own RoPE offsets, and uses an explicit
  causal mask for its verified tokens;
- a recurrent layer stacks the rows' conv/recurrent states on the batch axis into one
  `MambaCache`, runs the recurrence once for every row, then splits the new states and the
  per-prefix speculative checkpoints back into the same row caches;
- the model's returned hidden states are split per row and installed as that row's
  `mtpLastHiddenStatesKey`; the model-wide shared-KV snapshot is dropped because every row's own
  caches are authoritative.

A call whose caches cannot join (a cache type outside the two above, or a row whose recurrent
state is not yet initialized) runs in its own forward; every call in the batch still receives its
output, so a fallback can only cost sharing, never block a stream. A different verified-token
count waits for its own forward. While a request runs through the batch view the adaptive
cost-aware round depth is pinned to the configured depth, because a shared forward needs one token
count for every row; the configured depth remains the ceiling and the per-request accepted/proposed
telemetry is unchanged. Prompt prefill remains per request and exclusive; only decode verify
rounds are shared.

**Exactness.** The contract is token identity with the same request decoded alone: one request at
a time on the same loaded profile, same head and depth. The evidence is the synthetic row-local
and recurrent probes in `MLXRowBatchDecodeVerifyRow2020Tests` (multi-token blocks over unequal
prefixes, concurrent verify calls, stacked recurrent states, checkpoint prefix preservation) and
the real-weight referee (`scripts/orvlet-engine-concurrent-referee.mjs`), whose sequential arm is
that solo reference. The referee also keeps an independent one-slot engine arm; it matches at one
and two streams, and may differ at wider loads because that engine's MTP prompt prefill is one
unchunked forward while a parallel load chunks it (a load-profile arithmetic difference, not
cross-stream interference). Near-tie logit flips are not hidden: a stream that diverges from the
same-profile solo run fails the referee and is reported as such.

**Status.** `EngineBatchingStatus` reports `sharedVerifySteps`, `verifyRows` and
`peakVerifyRows` next to the decode counters; the engine logs one counts-only `mtp batch` line per
request. No prompt text, model input or private data is logged.

**Limits.** Every stream alone still pays the short round window before its verify (6 ms) and a
stream whose partner finished pays the current window until the finished row leaves the barrier
after 0.5 s. Prefill is
not shared, so a burst of long prompts serializes its prompt work. The shared forward needs equal
verified widths, so a request near its output limit (fewer remaining tokens than the configured
depth) verifies alone in its last round. A target whose forward couples rows, or a cache topology
other than plain attention plus recurrent state, is refused rather than approximated.

### Concurrent measurement record (2026-10-30)

Real weights: `Youssofal--Qwen3.5-4B-MTPLX-Optimized-Speed`, MTP depth 2, greedy, thinking off,
111-token prompts, 48 output tokens, release engine. `node
scripts/orvlet-engine-concurrent-referee.mjs --streams N --mtp-depth 2 --max-tokens 48
--prompt-tokens 60`:

| streams | concurrent | one at a time | ratio | shared verify (last request) | worst first token |
|---|---|---|---|---|---|
| 1 | 147.94 tok/s | 146.34 | 1.01 | — | 45 ms |
| 2 | 113.07 | 96.93 | 1.17 | 21 steps, peak 2 | 396 ms |
| 3 (+64 tokens) | 111.73 | 108.47 | 1.03 | 27 steps, peak 3 | 633 ms |
| 4 | 111.92 | 97.78 | 1.14 | 22 steps, peak 4 | 817 ms |
| 8 | 110.07 | 97.71 | 1.13 | 27 steps, peak 8 | 1824 ms |

Every concurrent stream's text equals its same-profile solo run at 1, 2, 4 and 8 streams. The
throughput gains are below the 15% and 1.8x thresholds of rows 2126/2133 on this dense 4-bit 4B:
the row-exact projection keeps each row's dot-product work inside one threadgroup (weights are
read once, arithmetic is per row), and the target is latency-bound at these widths, so a
four-row verify costs about four single-row verifies. The shared-round mechanism, exactness and
first-token bound are met; the throughput rows stay Partial. The local 27B is a vision checkpoint
and refuses a parallel text load, and the row-2298 35B-A3B checkpoint is not on disk; both are
recorded in the receipts. Full commands, logs and verdicts:
`docs/parity-workstreams/receipts/k7-20261030/<row>/README.md`.

### Prepared next round (rows 2231, 2273)

A round's draft used to be built only after the caller had drained the previous round's pending
tokens: `next()` returned the last pending id, the caller decoded and streamed it, and only then did
the next `speculateRound` build the head graph and queue it. The prepared-round change builds and
queues that draft at the **end of the round that produced its inputs**, before the caller reads any
pending token, so the head (and the previous round's commit graph under it) runs on the GPU while
the caller's detokenizer and snapshot path run on the CPU.

Mechanism (`MTPPreparedRound` in the pinned iterator, marker `orvletMTPPreparedRoundRevision`):

- After a round commits its drafter state and sets `y` to the emitted final token, the iterator
  plans the next round from the state that round will start with: the post-drain output budget
  (`maxTokens - tokenCount - unread pending`), the depth policy's next choice, the target hidden at
  the slot that predicts the next bonus, the shared-K/V snapshot, and the prompt-copy source or
  head. It returns the same draft tokens the next round would have produced.
- The draft is queued with `asyncEval` immediately, and the prepared value is consumed by the next
  `speculateRound` when the pending buffer runs out. A prepared round that is never consumed (stop
  sequence, cancellation, output limit) is dropped with the stream.
- Only draft-side state moves earlier. The target cache is not staged, no recurrent checkpoint is
  discarded and no verify graph is built until the round actually starts, so
  `finalizeGeneration` still rewinds committed lookahead exactly as before (attention trim plus
  the pre-round GatedDeltaNet checkpoint). Seeded rounds prepare their draft the same way; their
  verify is unchanged (one target forward per emitted token).
- The first round's draft is prepared at the end of prefill, so the prefill hand-off overlaps it.
- `MTPRoundProfile` gains a `prepare` phase; `draftBlock`/`draft` keep their meaning. The
  between-round `gap` now measures only the caller's drain.

Acceptance and measurements are recorded in `docs/parity-workstreams/receipts/m1b-20261030/2231/`
and `.../2273/`. The gate is a same-build A/B on Qwen3.8-27B-4bit with its MTP sidecar, greedy,
thinking off: the prepared-round build must decode at least 5% faster than `ORVLET_MTP_PREPARE=0`
(the same build with preparation disabled) at an identical token sequence, and the per-cycle wall
time must be within 5% of the sum of its measured GPU phases.

Limits: a stream that stops inside a round's pending tokens pays for one prepared draft that is
never verified (draft work only, no target forward). Shared-batch loads keep their configured depth;
the preparation follows the same rule. The prepared draft holds lazy arrays from the commit for at
most one drain; it is not persisted or reused across requests.

**Measured outcome (2026-10-30, Qwen3.8-27B-4bit, depth 3, 4K):** the prepared cycle is exact but
does not raise decode by the 5% this section's gate asks for (46.50 ms vs 46.20 ms per round); the
engine's drain gap is 0.0 ms and the draft build is 0.1 ms, so there is no host serialization to
overlap in the engine loop. The section stays as the specification of the mechanism, the patch
stays exact (`NativeMTPHybridRewindRow504Tests` + `NativeMTPSeededSequentialRow504Tests` 13/13) and
`ORVLET_MTP_PREPARE=0` restores the old schedule; row 2231 is Partial and the app-side drain
(Local Host IPC/detokenization) is the remaining measurement.

### Reduced draft vocabulary (row 2240)

For a Qwen3.5-4B-class head (`hiddenSize <= 2560`), the draft head scores a reduced set of output
rows instead of the whole vocabulary: the static block is token ids `0 ..< min(32768, vocabulary)`
(byte-level BPE ids are roughly merge/frequency order), and ids above it that already appear in the
stream are appended in order of first appearance, capped at 8192 rows. The per-stream list lives in
`MTPDrafterState.draftConversationIDs`; the commit path adds accepted candidates and the target's
final token, and `prepareDrafterState` seeds it with the prompt. `ORVLET_MTP_DRAFT_VOCAB=full`
disables the reduction, `=N` sets the static row count, and `=0` is the same as `full`. Larger dense
heads (hidden 5120 and above) keep the full vocabulary: there the output layer is a small share of a
draft step and the reduced set mostly costs acceptance.

The candidate is the argmax of the target's output layer over that subset, mapped back to a real
token id (`mtpDraftToken` in `QwenMTP.swift`). The target verifies every candidate as before, so the
emitted token sequence does not depend on the subset; only proposal acceptance does. The
implementation reads the full output layer and gathers the subset's scores, so this changes
proposals, not the head's matmul cost. Special/added tokens above the static block are proposable
only once they occur in the stream (the library head has no tokenizer); that is the documented
limit of the static block.

#### Selected-weight projection experiment (2026-11-18)

The frozen row2240 experiment gathered output-weight rows before projection, then tried immutable
per-block reuse and contiguous static-prefix views with a scattered conversation tail. Native
correctness and seeded-token checks passed, including float32/bfloat16 scores, but the controlled
three-step synthetic head comparison lost: median full-head projection was 3.007 ms and selected
projection 6.688 ms. The candidate is retained in
`docs/parity-workstreams/receipts/row2240-selected-head-20261118/`; it was not adopted. Production
continues full-head scoring followed by subset gathering. This head-only result proves neither a
full-model speed gain nor increased coding acceptance. The prior exact 4B checkpoint was absent
at its recorded local path; the original real-coding criterion remains open.

### Prompt reuse for speculative turns (rows 2219, 2978) — status: implemented

Required contract: a second turn of an MLX MTP conversation that adds one short message reports at
least 95% of its prompt tokens as cached and returns the same reply as a cold run of that prompt.
The drafter state that belongs to the retained prefix (the target hidden rows it was primed from,
and optionally its private cache) is retained with the prompt cache; only the new suffix is
prefilled by the target.

Implemented (row 2978, receipt `docs/parity-workstreams/receipts/muse-2978/`) without changing the
iterator: the prompt boundary is the iterator's main model on the chain route. It forwards the
prompt (or only the appended suffix of a kept prompt) on the fixed schedule with hidden-state
emission on, assembles the whole prompt's hidden rows (retained prefix rows plus this turn's) for
`prepareDrafterState`, and records the recurrent checkpoints. A completed turn stages the
prompt-end cache with its checkpoints and hidden rows under the plain route's reuse key, so plain
and MTP turns of one conversation share the entry; a plain turn with an MTP head resident also
captures hidden rows. The head resolves the target embedding and output head through
`OrvletMTPQwenTargetSource` (MLX patch, row 2978) instead of a concrete target cast, and the
boundary forwards the wrapped model's native rewind depth. Scope: the chain route on qualified
hybrid targets; shared verify rounds, the draft-tree route, raw prompts and one-shot requests run
cold, and an identical prompt runs cold on this route (the plain route replays it). A resumed
turn restores the latest checkpoint at or before the shared chunk-edge prefix, so the reported
reuse is the checkpoint position (at 32K agent prompts at least 95%; less on short prompts), and
its greedy reply is byte-identical to a cold MTP run of the same prompt on this path — measured,
not assumed: resuming at the kept prompt's end instead was measured to diverge (receipt
`muse-2978`), because the suffix then forwards in shapes the cold schedule never produces.
Retention is bounded by `NativeMTPPromptReusePlan`'s lease (hidden rows cost
`hidden × promptTokens × dtype` bytes); over the cap the entry is kept without hidden rows and an
MTP turn runs cold while a plain turn still reuses.

**Decision layer (w8).** `NativeMTPPromptReusePlan` (`NativeMTPPromptReusePlan.swift`) implements the
part that needs no model: it refuses a kept prefix that is not a token prefix of this prompt, reports
the suffix range, prices the retained hidden rows at `hidden × elementBytes` per token, shortens the
prefix to a lease without ever skipping tokens, and evaluates the row's gate
(`NativeMTPPromptReuseEvidence`: ≥95% cached prompt tokens and a non-empty reply identical to the cold
run). A plan below 95% is still executable, but it cannot claim the gate. This is decision and
accounting code; steps 1–3 above, the iterator's suffix-only prefill and hidden-row concatenation, and
a measured warm/cold turn are still missing.


## Plain-schedule prompt forwards (row 2311)

Contract: for one load configuration, a greedy unseeded MTP reply is the plain reply of the same
request, bit for bit: the target cache at the prompt's end, every logits row a token is sampled
from, and the text. "Plain" is the same folder loaded without `mtpDepth`, serving the same request.

The verify rounds can only meet that when they start from plain decoding's cache, and on a hybrid
(Gated-DeltaNet) target the cache depends on how the prompt is cut into forwards: mlx core's fused
recurrence runs a sequential kernel up to eight steps and a chunked one past it, so one forward
over the whole prompt and the same prompt in chunks plus a final one-token step leave different
recurrent states, and every attention layer above them differs too (row 2166 measured 0 of 48
recurrent and 0 of 16 attention layers equal on Qwen3.8-27B). Before this section the MTP route
forwarded the prompt in one unchunked forward, because the head needs one hidden row per prompt
token, while plain decoding chunked it.

**Rule.** The MTP route forwards the prompt in exactly the pieces plain decoding uses, and reads
the hidden rows from those same forwards:

- **Text loads** (`Qwen35TextModel`, `Qwen35Model`; also the paired text container of a vision
  load): the prompt boundary is always the iterator's main model, with `emitHidden` on, whether or
  not the turn keeps its prompt. One-shot turns, raw prompts and loads with prompt reuse off used to
  skip the boundary and take the unchunked forward; they now take the plain schedule
  (`NativePromptSchedule.forModel`, cut evenly on a cold miss) too. Only a kept prompt needs the
  recurrent recorder, so the boundary no longer depends on it.
- **The prefill chunk.** `MLXEngine` binds `EnginePrefillChunk` around the MTP route with the chunk
  a plain turn of that request would use (the admission's selected chunk, else the load's), and
  names the same chunk in the reuse key. Before, the MTP route ran with no chunk bound and planned
  its schedule on the runtime default, so plain and MTP turns of one load could plan different
  schedules.
- **An emitting forward that takes no checkpoint is the plain forward**
  (`patches/mlx-swift-lm-qwen35-mtp-plain-forward-row-2311.patch`). The text model used to send
  every emitting forward down its general path, so the final one-token prompt forward (and every
  one-token MTP step: a plain round, the seeded-sequential verify, passthrough) skipped the
  compiled decode step plain decoding runs. Checkpoints are only taken for `0 < n < rows`; without
  one, the emitting forward now calls the same function as a non-emitting forward and returns its
  normalized hidden rows, so prompt forwards are plain's by construction, not by measurement.
- **Vision loads** (`MLXVLM` `Qwen35`, the route a vision load serves when no paired text container
  exists, for example with prompt reuse off): the model chunks in its own `prepare`. With the emit
  flag set it now runs the same windows and returns the hidden rows of every window
  (`patches/mlx-swift-lm-vlm-qwen35-mtp-chunked-prefill-row-2311.patch`), and declares
  `OrvletMTPPromptHiddenOnAnySchedule`.
- **The iterator** keeps the request's prefill parameters for a target that declares
  `OrvletMTPPromptHiddenOnAnySchedule` (`patches/mlx-swift-lm-mtp-plain-schedule-prefill-row-2311.patch`,
  marker `orvletMTPPlainSchedulePrefillRevision`). Any other target keeps the single unchunked
  forward, as before.

Not changed: plain decoding's own forwards, shared verify rounds (`MLXDecodeBatchModel`, which keep
their batched schedule), the draft-tree route, and the verify rounds themselves. A verify block's
rows are plain decoding's rows by the measured kernel equalities of
`specs/orvlet-engine-hybrid-row-exact-verify-row-2225.md` (attention rows up to five on the 27B,
the exact speculative recurrence for prefix states), not by construction.

**Probe.** `NativeRouteIdentityProbe` (measurement only; nothing is recorded unless a test installs
one) lets a route report one SHA-256 per cache layer at the prompt's end and one SHA-256 per logits
row it sampled from. `NativeMTPPlainIdentityRow2311Tests` loads one folder plain and with
`mtpDepth` through `EngineModelHost`, runs the referee's prompt at each context with prompt reuse
off and on, and requires: plain repeats itself, MTP repeats itself, and MTP equals plain in every
layer digest, every logits-row digest and the text. Argmax agreement is never the criterion.
`NativeMTPPlainScheduleRow2311Tests` holds the same contract on a tiny bf16 hybrid without weights.

### TurboQuant stays refused with native MTP (row 2297, measured 2026-11-10)

`kvCacheMode: turbo-quant-balanced` with `mtpDepth` is still refused at load, and the reason is
now measured, not assumed:

- The pinned TurboQuant cache has two attention routes. One row runs its fused flash kernel over
  the compressed entries; several rows run a separated path (scores, mask, softmax, weighted value
  sum) that rounds differently, and the cache stays in its raw prefill phase until the first one-row
  call. A verify block of two to four rows would never run the kernel plain decoding runs.
- A row-at-a-time verify (each row appended and attended through the one-row route, the calls
  plain decoding makes) was built and tested. At the cache it is exact: ten of ten trimmed-round
  patterns equal one-token calls on a TurboQuant cache and on an affine-quantized one.
- On Qwen3.8-27B-4bit the baseline the contract needs does not exist: **plain decoding on a
  TurboQuant load does not repeat itself** (measured with the attempt build, which loads this
  vision checkpoint text-only for the mode; the tree still refuses the mode for a vision
  checkpoint). Two identical cold requests on one loaded model share
  the prefill row and differ from the first compressed step (top logits 22.875 against 22.625 at
  1K, 21.125 against 21.25 at 4K; texts differ from token 1 and token 49). An MTP reply cannot be
  proven equal to a reply that is not reproducible.

Lifting the refusal therefore waits on a reproducible TurboQuant decode, which is a defect of the
plain route (owner: the TurboQuant cache row, 603), not of the verifier. The attempt, its patches
and the measurements are kept as a receipt, not in the tree:
`docs/parity-workstreams/receipts/row2297-20261110-fable-mtp/turboquant-attempt/`.

## Plain fallback at long context (row 1723)

MTP and EAGLE-3 prime their draft state over every prompt position, and long-context decode gains
shrink as KV bandwidth grows (receipt `g1-20261030/1723`: total prose latency -12% at 1K, -1% at 4K,
+17% on the 27B and +15% on the 4B at ~22K prompt tokens prior to Row 2311 chunked plain-schedule
prefill). `NativeMTPGeneration.accepts(_:mtp:)` refuses drafting when the estimated prompt
(UTF-8 bytes / 4) exceeds the chip-aware prompt ceiling: `8192` tokens (`plainFallbackPromptTokens`)
on M1–M4 / unknown chips and `32768` tokens (`m5PlusPlainFallbackPromptTokens`) on Apple M5/M6
Silicon (`ChipProfile.generation >= 5`), where Row 2311 chunked plain-schedule prefill and GPU
neural accelerators keep 16K-context MTP profitable while `NativeDraftSpeedGate` still guards
against losing workloads. `ORVLET_MTP_MAX_PROMPT_TOKENS` moves the limit on any chip; `0` disables
it.

### Measured per-request speed gate (row 1723, updated 2026-11-16)

Alongside the long-context prompt bound and Row 2766's per-context strategy bandit (which owns
routing when active on cold turns), `NativeDraftSpeedGate` (pure decision plus lock-guarded
`NativeDraftSpeedGateRegistry` in `NativeDraftSpeedGate.swift`) gates static/warm-prefix admission
per request, per loaded model identity and per drafting source (`mtp` for native/assistant MTP
heads, `eagle` for EAGLE-3 speculators, and `dflash` for DFlash 2 block drafters):

- Every completed generation on that model records one sample: a drafted
  sample carries output tokens, end-to-end milliseconds, and the source's
  proposed/accepted draft-token counters for that request; a plain sample
  (no draft source served while that source is resident) carries output
  tokens and end-to-end milliseconds. Samples under 16 output tokens are
  ignored as noise.
- Calibration measures both arms on the live workload: while `draftedSamples < 2`,
  drafting is allowed so two drafted samples are recorded; while
  `draftedSamples >= 2 && plainSamples < 2`, `allowsDrafting` returns `false`
  as a baseline probe (without incrementing `refusedRequests`) so two plain
  samples are recorded even when every incoming request is short prose.
- Once at least 2 drafted and 2 plain samples exist (`hasMeasuredEvidence`),
  drafting is allowed only when the drafted samples' aggregate output tokens
  per second strictly exceed the plain samples'. A denied source increments
  `refusedRequests` and is re-probed on every 8th denied request, so a
  workload shift to high-acceptance code/JSON can turn drafting back on.
- `ORVLET_DRAFT_SPEED_GATE=0` disables the gate (drafting always allowed,
  subject to the other admission rules); `ORVLET_DFLASH_FORCE_ENABLE=1`
  keeps its diagnostic override unless `ORVLET_DRAFT_SPEED_GATE=1` explicitly
  opts the gate in. Counters are per engine process, per model identity and
  per source (`mtp`, `eagle`, `dflash`); they never persist and never cross
  models.

Acceptance: Swift tests (`NativeDraftSpeedGateRow1723Tests`,
`NativeMTPPlainFallbackRow1723Tests`) cover the pure decision (2-drafted +
2-plain calibration phase, win, loss, 8th-request re-probe cadence,
per-model and per-source `mtp`/`eagle`/`dflash` isolation, noise floor, kill
switch) and the long-context bound; release-engine real-weight runs
(`tests/fixtures/engine-mtp-long-prompt.row1723.mjs` and
`tests/fixtures/engine-draft-speed-gate.row1723.mjs`) verify greedy token
identity (SHA-256) and end-to-end speed gating across winning short-prompt MTP
(`Qwen3.8-27B-4bit` keeping MTP on), 16K long-context MTP
(`Qwen3.6-35B-A3B-4bit-mtp` skipping MTP pre-gate and turning MTP off under the
measured gate), calibrated EAGLE-3 (`Qwen3-8B-4bit` + `RedHatAI` speculator),
and prose DFlash 2 (`Qwen3.8-27B-4bit` + `Qwen3.8-27B-DFlash2`).


## Executed: Qwen3.5 4B parallel head (row 2552, 2026-11-02)

Row 2552 asks for a Qwen3.5 build with a parallel head that decodes more than one token per step and
whose greedy output matches single-token decoding. The path above already implements it; this run is
the real Qwen3.5 evidence, which only Qwen3.8-27B had before.

Fixture: `Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed` (read-only): `qwen3_5` 4-bit trunk
(`language_model.model.*`, group 64), `mtp.safetensors` sidecar (86 MB, prequantized int4 group 64,
`mtplx_mtp_quantization.prequantized = true`), `mtp_num_hidden_layers: 1`.

```
lane.sh gpu w86 -- timeout 2400 node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --skip-build \
  --filter Qwen35ParallelHeadRow2552
```

Two prompts, greedy, `presencePenalty = 0`, seed 7, 96 tokens, once with `mtpDepth = 3` and once plain:

| arm | tokens | rounds | tokens/round | accepted/proposed | acceptance | greedy text |
| --- | --- | --- | --- | --- | --- | --- |
| depth 3 | 96 | 36 | 2.67 | 59/76 | 0.78 | reference |
| depth 3 | 96 | 41 | 2.34 | 54/86 | 0.70 | reference |
| plain | 96 | — | 1 | — | — | identical |

The plain arm reported no `mtpDepth` and no acceptance counters; both texts are byte-identical to
the parallel arm. Speed is not claimed by the row and is not favourable on this pack at this size
(2.4–2.6 s vs 1.2–1.7 s for 96 tokens on this Mac): the head is correct, not faster here.

Receipt: `docs/parity-workstreams/receipts/w86-20261030/2552/run.json` (raw engine log was not saved
before the machine-safety pause; the test's pass/fail is on the committed suite).

Not run: other Qwen3.5 parallel-head builds; a sampled (temperature > 0) identity gate; depths 1 and
2 on this pack (only depth 3 was executed).
