# Orvlet Engine: typed decisions

Part of the Orvlet Engine (`specs/orvlet-engine.md`). Decided 2026-09-26: the engine answers a
question with one option from a closed, typed set and says how sure the model is, computed from
token log-probabilities, never from the model's own claim. It builds on structured output and
log-probabilities (`specs/orvlet-engine-structured-output.md`) and changes neither.

## Route

`POST /v1/decisions` on the loopback API, with the same token, `Host` and `Origin` checks, body
limit and arrival-order turns as every chat route. It is **not** offered over LAN sharing
(`specs/orvlet-engine-lan-sharing.md`). The implementation is `TypedDecisions.swift`.

### Request (JSON)

| Field | Required | Meaning |
| --- | --- | --- |
| `question` | yes | 1 character to 32 KiB of text. |
| `options` | yes | The closed set (below). |
| `model` | no | Resolved like `/v1/chat/completions`: a named model is loaded when needed; without one, the loaded model. |
| `context` | no | Up to 1 MiB of text placed before the question in the user message. |
| `system` | no | Up to 64 KiB, placed before the engine's decision instruction. |

Any other field is refused with 400 (a decision is always greedy and deterministic, so `temperature`
and other sampling fields do not apply).

`options` is one of:

- `{"type": "enum", "values": [...]}`: 2 to 64 distinct JSON values (strings, numbers, booleans,
  `null`, arrays or objects), each at most 1 KiB in canonical JSON (sorted keys, no spaces).
- `{"type": "boolean"}`: `true` or `false`.
- `{"type": "integer", "minimum": a, "maximum": b}`: every integer from `a` to `b` (2 to 64 values,
  bounds within ±2^53).
- `{"type": "number", "minimum": a, "maximum": b, "step": s}`: `a`, `a+s`, … up to `b` (2 to 64
  values; `s > 0`; values are rounded to the decimals of `step`, at most 6).
- `{"type": "schema", "schema": {...}}`: a JSON Schema in the structured-output subset, at most
  16 KiB. A root self-reference (`"$ref": "#"`) is refused, because the schema is nested under
  `answer`; `$defs` and `definitions` are moved along with it.

### How the answer is computed

The model always answers a JSON object `{"answer": <value>}`. The engine adds one system
instruction naming the options (or the schema) and asks for that object.

- **Exhaustive** (enum, boolean, integer, number, and a schema whose accepted values are finite and
  at most 64): for each option `v`, one greedy generation constrained to exactly `{"answer": v}`
  with log-probabilities. The constraint describes objects key by key (every key required, no
  other key, each leaf a `const`), so the model keeps the whitespace it prefers between JSON
  tokens. Forcing compact JSON (`{"answer":5}` as one `const`) put the value right after a colon,
  where models expect a space, and the scores stopped reflecting the model's answer: observed
  2026-09-26, both test models then decided "What is 2 + 3?" (1–9) as 2 (p 0.64 MLX, 0.90 GGUF);
  with free whitespace both decide 5 (p 0.96 and above 0.9999). Every generation sees the identical prompt (the
  instruction lists all options, never the one being scored), so on MLX the prompt is prefilled once
  and reused. The option's score is the sum of the log-probabilities of its generated tokens, which
  are the model's own next-token probabilities before the constraint (temperature 1). The closing
  `}` is scored too, so an option that is a prefix of another (`1` and `10`) is not favored.
  Probabilities are the softmax of the scores over the options; the choice is the most probable
  option (the first listed on a tie), and `confidence` is its probability.
- **Sampled** (a schema with infinitely many or more than 64 values): one greedy generation
  constrained by `{"type":"object","properties":{"answer":<schema>},"required":["answer"],"additionalProperties":false}`.
  `confidence` is the probability of that exact answer under the model (the exponential of the sum
  of the log-probabilities of its tokens). It is not normalized over alternatives, so it is lower
  than an exhaustive confidence for the same certainty and the two are not comparable.
- In both, an option's score counts the tokens from the one that completes `"answer":` to the end
  (closing `}` included). The opening `{"answer":` is the same for every option and says nothing
  about the answer; counting it made a sampled confidence mostly a measure of how much the model
  wanted to open with something else.

A finite schema is enumerated from `enum`, `const`, `boolean`, `null`, bounded `integer`,
`anyOf`, `allOf` with one subschema, local `$ref`, and objects whose declared properties are all
required with `additionalProperties: false`; every candidate is then checked by the structured
output validator, so the options are exactly the values the schema accepts.

Validity: every answer comes out of constrained generation and is checked again by the independent
validator (`StructuredSchema.validate`); the returned `choice` is always one of the options (or a
value the schema accepts). A generation cut off before the object is complete is 502.

Honest limits (said in the response as `method`): an option's score follows the tokenization the
constrained greedy search picked, so it is a lower bound of the option's total probability (other
spellings of the same text are not added); and the probabilities are relative to the listed options
only.

### Response

```json
{
  "object": "orvlet.decision",
  "id": "dec_…",
  "model": "mlx-community/Qwen3-0.6B-4bit",
  "choice": "spam",
  "confidence": 0.93,
  "method": "exhaustive",
  "options": [{"value": "spam", "probability": 0.93, "logprob": -0.4}, …],
  "usage": {"prompt_tokens": 412, "completion_tokens": 18, "cached_tokens": 380, "generations": 2}
}
```

`options` (exhaustive only) is sorted by probability, most probable first. `usage` adds up every
generation of the decision. Errors use the OpenAI error shape and the same status codes as chat
(400, 401, 403, 404, 502, 503 with `Retry-After`).

### Monitor

A decision is one request in the engine monitor (route `/v1/decisions`) with the summed tokens.

## Verification

- `swift test` (`TypedDecisionTests.swift`): request parsing and refusals, option enumeration
  (enum, boolean, integer, stepped numbers, finite and infinite schemas, `$defs` moving under
  `answer`), the softmax and tie arithmetic, the prompt being identical for every option, and the
  route end to end over loopback HTTP with a scripted responder (token required, 400s, a 502 when a
  generation does not match its option).
- Real models (`TypedDecisionModelTests.swift`, run when `ORVLET_ENGINE_TEST_MODEL_HOME` holds
  Qwen3-0.6B-4bit MLX and Llama-3.2-1B-Instruct GGUF Q4_K_M): enum, boolean, integer and stepped
  number decisions whose answers are valid options, with probabilities summing to 1 and the choice
  the most probable, and a sampled schema decision whose answer matches the schema.
- Observed on 2026-09-26 (Apple M5 Max, debug build), with the key-by-key constraint:
  sentiment of a glowing review: `positive` (MLX p 0.962, GGUF 0.9992); "What is 2 + 3?" (1–9):
  `5` (MLX 0.961, GGUF above 0.9999); "Is Paris the capital of France?": MLX `true` (0.64), GGUF
  `false` (0.76), which is also what Llama-3.2-1B answers in unconstrained greedy generation for the
  same prompt (checked with an unconstrained greedy generation of the same messages, which wrote
  `{"answer": false}`), so the decision reported the model's belief; a
  sampled `{city}` schema: `Tokyo` on both. Through the real debug engine binary (control channel
  and HTTP), a two-option sentiment decision answered `positive` (0.9997) in 2.3 s including the
  first load of the model. Not verified: release-build latency, SentencePiece-vocabulary MLX models,
  decisions with 64 options on a large model.

## Cancellation (row 2372)

A decision whose client disconnects, or whose turn is cancelled, stops generating and is answered `499` with `request_cancelled` and recorded in the engine monitor as cancelled, the same as the chat routes; it is never a `502`. `TypedDecisionTests.cancelledDecisionsAnswerFourNineNine` covers the mapping (a `CancellationError`, a `cancelled` failure, and a provider failure that stays `502`). Receipts: `docs/parity-workstreams/receipts/p8-blocked-20261030/2372/`.
