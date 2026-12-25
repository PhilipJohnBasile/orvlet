# Typed decisions through any configured provider

## Goal

Ask a model to pick exactly one answer from a closed, typed set (classify, route, choose the next
step) through **any** configured provider, not only the Orvlet Engine, with text context and, when
the model accepts images, image context. The answer is always one of the options or the call fails;
nothing is invented and there is no hidden retry.

The Orvlet Engine keeps its own route `POST /v1/decisions` with log-probability confidence
(`specs/orvlet-engine-decisions.md`); this spec does not change it.

## Where it lives (decided 2026-09-30)

A decision is a single model request outside the agent loop, like the advisor
(`specs/advisor-model.md`) and the approval reviewer. It belongs to the **agent runtime** that owns
the task's model selection, provider registry and privacy filter:

- Pure logic (option validation, the request, reply parsing):
  `apps/orvlet-cli/packages/core/src/decision/decision.ts`. No I/O.
- The runtime call: `AgentRuntime.decide(request)`
  (`apps/orvlet-cli/packages/core/src/runtime/methods/decision.ts`). It builds the model with
  `createRuntimeModel`, so the privacy filter, the model request admission gate and the retry
  budget apply exactly as for any model request of the task, and records the usual
  `model_request` / `model_complete` events with query source `typed_decision`.

It is reachable in two ways, both backed by `AgentRuntime.decide`:

1. **`/decide`** in a task (desktop composer and CLI), a runtime command handled like `/pwd`
   (`specs/core-slash-commands.md`): a turn of its own, not steerable, one notice row with the
   answer (`decision_reported` event → `decision` timeline marker). It uses the task's current
   model. Image attachments of that message are the image context.
2. **`model.decide(...)`** in a dynamic workflow script (`specs/dynamic-workflows.md`), a
   journaled world-read op (`decide`): the answer is recorded in the run's journal, so a resumed
   run replays the recorded decision instead of asking again. It uses the task's current model.

User-defined policy classification (`/classify`, `model.classify`) is a typed decision with a
closed label-and-confidence set built from a versioned policy file (`specs/content-policy-classification.md`).

A separate CLI subcommand was not added: `/decide` already runs headless through
`orvlet exec "/decide …"` and in automations whose prompt is a `/decide` line.

## Request

| Field | Required | Meaning |
| --- | --- | --- |
| `question` | yes | 1 character to 32 KiB. |
| `options` | yes | The closed set (below). |
| `context` | no | Up to 256 KiB of text placed before the question. |
| `images` | no | Up to 4 images (`image/png`, `image/jpeg`, `image/gif`, `image/webp`), each at most 5 MiB. |

`options` is one of (the same shapes as the engine route, without `schema`):

- `{"type":"enum","values":[…]}`: 2 to 64 distinct JSON values (strings, numbers, booleans, `null`,
  arrays or objects), each at most 1 KiB in canonical JSON (sorted keys, no spaces). Distinct means
  distinct canonical JSON.
- `{"type":"boolean"}`: `true` or `false`.
- `{"type":"integer","minimum":a,"maximum":b}`: every integer from `a` to `b`, 2 to 64 values.
- `{"type":"number","minimum":a,"maximum":b,"step":s}`: `a`, `a+s`, … up to `b` (2 to 64 values,
  `s > 0`, rounded to the decimals of `step`, at most 6).

A free JSON Schema is not offered through providers: providers differ in which schema subset they
enforce, and an answer outside a finite set cannot be checked as exactly.

Every other shape, an empty question, too many options or duplicates are refused before any model
request with a message naming the problem.

## How the answer is obtained

- The request has one system instruction: answer with exactly one JSON object `{"answer": <value>}`
  whose value is one of the listed options, written exactly as listed, and nothing else. The user
  message holds the context (if any), the question, the numbered options in canonical JSON and the
  images (if any). No tools are offered.
- When the model's properties say it supports structured output (`supportsJsonSchemaOutput`), the
  request also carries the JSON schema
  `{"type":"object","properties":{"answer":{"enum":[…]}},"required":["answer"],"additionalProperties":false}`
  so the provider constrains the reply. Otherwise the instruction alone asks for it.
- Images are sent only to a model whose input format accepts images. A decision with images for a
  model that does not accept them fails before any request: "<model> does not accept images. Choose
  a model that does, or decide without images."
- Output budget: at most 1,024 tokens (reasoning models still need room to think).

## Validation (exact, no hidden retry)

The reply text is checked exactly once:

1. `<think>…</think>` blocks are removed and surrounding white space is trimmed; one surrounding
   Markdown code fence (```` ```json … ``` ````) is removed.
2. The rest must parse as one JSON object with exactly one key, `answer`.
3. The canonical JSON of `answer` must equal the canonical JSON of one option.

Anything else fails with `invalid_reply` and the reply's first 200 characters. The call is never
repeated silently; the caller (the user or the workflow script) decides whether to ask again.

## Result

`{ status: "decided", choice, index, model: { providerId, modelId }, constrained }` where `choice`
is the option (the option's own value, not the model's spelling), `index` its position, and
`constrained` whether the provider was asked to enforce the schema. `confidence` is present when the
provider reported one for the reply: the decision request asks the model host for token
log-probabilities (OpenAI Chat Completions providers and the Orvlet Engine route;
specs/confidence-aware-handoff.md), and `DecisionResult.confidence` is their geometric mean. Nothing
is invented: a provider that reports no probabilities leaves the field absent.

Failures: `{ status: "failed", code, message }` with `code` one of `invalid_request`,
`images_not_supported`, `no_model`, `model_error` (the provider's error message), `invalid_reply`.
An abort by the task propagates as a cancellation.

## `/decide`

```
/decide <question> -- <option> | <option> [| …]
/decide <question> -- yes/no
```

- The text after ` -- ` is split on `|`; each option is trimmed and must be non-empty. `yes/no`
  alone (case-insensitive) is the boolean set. Options are strings otherwise.
- Image attachments of the message are the image context (other attachments are ignored and the
  reply says so). Text before ` -- ` is the question. An optional blank line followed by
  `Context:` on its own line supplies the remaining text as the request context. The context
  is separate from the options, so ` -- ` and `|` inside it are ordinary data. It follows the
  existing 256 Ki-character request limit and experimental long-context threshold. Example:

  ```text
  /decide Which label? -- bug | feature

  Context:
  Paste the supporting text here.
  ```

  The runtime carries the context through the existing decision request and uses its length
  in the visible experimental notice. Without this block, command behavior stays unchanged.
- The notice row and the turn's response (its summary) read
  `Decision on "<question>": <choice> (<provider>/<model>)`, or `Decision failed: <message>`. Every
  failure that comes from the command itself (no ` -- `, empty option, too few or too many options,
  duplicates) ends with the usage line `Usage: /decide <question> -- <option> | <option> [| …]  or
  /decide <question> -- yes/no`. Nothing is added to the
  model's conversation history, so the next message does not see the decision unless the user
  quotes it.
- Not available in a subagent or workflow actor task (same rule as `/cd`).

## Experimental inputs (row 2608)

Image input and context longer than 32 KiB (`DECISION_EXPERIMENTAL_CONTEXT_CHARS`) are the **experimental** paths of a
typed decision, because models differ widely in how well they read images and long inputs. A decision that used either
says so in its notice row and summary: `Decision on "<question>": <choice> (<provider>/<model>) [experimental: image
input and long context; <confidence note>]`. The note is `confidence <n>%` when the model host reported a probability
(`DecisionResult.confidence`, read from the executor's provider metadata: the decision request asks the host for token
log-probabilities, so an OpenAI Chat Completions provider or the Orvlet Engine that answers them yields a real number), otherwise
`no confidence reported by this provider`: a
provider reply carries no probability Orvlet could honestly report, so none is invented. A decision that used neither
reads exactly as before. Verification: `apps/orvlet-cli/packages/core/test/typed-decision.test.ts`.

## `model.decide` in workflows

```ts
declare const model: {
  decide<T>(request: { question: string; options: DecisionOptions; context?: string;
                       images?: string[] }): Promise<{ choice: T; index: number }>;
};
```

- `images` are workspace-relative paths of image files, read through the workspace file system
  port with the same containment rule as `files.read`.
- The op is journaled like `files.read`: the recorded `{choice, index}` is replayed on resume.
- A failed decision rejects with a catchable `DriverError` whose message is the failure message.
- The snippet facade (`EvalWorkflowSnippet`) does not declare `model`, so a snippet using it fails
  to compile (TS2304); a driver without a decide port rejects the op ("model.decide is not available
  here.").

## Verification

- `apps/orvlet-cli/packages/core/test/typed-decision.test.ts`: option validation and limits, the
  request shape, exact reply parsing (fences, think blocks, extra keys, wrong spelling), `/decide`
  parsing, and the refusals before any request (images for a model without image input, an invalid
  option set, no model).
- `apps/orvlet-cli/packages/bootstrap/test/typed-decision-acp.test.ts`: `/decide` through a real ACP
  session, the provider adapter and a scripted server on 127.0.0.1 (schema and image in the request,
  one request only on an answer outside the options, usage error without a request).
- `apps/orvlet-cli/packages/bootstrap/test/typed-decision-workflow.test.ts`: the registry row and
  facades, a script using `model.decide` compiles and lowers to `__host.worldRead(…, "decide", …)`,
  `executeWorldRead` with a decide port (images read in the workspace) and its refusals.
- `apps/orvlet-cli/packages/cli/test/decide-exec.test.ts`: the built CLI's `orvlet exec "/decide …"`
  against a scripted server (no structured output: instruction only, fenced reply accepted).
- `apps/orvlet-cli/packages/bootstrap/test/typed-decision-real-provider.test.ts`: the same clauses
  against real local providers (env-gated per leg; skips without a port): instruction-only and
  JSON-schema-constrained providers answer the identical `/decide` prompt, a vision provider
  decides from an attached image, and a weak provider's out-of-set reply is refused after exactly
  one request. A recording loopback proxy captures the raw exchanges for the receipt.
