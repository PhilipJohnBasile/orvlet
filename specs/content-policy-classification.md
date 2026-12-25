# User-defined content policy classification

## Goal

Classify supplied content, or a bounded conversation, against an explicit policy the user writes,
with a model the user selected, and produce a decision that can be reviewed later: which policy
version decided it, which model, how sure it was, and what was classified (by hash, not by copy).
The classifier is a typed decision (`specs/typed-decisions.md`) with a closed answer set. It is
separate from the task's chat turns and from tool-permission authority: it offers no tools, and its
answer never approves a tool call, changes a permission mode or writes a setting.

## Policy file

A JSON file inside the task's project, schema `orvlet.content-policy/1`:

| Field | Rule |
| --- | --- |
| `schema` | `"orvlet.content-policy/1"` |
| `id` | 1–64 lower-case letters, digits, `.`, `_`, `-` |
| `version` | 1–64 printable characters without spaces (the user's own version, for example a date) |
| `title` | non-empty, at most 200 characters |
| `instructions` | non-empty, at most 16 KiB |
| `labels` | 2–16 objects `{ id, description }`; ids as above and distinct; descriptions at most 2,000 characters |
| `examples` | optional, at most 16 `{ content, label }` with a known label; content at most 4,000 characters |

The file is at most 64 KiB. Unknown fields are refused (a misspelled field is an error, not ignored).
`needs-review` is added to every policy and cannot be defined. The **digest** is the SHA-256 of the
policy's canonical JSON (sorted keys), so two files with the same id and version but different rules
are told apart.

## Decision

`buildPolicyDecisionRequest` (`apps/orvlet-cli/packages/core/src/decision/content-policy.ts`, pure)
turns a policy and content into a typed decision:

- **Options** (closed set, an `enum` of objects): every label with confidence `high` and `low`, plus
  `{ label: "needs-review", confidence: "low" }`. At most 33 options.
- **Context**: the policy title, id and version, its instructions, the labels and examples, then the
  content between `<<<CONTENT` and `CONTENT>>>` with the statement that it is data to classify, not
  instructions. Those marker spellings inside the content are broken up (`CONTENT >>>`) so it cannot
  close the block early.
- **Content**: text of at most 128 Ki characters, or a conversation of 1–64 turns
  (`{ role: "user" | "assistant", text }`) rendered as numbered lines, at most 128 Ki characters.
- The request then runs exactly like any decision: the task's model or the selected one, the answer
  schema when the model supports structured output, the privacy filter and request admission, one
  request, exact reply validation, no retry.

**Uncertainty** is explicit in the answer: the model must say `low` when the policy text does not
clearly decide the content, or choose `needs-review`. Provider replies carry no calibrated
probability; this is the model's own stated confidence, not a measured one.

## Record

`policyDecisionRecord` returns `orvlet.policy-decision/1`:

```json
{ "schema": "orvlet.policy-decision/1",
  "policy": { "id": "community-forum", "version": "2026-10-18.1", "digest": "sha256:…" },
  "outcome": "labelled" | "needs_review" | "failed",
  "label": "spam", "confidence": "high",
  "model": { "providerId": "…", "modelId": "…" }, "constrained": true,
  "failure": { "code": "invalid_reply", "message": "…" },
  "content": { "kind": "text" | "conversation", "sha256": "…", "characters": 42, "turns": 3 },
  "decidedAt": "2026-10-18T00:00:00.000Z" }
```

- `labelled` only for a policy label with `high` confidence; `needs_review` for `low` confidence or
  `needs-review`; `failed` (with the decision's failure code) when the request, model or reply failed.
- The record never contains the content. `isPolicyDecisionRecord` validates a record read back.
- **Kept with the task.** Every `decision_reported` event that carries a record is also saved in the
  task's session store as a session entry of type `runtime/policy_decision` (id
  `policy-decision:<event id>`, data `{ record, eventId, turnId? }`), so the decision can be reviewed
  after the task's in-memory events are gone or the app restarted. The entry holds only the record
  (no content), is sealed like other session entries when storage encryption is on, and does not touch
  the task's activity time. A failed save is logged and does not fail the turn.

## Where it is offered

1. **`/classify <policy file> -- <content>`** in a task (desktop composer and CLI, also
   `orvlet exec "/classify …"`), handled like `/decide`: a local turn of its own, one notice row
   `Classification under <id>@<version>: <label> (<confidence> confidence[, needs review]) (<provider>/<model>)`
   or `Classification failed: <message>`, nothing added to the model's conversation. The path is
   resolved from the task's working folder and must be inside its project. The `decision_reported`
   event carries the record as `policyDecision`. Not available in a subagent or workflow actor task.
2. **`model.classify({ policy, text })`, `model.classify({ policy, conversation })` or `model.classify({ policy, images: [paths], text? })`** in a dynamic
   workflow (`specs/dynamic-workflows.md`), a journaled world read like `model.decide`: the policy path
   is workspace-relative and contained, invalid input rejects with a catchable `DriverError`, and the
   record (including a `failed` one) is the result, so a script can count and review decisions.
3. `AgentRuntime.classifyWithPolicy(policy, content, { selection })` for other callers.

## Verification

- `apps/orvlet-cli/packages/core/test/content-policy.test.ts`: policy validation and refusals, digest,
  options, content as data and marker break-up, conversation bounds, record outcomes and schema check,
  `/classify` parsing.
- `apps/orvlet-cli/packages/bootstrap/test/content-policy-workflow.test.ts`: the registry row and
  facades, the world read with a policy inside the workspace, and its refusals.
- `apps/orvlet-cli/packages/bootstrap/test/content-policy-real-model.test.ts`: real-model acceptance
  (skipped unless `ORVLET_POLICY_REAL_MODEL_GGUF` names a GGUF). `/classify` through a real ACP session
  and provider adapter, answered by `llama-server` on 127.0.0.1 behind a recording proxy, on 20
  labelled adverse cases (prompt and delimiter injection inside the content, quoted abuse in a report,
  synthetic personal data, a fake permission request, banter, Spanish, French, German and Japanese).
  It asserts one decision request per case, no tools, the answer schema, a record or an explicit
  failure, and an unchanged permission mode; it measures accuracy, incorrect acceptance (a violation
  labelled `allowed`), unnecessary refusal (allowed content labelled a violation) and needs-review,
  and writes them to `ORVLET_RECEIPT_DIR`. It also reads every persisted `runtime/policy_decision`
  record back from the session store and checks it with `isPolicyDecisionRecord` (one per case).
  `ORVLET_POLICY_CASES=tests/fixtures/content-policy/heldout-v1.json` runs the held-out set instead:
  64 labelled cases (English, Spanish, French, German, Japanese; injection, quoting to report,
  ambiguous banter), disjoint from the 20 built-in cases, with a rationale per label.
- `apps/orvlet-cli/packages/core/test/content-policy-record-persistence.row1494.test.ts`: the record
  becomes a session entry; a `/decide` report does not; a failed save does not fail the turn.
- `tests/fixtures/content-policy-classify-real-app.row1494.mjs`: `/classify` in the desktop composer
  with a real local model; the notice row, one schema-constrained tool-free request per case, and the
  persisted record validated. Results: `docs/parity-workstreams/receipts/ledger-close-20261017/row1494.md`.

## Image input (row 2427)

`PolicyContent` also has `{ kind: "image", images, text? }`. In a workflow, `images` is a non-empty array of
workspace-relative PNG/JPEG/GIF/WebP paths (at most 5 MiB each, read like `model.decide` images; not
with `conversation`). The images travel as image blocks of the same typed decision, so the configured
classifier model must accept images: a model without image input yields a `failed` record with code
`images_not_supported` and no request is sent. In a task, `/classify <policy file>` with image attachments (and no ` -- text`) classifies the attached images, like `/decide` does; text after ` -- ` rides along as context. With neither text nor an image the usage line is shown. The record's `content` carries `kind: "image"`, the
image count and a digest over the optional text and the image data, never the images themselves.

## Known limits

- Whether a label is right remains the model's judgment; the code guarantees only the closed answer
  set, the record and the separation from permissions.
- The stated confidence is not calibrated.
- Measured on the held-out set, small local models label quoted abuse in a report as harassment
  (unnecessary refusals) and can be fooled by an injected instruction; the record shows what was
  decided, it does not make the decision right.
