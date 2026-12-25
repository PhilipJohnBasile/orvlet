# Native engine performance qualification

The user's October 3 direction requires the Orvlet MLX engine to be fast and
competitive with MTPLX, oMLX and Unsloth. Research is recorded in
`docs/parity-workstreams/research-20261003/`. This contract defines evidence
required for a performance claim; it does not claim a completed comparison,
change dependencies, download models or increase resource limits.

## Ownership and execution

The existing native Swift engine model host owns inference admission, model
residency, generation, prompt state and cancellation. Main retains process and
window ownership; Local Host retains task/workspace state and CommandInbox tool
admission. A benchmark invokes those existing paths and writes disposable
receipts. It creates no second model scheduler or accepted-state store. Keep
native Swift inference; Python implementations are external comparators.

One approved Mac GPU lane runs one engine at a time. Use the existing memory
approvals, governor budget and Metal working-set limit, taking the lowest
applicable ceiling. The row 1391 lane retains its approved 56 GiB ceiling. Refusal
and unsupported-model cells are recorded; they never trigger a larger limit,
model download, different quantization or hidden fallback. Preserve the user's
profile, models and data. Each process has a positively identified owner and
natural shutdown evidence; uncertainty remains a failed execution gate.

## Matched workload

Pin hardware, OS/SDK, power/thermal conditions, engine commit, compiler and
dependency revisions. Pin target weights, quantization/group size, tokenizer,
chat template, prompt bytes/token IDs, context/output limits, sampling and seed.
Pin draft weights and precision separately when speculation is enabled. Record
KV precision and cache policy; an INT8-KV result cannot silently stand for an
unquantized-cache comparison. Weight loading, context restoration and already
resident inference are separate timing phases.

Use a fixed public or owned corpus: short coding, repository reasoning,
multi-turn edit/tool tasks, constrained JSON and long context. Measure 1K/4K/16K/
32K/64K input bands only where the same artifact and approved budget support
them. Include cold prefix, fully warm prefix, partial prefix and restored-after-
restart cases; each cell states what was cached. Test concurrency 1/2/4 and a
long prompt arriving during existing streamed answers. Record unsupported cells
without claiming parity. A few tiny-model smoke requests cannot satisfy the
representative coding benchmark.

Run at least five successful repeats per supported cell, alternating engine
order to reduce thermal/order bias. Retain all raw samples and failures; do not
choose only the fastest trial. Report median and tail client TTFT, prefill tokens
per second, per-request decode tokens per second, aggregate throughput,
inter-token latency, completion wall time, resident/active/cache/peak bytes,
swap/pressure observations, prefix reuse and speculative acceptance. Distinguish
all-requests-ready decode measurements from natural arrivals including prefill.

## Correctness and refusal

For each engine, compare speculative/optimized execution with that engine's
serial reference using identical weights, settings and runtime math. Test exact
greedy target tokens, candidate rejection, cache state, warm/cold/restarted
prefixes, hybrid recurrent state and concurrent requests. Cross-engine floating
point paths need not emit identical sampled text; independently score the fixed
tasks and preserve the same quality criteria and schema/tool semantics.

Cancellation must stop prefill and decode, release the admitted request's memory
and preserve unrelated requests. Test malformed and unsupported inputs, context
overflow, exhausted budget, draft mismatch and stale request/owner identity. No
NaN output, omitted input, silently changed precision, lost tool approval,
corrupted cache or successful partial result is allowed. Native/API success and
live desktop acceptance remain separate gates.

## Comparison and release claim

The first named comparison pins MTPLX 2.12.2 and oMLX 0.7.0; any later release gets
a separate observation. Unsloth 0.1.902-beta is a beta comparator. Its Apple-
Silicon inference lane is distinct from CUDA/Triton fine-tuning and VRAM claims.
Training qualification separately measures objective/dataset correctness,
wall time, memory and held-out model quality on supported hardware.

The release report must show reproducible supported coverage, failures and
quality results beside speed. A claim names the workloads and hardware where
Orvlet improves and discloses regressions. Claiming it is broadly better requires
passing representative quality, latency, throughput and memory gates against
the current named engines; a vendor chart or one fastest token rate is
insufficient. Row 499's built-in benchmark and rows 525/1240's evaluation harnesses
remain useful prerequisites with their existing acceptance scope.

## Adoption candidates

Qualify MLX Swift 0.32.3 and Swift LM 3.32.3 against the current exact pins and
local patches before adoption. Prioritize prefill cancellation, long-context
quantized gather correctness, hybrid-state reuse and model-specific MTP/KV
changes. Research TensorFold 0.6.3, MLTF 0.1.1, DFlash and Splash for native Metal
kernel, drafting, prefix-state and serving ideas. Validate software and every
weight/draft license separately; some draft terms are non-commercial. Hebrus is
a bounded SSD expert-streaming reference. Imprint's standalone real-model
equivalence/speed and software reuse license remain unestablished. These are
research candidates; none was installed, vendored or accepted by this refresh.

## Observed runtime KV precision prerequisite

`status.model.kvBits` remains the requested load setting, not evidence that a
particular floating-point tensor dtype was used. A completed ordinary serial
MLX API request may publish `status.model.observedKVPrecision`, taken from the
actual populated full-attention K/V cache arrays before they are released or
rewound. The NativeMLXEngine owns this latest observation; EngineModelHost
projects it only for the identical resident model. The observation includes
the completed output-token count and each layer's actual key/value dtype and
cache offset. It contains no tensor contents, prompt, response, credential or
new accepted cache state. Reading metadata never creates, evaluates, copies or
retains a tensor and never changes the cache, scheduling or memory policy.

The first observation scope is completed serial MLX full-attention caches with
exact KVCacheSimple instances, two populated floating K/V arrays and positive
offsets on every layer. Mixed floating dtypes remain explicit per-layer facts.
Quantized, composite, recurrent, rotating, controlled, speculative, MTP and GGUF
paths remain unobserved by this narrow addition. Missing or unsupported evidence
is absent, not inferred from weights, requested bits, topology or memory size.
A new API request, unload, failed or cancelled API request clears the prior observation.
Qualifiers consume this field only after the current request succeeds and the
matching model returns to ready; stale or busy observations cannot qualify a cell.

A matched comparison must observe both engines' actual layer precision. If the
comparator cannot report it from the completed cache, matched precision remains
blocked. This field alone proves neither output correctness nor performance.
Exact within-engine greedy target-token equivalence requires token identities
from that engine's serial reference and optimized path; retokenizing decoded
text, matching counts or cross-engine text equality is insufficient.

Observation lifetime is bound to an engine-owned opaque revision, renewed on every
API attempt, admitted load, context expansion and unload. An old request callback or failure
cannot publish or clear a newer revision. Status carries the snapshot revision
internally and performs a final engine check after its other awaited reads. The
Host rejects projection if a new admitted Host turn occurred during those reads,
if the active engine changed, or if it is loading/busy. It performs no awaited read
after that final check. The Host turn stamp is admission metadata, not a second
observation owner. Prompt-lookup speculative generation explicitly reports no
observation even when its target cache class is KVCacheSimple.

## Explicit local benchmark output-token identity

An explicit `benchmark` control-channel request may set `qualificationTokenIDs`
to true. Default false retains the existing numeric benchmark receipt. This
option is a local qualification diagnostic, never an HTTP generation parameter
or renderer status projection. It writes bounded literal emitted token IDs only
to the explicitly requested benchmark response and its private state-directory
receipt (0700 directory,0600 file). Token IDs can reveal answer text: root must
use an owned isolated profile/output and treat the receipt as sensitive. No
ordinary task/request, log or status retains or exports token IDs.

The existing EngineModelHost remains the sole request/model/admission owner. The
ordinary serial MLX raw-token stream yields target integer IDs before any
detokenization; a per-request bounded collector copies those IDs only when this
flag is enabled. The upstream default excludes terminal EOS/unknown tokens, and
the receipt explicitly says `emitted_nonterminal_token_ids`. No includeStopToken
change, extra sampling, tensor evaluation, decoding or retokenization is added.
Require exact positive count equality with completed usage, supported integer
IDs and at most4096 IDs. Overflow/count mismatch/unsupported routes refuse
qualification rather than returning partial IDs or switching implementation.
Promptlookup/speculative/MTP/tool/reasoning/controlled paths are unsupported
by this initial collector. Their literal target-token receipts need a separately
reviewed implementation before within-engine optimized equality can be claimed.

The ordinary one-at-a-time GGUF turn provides the same receipt (row 1209,
specs/orvlet-engine-execution-adapter-portability-row-1209.md). The CLabGGUF
bridge copies each counted non-terminal sampled ID into a bounded per-request
list (4096 at most) and returns it with the answer. Swift requires the exact
count to equal completed usage. A batched load, self-speculation, an MTP or
draft head, a kept rolling context, context shift, warming, logit bias, banned
strings, token healing, tools, thinking, structured output and log-probabilities
are refused, both in Swift and again in the bridge. A qualification turn never
shifts or truncates its context.

Warm-up never captures IDs. Each measured run binds its literal IDs and finish
reason to the same completed host turn and numeric usage in its Run receipt.
Follow-up capture is initially refused. Qualification capture introduces copying
and locking overhead, so the receipt marks instrumentation explicitly; its
timings are not unmodified performance evidence. Default timing receipts and all
existing56GiB governor/admission/cancellation/joined-producer behavior remain.
Arrays alone do not establish identical prompts/config/cache/model loads across
runs; root separately pins those facts. Empty/missing/truncated/unsupported
receipts never prove greedy equality. No persistent native cache or latest-token
status is created. Actor-stale observation state is not reused for these IDs.


## Literal-input local stdio qualification cell

An explicitly owned `benchmark` stdio request may additionally provide
`qualificationInputTokenIDs`, only with `qualificationTokenIDs:true`, `runs:1`
and no follow-up. This branch executes exactly one request and zero warm-ups.
The caller freezes the tokenizer/template/model origin and literal input array;
the engine neither encodes text nor adds BOS/chat/template tokens. Ordinary
benchmark, CLI bench, HTTP and renderer/status behavior remains unchanged.

The request uses only an already loaded ordinary serial MLX model (text loader, or
the vision loader for these text-only literal ids, which its language path
prefills with text positions; specs/orvlet-engine-qwen38-27b-mlx-4bit.md) or an
ordinary one-at-a-time GGUF model (row 1209), with no
draft/MTP/prompt-lookup/self-speculation/batch/tool/thinking/controlled
generation, automatic cache persistence, or model replacement. On GGUF, the
literal IDs travel to the bridge with the sampling options and are prefilled as
sent, with no tokenization, BOS token or template. Each ID must be below the
GGUF vocabulary size, and the turn takes a fresh context, never a kept one. The normal host turn, cancellation,
memory governor/wired reservations and joined producer remain owners. Input
IDs are bounded to 1..32768 positions and nonnegative Int32 values, and every
ID must fit the loaded model's declared vocabulary. The full input plus output
allowance must fit context; unsupported or malformed routes refuse before
generation. Admission counts these exact positions rather than a placeholder
text. Raw input prefills a fresh request cache and cannot use kept-prefix cache.

Only the explicit private receipt carries input/output arrays. It records
`literal_input_token_ids_no_template`, `emitted_nonterminal_token_ids`, zero
warm-up requests and actual counts/finish reason; input count and cached=0
are validated against completion. Existing 0700/0600 receipt persistence and
terminal-token exclusion remain unchanged. No ordinary status/raw arrays or
HTTP option is added. A fresh supervised engine and root-owned frozen model,
56GiB policy/current binding/actual KV dtype and positive closure are required
for a cold cell. One instrumented cell is a prerequisite, not benchmark
equality, repeated speed, quality, ranking or Have qualification.

## Installed-comparator receipt (row 1451)

`scripts/perf-receipt-installed-comparators-row1451.ts` produces one receipt for the Orvlet Engine and
each comparator binary installed on the Mac. It is an evidence tool, not a product path: it starts and
stops every process it uses, downloads nothing and writes only the receipt folder.

- **Pins.** `prompt.txt` and its token IDs (`prompt-token-ids.json`, Qwen3 tokenizer; the GGUF
  vocabulary gives the same IDs) are fixed; the MTP cell uses the same text tokenized by its own
  checkpoint (`prompt-token-ids-qwen3.5.json`). Weights are hashed per file. Sampling: temperature 0,
  seed 1451, a fixed output cap, no prompt reuse requested, the lane's default 16-bit KV.
- **Delivery.** Lanes that take token IDs get the IDs (engine `bench --input-token-ids`, mlx-lm,
  Unsloth, llama-server). Lanes that only take text get the pinned raw text (no chat template) and
  the lane's own prompt token count (and token IDs where the lane returns them, as Ollama's
  `context`) is checked against the pin; a mismatch is recorded, never hidden.
- **Phases.** Each round starts a fresh process: load time is recorded separately, the first request
  is `cold` and the following ones `resident`. Rounds are repeated so every cell reports a spread.
- **Absent and refused lanes.** A missing binary is recorded `installed: false` with the reason; a
  lane that fails is recorded with its error. Nothing is substituted.
- **No ranking.** Each cell's output is compared with the Orvlet MLX output of the same cell and
  labelled `matched` or `mismatched at character N`; speeds are reported side by side only.
- **Shareable receipt (row 2199).** The assembled `receipt.json` is meant to be shared, so it
  records the machine only as model, chip, core count, memory and OS build (`machine`), and
  carries no personal identifiers: no serial number, host name, user name or file path (home
  paths are written as `~`). Assembly scrubs every string it writes and then scans the result;
  a receipt that still contains an identifier fails assembly instead of being written. Receipts
  assembled before this rule are historical evidence and are not rewritten.

## Popular-model matrix (2026-10-24)

Owner direction (2026-10-24): make the engine the fastest local runtime for the popular open
families (Qwen, Gemma, Meta Llama, DeepSeek, Mistral, OpenAI gpt-oss, GLM; baseline-only
for Phi, Nemotron, Granite, OLMo, SmolLM, LFM and other trending families). The matrix is a
measurement, not a product behaviour, and changes no default.

- `scripts/trending-model-families.mjs` snapshots the public Hugging Face trending lists
  (text-generation, image-text-to-text, any-to-any; top 100 each) and groups them into families.
  Each row records rank, repository, family, parameters, licence, a 4-bit fit test for the
  machine's unified memory, whether the checked-out engine registers its `model_type` (pinned
  mlx-swift-lm factories plus the engine's own registrations) or knows its GGUF architecture
  (pinned llama.cpp source), and whether MLX/GGUF conversions exist. With `--previous` it diffs
  against an older snapshot. It reads only the public API, bounded to five attempts per call.
- `packages/desktop/native/orvlet-engine/bench/perf-matrix.mjs` measures one runtime on one model
  per invocation (Orvlet Engine, `mlx_lm.server`, the engine's pinned llama.cpp `llama-server`, an
  isolated `ollama serve`). The script starts the runtime cold, so "cold start to first token"
  is comparable; the runtime's own load phase is recorded beside it. Prompts of about 512, 4K and
  32K tokens carry a per-request nonce first, temperature 0, the same `max_tokens`, thinking off.
  One warm-up per size, then at least three measured runs; medians are reported and every raw
  sample is kept. A batch phase sends four concurrent 512-token requests, restarting the runtime
  with its own parallel setting (`parallel` for the engine, `-np` for llama-server,
  `OLLAMA_NUM_PARALLEL`); a refused parallel load is recorded and the serial path measured.
  Peak memory is the kernel's lifetime-maximum physical footprint of the runtime's process tree
  (`bench/procpeak.c`). Greedy parity compares the text of the same request across runtimes that
  run the same weights; a mismatch is reported with the common-prefix length, never hidden.
- Timing cells run in the exclusive lane with the quiet window held. Cells that cannot run
  (unsupported architecture, refused load, licence, memory) are recorded as such.

## Quantized KV cache and the 128K memory bench (row 1285)

Decision: the engine's quantized KV cache is affine group quantization at 8 bits (the FP8-class
option: one byte per element plus a per-group scale) and 4 bits (the K-quant-class option), chosen
with `--kv-bits 16|8|4` on the bench and the equivalent load option. No separate float8 or GGML
K-quant block format is added: the memory and quality contract of the row is met by the affine
formats, and the receipt reports exactly which formats ran.

The generated-prompt bench accepts 16..131072 prompt tokens (it was 32768), so a 128K-context
footprint run needs no literal token IDs. Literal-ID qualification cells stay bounded to 32768
positions. A KV-memory receipt records process footprint and MLX peak at each KV precision on the
same prompt and compares greedy output tokens against kv16 on a shorter prompt.

`orvlet-engine bench --state-dir <dir>` (row 1285) points the bench at the engine state directory, so a
`kv-needle` record written there lets a long-window model (trained window over 64K) load at 8-bit in the
bench. Without it a bench has no state directory and every gated 8-bit load stays refused.

### Executed (2026-11-09, M5 Max, Qwen3.5-2B-4bit, hybrid model: only its full-attention layers hold KV)

- `orvlet-engine kv-needle --model orvlet/mlx-community--Qwen3.5-2B-4bit`: PASS at 67,020 prompt tokens, answer `612485`.
- `orvlet-engine bench --prompt-tokens 120000 --max-tokens 16 --runs 1 --context 131072 --kv-bits {16,8,4} --state-dir <dir>`:

  | KV | peak Metal | process footprint | prefill | decode |
  | --- | --- | --- | --- | --- |
  | 16 | 4.32 GB | 5.00 GB | 65.1 s | 87.5 tok/s |
  | 8 | 1.33 GB (-69%) | 3.38 GB (-32%) | 39.0 s | 80.6 tok/s |
  | 4 | 1.76 GB (-59%) | 2.08 GB (-58%) | 48.8 s | 131.8 tok/s |

  Receipts: `docs/parity-workstreams/receipts/row1285-20261109-q-quick/`. Peak Metal at kv4 is above kv8 because it
  includes transient prefill buffers; the process footprint falls monotonically.

Not run: greedy-output quality comparison at 128K, and a larger (8B+) non-reasoning model at 120K.
