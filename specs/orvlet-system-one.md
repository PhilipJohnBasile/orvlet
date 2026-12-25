# Orvlet System One: local typed decisions

## Goal and references

Expose closed-answer questions as an explicitly requested local inference function: shared state
plus named questions in, typed decisions and model-derived distributions out. This adds the
`POST /v1/systemone` interface to the existing Swift Orvlet Engine decision owner. The independent
implementation uses Orvlet's existing models, with exhaustive sequence scoring or an explicitly
selected native candidate-logit batch. Specialized weights, RLCD training and calibrated
correctness remain separate research and qualification work.

Official references inspected 2026-09-30:

- https://typesafe.ai/blog/introducing-system-one-models-and-jev
- https://docs.typesafe.ai/primitives.md
- https://docs.typesafe.ai/confidence.md
- https://docs.ollama.com/api/systemone

Schema validity constrains the answer space; a valid answer may still be factually wrong.

## Ownership and public boundaries

The existing native engine model host owns model residency, inference scheduling, cache partitions,
cancellation and request admission. The new route calls that owner through the same internal
interface as `/v1/decisions`; it creates no second server, model loader, credential store or session
state. Engine authorization, Host and Origin checks apply. The route is loopback only, excluded
from LAN sharing. Main's process ownership and persistent keeper rules are unchanged.

The dependency-free Node SDK adds `OrvletSystemOneClient`, typed question/result contracts and
`choice`, `noul`, `score` builders. SDK state consists only of caller-supplied endpoint/token and
request cancellation; it imports no application runtime. The caller explicitly chooses the
endpoint and model, and supplies any authentication. No model downloads, default provider,
automatic routing, hidden retries or tool executions occur.

## Request and refusal semantics

`POST /v1/systemone` accepts `model`, `state`, `questions`, optional bounded inline `images` and optional
`scoring: "batched_candidate_logits"`. Omission retains exhaustive sequence scoring. The
[native batching contract](orvlet-system-one-batching.md) defines batch admission, shared prefill,
precision, supported cache layouts and physical compute receipts. Unsupported layouts fail
explicitly; requesting batching never silently falls back to generations. `model` is a nonblank local model
identifier. `state` and each question's `instructions` are nonblank strings, JSON objects or
arrays. Objects/arrays are serialized as data, not chat messages or multimodal inputs. No input
truncation is permitted. The non-image request is bounded to 64 KiB; an inline-image request uses the existing 40 MiB image-body ceiling and preserves the 64 KiB non-image allowance. Context overflow fails.

There are 1–64 named questions. Question names and choice labels are nonblank, bounded strings;
reserved prototype keys are refused to keep JavaScript client projection unambiguous. All input
is validated before inference. Each question sees the same state and its own criteria; previous
answers never become context for later questions.

- `choice`: `type`, `instructions`, `criteria` mapping 2–26 distinct labels to string descriptions
  or null. Null uses the label. Input order defines tie-breaking and is retained independently of
  Swift dictionary iteration.
- `noul`: `type`, `instructions`, optional `criteria` with only `false`/`true` string descriptions;
  omitted descriptions use No/Yes. Returns probability of true, not a Boolean.
- `score`: `type`, `instructions`, `criteria` of 2–26 ordered strings. Returns the expected
  zero-based criterion index, not a rounded selected level.

Unknown fields, `keep_alive`, streaming, tools, generation controls, invalid question
shapes or unsupported models are refused. `keep_alive` is deliberately unsupported because
Orvlet's existing process/model owner controls residency. This is bounded wire compatibility,
not full Ollama or Jev certification.

## Inference and response

The first backend scores each finite candidate through existing exhaustive constrained decisions.
Scores come from model token log-probabilities, normalized over the supplied candidates. One
request is admitted in the existing scheduling order; questions and candidate generations are
sequential in the default mode. The optional batched method evaluates independent question
suffixes against one shared state prefix without sampled answers. Every accepted answer is validated against its question. If inference is
cancelled or any question fails, the request returns no success response with partial answers.

Response:

```json
{
  "model": "caller-selected-model",
  "answers": {
    "team": {
      "type": "choice",
      "choice": "engineering",
      "probabilities": { "engineering": 0.8, "support": 0.2 },
      "confidence": 0.2780719051
    },
    "urgent": { "type": "noul", "noul": 0.7 },
    "impact": {
      "type": "score",
      "score": 0.8,
      "legend": { "0": "minor", "1": "blocking" },
      "probabilities": { "0": 0.2, "1": 0.8 },
      "confidence": 0.2780719051
    }
  },
  "usage": { "input_tokens": 123, "output_tokens": 45 },
  "orvlet": {
    "method": "exhaustive_constrained_sequence",
    "calibration": "uncalibrated",
    "generations": 6
  }
}
```

Choice/score `confidence` is distribution concentration `1 - H(p)/ln(N)`, bounded to [0,1].
It is not accuracy, calibrated correctness or the winning label's probability. `score` is
`sum(index * probability[index])`. Usage sums actual internal candidate generations, including
repeated/shared prompt accounting from the existing decision scorer; zero output text is not
zero inference compute. Errors preserve the engine's ordinary API error codes and shape.

## SDK behavior

The client accepts an explicit HTTP loopback or HTTPS origin with no embedded credentials, query
or fragment. Tokens are sent only to that origin; redirects are refused. Each evaluate call has
one HTTP attempt, a caller AbortSignal and a bounded timeout (60 s default, configurable).
Cancellation must work throughout the SDK's declared Node 20+ range without relying on
`AbortSignal.any`; remove forwarded abort listeners when the request finishes or fails.
Local shape/size validation happens before HTTP. Response reading is bounded to 256 KiB and validates
question coverage/types, exact option keys, normalized finite probabilities, selected argmax,
ordered score/legend, confidence arithmetic and nonnegative integral usage. Invalid, truncated,
oversized or inconsistent replies fail; they are never repaired into plausible decisions.

Compatible endpoints may omit `orvlet` metadata. In that case the SDK exposes no calibration
claim. An unknown scoring method is preserved as returned; it does not imply calibration. An explicit
batched request requires the matching method, prompt revision, temperature, precision and compute
receipt. The SDK validates zero generations/output tokens, safe nonnegative integral counters,
physical input-token accounting, question-row bounds and the exact number of candidate logits.
Both Orvlet methods use the same distribution concentration arithmetic. Optional compute
metadata is validated whenever supplied, including on compatible endpoints.

## Qualification and research gates

Require native parser/arithmetic/auth/refusal/order/cancellation fixtures; SDK HTTP tests for
closed-set validation, inconsistent probabilities, redirect/refusal/cancellation and byte bounds;
real cached MLX/GGUF requests covering all three question types. Report shape correctness, latency
and decision accuracy separately. App-level routing and approval decisions stay opt-in and need
their own specifications; this endpoint never overrides approvals.

Future work needed for a Jev-like specialized local model: trained model architecture/weights with documented licenses, labelled calibration and independent
held-out accuracy/latency benchmarks. RLCD claims require an implemented objective and measured
held-out calibration. Preserve explicit Missing ledger rows for those gaps.

The first available model candidate is the independently released Apache-2.0 Nimble-9B LoRA.
Its direct candidate-token logits use the adapted language-model output projection, not a required
new classifier head. Native integration must pin base/adapter/tokenizer/prompt/temperature revisions,
qualify the Qwen3.5 hybrid state and compare a BF16 reference before accepting quantized execution.
The reviewed Jev material does not supply local weights or a reproducible trainer. Training uses
owned or explicitly licensed labels; no Jev service outputs are used for imitation training.
The model research (`docs/system-one.md#available-specialized-model-candidate`) links the official
sources. Neither Nimble execution nor decision training is claimed by the current backend.

## Native implementation and verification (2026-09-30)

`SystemOneAPI.swift` compiles all questions before calling the existing `TypedDecisionAPI.decide`.
`SystemOneKeyOrder.swift` retains JSON wire order and rejects duplicate keys and nesting beyond
64 levels. Question names and choice keys are bounded to 256 UTF-8 bytes, model ids to 2048.
The generic backend constrains an `answer` JSON sequence for each zero-based criterion index;
its generation allowance is the existing typed-decision allowance, not Ollama's specialized
two-token scoring head. Native context admission rejects overflow; input is never truncated.
Client disconnect and server shutdown cancel the existing owning request task. No success body
is written until every question succeeds. HTTP input is capped at 64 KiB before body allocation.

Executed release command: `ORVLET_ENGINE_TEST_MODEL_HOME=~ node
packages/desktop/scripts/run-orvlet-engine-swift.mjs test -c release --filter
'SystemOneTests|SystemOneModelTests|TypedDecisionTests'`: 15 tests in 3 suites passed. The suite
covered auth, HTTP/body bounds, unknown/reserved/duplicate fields, wire-order ties, entropy,
weighted scores, usage sums, question isolation and cancellation. Actual cached Qwen3-0.6B-4bit
MLX and Llama-3.2-1B Q4_K_M GGUF each served choice/noul/score through the HTTP route, with 6
candidate generations and 36 output tokens. These are functional examples, not an accuracy
benchmark or calibration receipt. Native log: `/private/tmp/orvlet-system-one-native.log`.

### Strict context admission

System One sets an internal full-context requirement on every candidate inference. It reserves the
entire constrained JSON candidate allowance before prefill, rather than clamping it to remaining
space. GGUF context shifting is disabled for this request even when the loaded model or preset
enables shifting: input tokens are never discarded to make a decision fit. Normal chat retains its
existing context-shift behavior. A later question failure returns no partial answers; ordinary
in-memory prompt-cache effects of completed candidate inference are not a transactional cache
rollback, and no conversation, session or answer record is persisted by this route. Errors use the
same error type/code and 503 Retry-After convention as the existing typed-decision route.

Strict-context follow-up verification: the same release test selection passed 17 tests in 3 suites
with actual models. Both backends loaded with a 512-token context refused oversized state with
HTTP 400 and no answers; the GGUF profile had context shifting enabled. Both then answered a short
request successfully. A boundary unit test verifies that the full candidate allowance is reserved
rather than clamped. HTTP resource-pressure refusal returns 503, `Retry-After: 30`, and the usual
`server_error` shape. Receipt: `/private/tmp/orvlet-system-one-strict-context-final.log`.

## Native image decision context (row 1452)

A caller may include `images`, an ordered list of 1–16 inline data URLs or objects with `url` and optional `detail` (`auto`, `low`, `high`). It uses the same PNG/JPEG/GIF/WebP parser, decoded-byte/pixel/count limits, sRGB preparation and request memory admission as ordinary native image chat. Remote/file URLs, malformed or mislabeled bytes, unsupported details and excessive input fail before model inference. Image data stays in this request and is never fetched, logged or persisted by this route.

The model Host remains the single inference owner. All questions compile and all images validate before model resolution. Every exhaustive constrained candidate receives exactly the same ordered prepared images in its existing user context; previous answers never become input. The existing vision capability check refuses a text/GGUF model or missing processor before its first forward. The full text-plus-image context and candidate allowance must fit under the existing approved memory/context caps; no prompt/image truncation or automatic model selection occurs. Cancellation/disconnect and model-integrity checks follow the ordinary native generation path, and failure returns no partial answers.

`scoring: "batched_candidate_logits"` with nonempty images refuses before model work because the current batch scorer is a text-only capability. It never silently changes scoring mode. Default image decisions report `exhaustive_constrained_sequence`, finite distributions derived from actual token log probabilities, the existing ordered-label tie/score behavior and `calibration: "uncalibrated"`; optional metadata reports `image_count`. This adds image context to the existing native decision backend, not a specialized trained vision decision head or calibration claim.

The Node SDK accepts the same image wire shape, rejects remote URLs/invalid base64/count/byte limits before HTTP and bounds the non-image snapshot independently. Pixel/decode/model compatibility remain native validation. Source controls require identical prepared images on every candidate, unchanged labels and calibration, invalid image and image-plus-batch refusal before inference, preserved text-only 64 KiB refusal and cancellation without answers. Combined qualification still requires actual licensed supported VLM image fixtures that change decisions, finite ordered distributions, processor/model refusal, observed memory limits and cancellation; parser/SDK fixtures never promote row 1452.

The existing `SystemOneModelTests` real-model selection also exercises row 1452 using the
existing `VisionModelTests` model fixture and `visionTestImage` pixel fixtures. Two requests
keep identical text, question and ordered red/blue labels while changing only the prepared
image. Both must choose the labelled color from finite normalized model-derived distributions,
report positive native usage and retain `image_count: 1` and `calibration: "uncalibrated"`.
A declared MIME mismatch must refuse without admitting another Host request. A separate
existing text-model fixture must return the image-capability refusal with no answers and no
completed native generation or model replacement. The existing engine response count measures
completed generation; the Host served count includes admitted failed requests. Source review
separately requires the image-capability guard before native operation/memory admission or a
model forward.
These are real HTTP/native model controls, not a calibrated vision benchmark.

`ORVLET_ENGINE_TEST_VISION_HOME` and `ORVLET_ENGINE_TEST_MODEL_HOME` remain explicit
read-only fixture inputs. The optional test convention may report a missing input as skipped;
the combined qualification owner must independently preflight and pin physical licensed model
assets before selecting these cases. A successful suite with an absent fixture never satisfies
the image, unsupported-model, memory or cancellation acceptance gates. Other row 1452 memory
and in-flight cancellation gates retain their original separate requirements.

`SystemOneImageRow1452ModelTests` covers the memory and in-flight cancellation gates with the same
vision fixture and a deterministic governor. A request under an approved wired cap 1 MiB above the
resident model returns HTTP 503 with no answers, completes no native generation, and holds no
reservation. The same request inside the budget answers `red` from the pixels and ends every turn
lease. A 24-question image request (48 candidate generations) whose client disconnects after native
generation starts stops with the remaining candidates unrun, no success body, no later generation
and the governor back at the resident reservation. The next image decision answers `blue`.
Observed 2026-10-06 on an Apple M5 Max (macOS 27.0): the cap refusal completed 0 generations, and
the disconnect stopped after 2 of 48 candidate generations.
