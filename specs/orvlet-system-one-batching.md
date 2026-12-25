# Native batched System One candidate logits

## Contract and ownership

`POST /v1/systemone` accepts optional `scoring: "batched_candidate_logits"`. Omitting it preserves
exhaustive constrained sequence scoring. This explicit generic language-model scorer is not the
Nimble prompt contract, Jev weights, or a calibration claim. Temperature is fixed at 1. The existing
HTTP authentication, body validation, cancellation and all-or-nothing response rules still apply.

The native `EngineModelHost` admits one exclusive turn for the entire request. `NativeMLXEngine`
owns the resident model, governor reservations and temporary scoring caches until all device work
has completed. No cache or tensor escapes it. The scorer neither reads nor modifies any retained
chat cache. It never shifts/truncates context, samples tokens, retries or falls back to another
method. Unsupported tokenizer/cache/model combinations are explicit capability refusals.

## Prompt revision: orvlet-systemone-labels-v1

The raw prompt begins with this exact text and the validated canonical state:

```
Decide each question using the supplied state. Reply with only the letter of the best option.
<state>
{state}
</state>
```

Each independent question appends a newline, `<question>`, its instructions, `</question>`,
`<options>`, one line per criterion `A: {key} — {description}` through at most `Z`, `</options>`,
and `Answer:` followed by one space. The state and suffix are tokenized as a complete prompt;
only their actual common token prefix is shared. This avoids assuming that tokenization is
compositional across a string boundary. Model beginning-of-sequence handling follows the native
raw-completion tokenizer. No chat template or thinking tokens are added. The labels `A` through
`Z` must each encode to one distinct token and decode exactly to that letter, otherwise refuse.

Each question's probability vector is softmax over its permitted next-token logits at temperature
1, in original wire order. Other vocabulary logits do not enter the denominator. Choice, noul,
score and entropy-concentration confidence retain the existing response arithmetic. Numerical
parity is against an independent full-prompt, one-question-at-a-time raw-logit reference using the
same model and exact prompt contract, not against constrained JSON generation.

## Physical execution and admission

Prefill the common prefix once, then branch independent question contexts. MLX repeats validated
full-attention key/value tensors along the batch dimension and evaluates suffixes in true batches of at most 16 positions per row
per model call; right padding is used only after a row's last scored position and cannot
influence its causal logits. GGUF shares prefix cells across sequence IDs and evaluates suffix
positions together in `llama_decode`. The context for every question must fit in full before any
prefill. Reserve temporary KV plus compute working memory through the existing governor before
model execution. Cancellation is checked before admission, each device step, and publication;
completed GPU work is synchronized before resources and the exclusive turn are released. Each
completed forward observes the existing engine power duty-cycle policy; this scorer does not
bypass Quiet mode.

Metadata: `method: "batched_candidate_logits"`, `calibration: "uncalibrated"`, `generations: 0`,
`prompt_revision: "orvlet-systemone-labels-v1"`, `temperature: 1`, and `compute` containing integer
`shared_prefill_tokens`, `question_tokens`, `padding_tokens`, `forward_calls`, `batch_rows`,
`candidate_logits`. The first three count evaluated input positions (shared prefix once, each real
suffix, actual padding); their sum is `usage.input_tokens`. `output_tokens` is zero because no
answer token is generated. `batch_rows` is the largest actual independent-question batch in a
forward; a one-question request reports one. `candidate_logits` counts permitted logits read.
These are physical execution receipts, not a latency, accuracy or calibration guarantee.

## Verification gates

Actual cached MLX and GGUF numerical parity, wire order, independently changed/reordered questions,
state isolation, strict tiny-context overflow, unsupported controls, governor pressure, cancellation
and a successful subsequent request are required. Record exact model ids, backend revisions,
commands, batch counters and numerical tolerances. Specialized hybrid cache/model families need
separate qualification; never silently reinterpret this prompt revision as Nimble's training prompt.

### MLX arithmetic policy

The scorer uses float32 floating parameters/activations for MLX and preserves packed quantized
weight tensors. The exclusive owner temporarily replaces only floating parameter tensors, evaluates
all work, and restores the original tensors on success, failure or cancellation before releasing
the turn. Admission reserves the extra floating tensors and float32 KV. This bounds the effect of low-precision batch/prefill shape dependence during qualification. `orvlet.compute_precision` is
`mlx_float32_floating_parameters` for that path and `gguf_native` for llama.cpp. This precision
policy is part of this scorer contract; it does not modify chat generation or saved model settings.

The qualified MLX path leaves at least two suffix positions after shared prefill and avoids a
single-position final batch. This is an execution invariant: the pinned runtime's multi-row
single-position attention path failed independent row/order parity. Suffix chunk boundaries keep
at least two positions without adding positions beyond the longest admitted prompt. Padding only
extends shorter rows to that longest prompt; it cannot affect their already-scored causal logits.

## Executed qualification (2026-09-30)

Command (Node 26.12.0 on PATH, no downloads):

```sh
ORVLET_ENGINE_TEST_MODEL_HOME=~ node packages/desktop/scripts/run-orvlet-engine-swift.mjs test -c release --filter 'SystemOneTests|SystemOneBatchModelTests|SystemOneModelTests|TypedDecisionTests|EnginePowerTests'
```

Passed 33 tests in five suites. Actual models were `mlx-community/Qwen3-0.6B-4bit` and
`bartowski/Llama-3.2-1B-Instruct-GGUF/Llama-3.2-1B-Instruct-Q4_K_M.gguf`; no model gate skipped.
Native dependencies are the checked-in MLX Swift 0.31.6, mlx-swift-lm
`ee673d6a71d76e67b532dc7eaf91d92edc3bb8bb`, and llama.cpp
`07fc586e385fd1f6b79366130ff77f1b53d957ec`.

Against independent full-prompt reference evaluation, maximum raw-logit/probability differences
were 0.01185823 / 0.00027654 for MLX and 0.06294442 / 0.01003666 for GGUF, below the declared
0.08 / 0.02 thresholds. These numerical tolerances are not accuracy or calibration guarantees.
Three independent questions shared 40 prefix tokens for MLX (5 forwards, peak 3 rows, 112 real
suffix tokens, 41 padding tokens) and 41 for GGUF (52 forwards, peak 3 rows, 112 suffix tokens,
no padding). Both actual 64-question batches used two forwards and peak 64 rows, without padding;
identical-row maximum differences were 0 for MLX and 0.00232125 for GGUF. All 26 label logits
were independently checked, including a one-question request.

The same test verified question reordering, changing one neighboring question, state isolation
across requests, 512-token overflow refusal while GGUF shifting was configured, governor memory
pressure refusal, cancellation before work and after an actual completed model forward, released
memory reservations, successful authenticated HTTP afterward, and exact SHA-256 equality of every
MLX parameter byte and dtype before/after all operations. Existing sequential System One, typed
decision, HTTP authentication/validation and power-policy tests also passed.

Receipt: `/private/tmp/orvlet-system-one-batch-qualified.log`. The unsuccessful single-position
batch diagnostic is retained at `/private/tmp/orvlet-system-one-batch-bfloat16-diagnostic.log`;
it is not a successful qualification. Architecture check passed with zero violations; lint passed
with 93 repository warnings and zero errors. No native packaged UI, specialized Nimble/hybrid model,
held-out accuracy/calibration benchmark, or cross-hardware numerical qualification was run here.
