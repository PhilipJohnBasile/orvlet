# Stateless Responses turns and provider-bound reasoning items

Ledger row 1537. A Responses provider can be set to **Response storage: Off (stateless)**
(`api.requestOptions.responseStorage: "off"`, provider card, Request options). Every request of that
provider is sent with `store: false`, and the opaque reasoning items the provider returns are kept
with the conversation and sent back on later requests to the same provider, model, endpoint and
credential, so a tool round trip continues the model's reasoning without the provider storing the
response. Nothing else changes for providers without the option.

## Sources

Only documented public shapes are used:

- OpenAI reasoning guide (<https://developers.openai.com/api/docs/guides/reasoning>), sections
  "Keeping reasoning items in context" (pass back the reasoning items with the function call
  outputs; keep every item between the last user message and the function call output untouched),
  "Encrypted reasoning items" (in stateless mode a reasoning item carries `encrypted_content`) and
  the `store: false` / Zero Data Retention notes (`include: ["reasoning.encrypted_content"]` is still
  accepted for compatibility). The guide also states that persisted reasoning can be reused only
  within a model family.
- The reasoning item shape: `{ type: "reasoning", id, summary: [{ type: "summary_text", text }], encrypted_content }`
  (reasoning guide example and the recorded stream in
  `apps/orvlet-cli/packages/adapters/test/fixtures/openai-responses-reasoning/openai-reasoning-summary.stream.sse`).

## Behavior

- **Wire.** With the option the adapter passes `store: false` through the AI SDK
  (`providerOptions.openai.store`), which then sends each reasoning item in full
  (`id`, `encrypted_content`, `summary`) in its original position, before the function call it led
  to, instead of an `item_reference`. When `store: false` is active and reasoning is enabled in the
  effective model options, the adapter also explicitly attaches
  `include: ["reasoning.encrypted_content"]` (preserving any other `include` entries without
  duplicates) so newer or custom reasoning model IDs (for example `gpt-6` or gateway-aliased IDs)
  always request encrypted reasoning items instead of relying on the SDK's hardcoded reasoning-model
  allowlist. Non-reasoning models (whose resolved options contain no `reasoning` object) do not
  receive `include: ["reasoning.encrypted_content"]`. Without the stateless option the existing
  behavior is kept: stored reasoning is not referenced (some compatible servers refuse references)
  and no `store` field is sent.
- **Stateless replay cleanup (row 3321).** When building OpenAI Responses wire messages in
  stateless mode (`store: false`), each reasoning block is checked for a non-empty encrypted
  reasoning payload (`providerOptions.openai.reasoningEncryptedContent`). Blocks without encrypted
  content are omitted from replay, while multi-segment reasoning items sharing an `itemId` retain
  the segments that carry encrypted content (and preserve exact interleaved assistant `blockIndex`
  ordering with text and tool calls). A trailing `reasoning` block with no subsequent output or
  tool call in the same assistant message is stripped before serialization so OpenAI Responses
  never receives a dangling reasoning item without its required following item.
- **Recording (single owner: the model adapter).** Every reasoning event and non-streamed reasoning
  block that carries OpenAI item metadata (`providerOptions.openai.itemId` or
  `reasoningEncryptedContent`) is annotated with a binding under the Orvlet metadata namespace
  (`providerOptions.orvlet.openaiReasoningBinding`): provider id, model id, a digest of the
  configured base URL, a digest of the credential identity (the active named account, else the
  stored credential reference, else a digest of an inline key, else keyless) and `complete: true`
  on the block of an item the provider finished (`response.output_item.done`, or any block of a
  non-streamed reply). Digests are SHA-256 with a domain prefix, truncated; no credential or URL is
  stored in clear. Provider SDKs ignore the Orvlet namespace.
- **Persistence (Local Host session store).** The runtime stores a reasoning block's provider
  options as the reasoning part's metadata (`model-step-result-commit.ts`, and
  `cancelled-stream-persistence.ts` for a stopped stream) and rebuilds the block from it
  (`session-history-projection.ts`), so the item, its binding and its order survive a restart
  unchanged. No new table or migration.
- **Replay (projection before each request).** For a Responses provider, an opaque reasoning block
  is sent only when its recorded binding equals the request's binding and its item finished.
  Otherwise it is removed from that request (never rewritten into a summary, never turned into a
  reference) and the removal is logged (`model.openai_reasoning.removed`, with the message index and
  one reason: `unbound`, `other-provider`, `other-model`, `other-endpoint`, `other-credential`,
  `credential-pool`, `incomplete`). Model isolation is exact: Orvlet does not infer model families
  from names. A provider with a key pool never replays opaque reasoning, because a request may be
  sent with another account's key (specs/credential-pools.md). An assistant message left with no
  text and no tool call is dropped from that request; tool calls and results always stay.
- **Context management.** Orvlet's compaction replaces summarized messages with the summary; items
  in the summarized range are not replayed afterwards and no `previous_response_id` is invented.
  Retained messages keep their items byte for byte. Clearing old tool results (microcompaction)
  never touches results after the last user message while an assistant step after it carries a
  bound reasoning item (the guide's "keep every item since the last user message untouched").
  Orvlet does not call the standalone `/responses/compact` endpoint.
- **Incompatibility.** A provider that refuses a replayed item (for example a 400 about encrypted
  content) fails the request visibly with the provider's message. Orvlet does not retry it, does
  not silently strip the item and resend, and does not change the retention setting. Changing
  model, provider, endpoint or account is the explicit way to start without the old items.
- **Cancellation.** An item whose stream ended before `response.output_item.done` is stored as it
  arrived but never replayed (`incomplete`).
- Zero Data Retention is an account property; `store: false` does not claim it.

## Acceptance

- `apps/orvlet-cli/packages/adapters/test/openai-stateless-reasoning-row1537.test.ts`: the
  recorded stream through the real adapter, the reasoning parts written to and read back from a
  reopened session database, the next request's exact item, order and `store: false`; every
  removal reason; no change without the option; a refusal fails once.
- `apps/orvlet-cli/packages/adapters/test/replayOrderingAndResponses.row3321.test.ts`: explicit
  `include: ["reasoning.encrypted_content"]` for stateless reasoning models (including custom/new
  model IDs such as `gpt-6`), omission for non-reasoning models and non-stateless providers,
  multi-segment encrypted-content retention, dangling trailing reasoning removal, and preservation
  of binding isolation and visible refusal without silent retry.
- `apps/orvlet-cli/packages/core/test/microcompact.test.ts`: the protected current turn.
- `tests/openai-responses-stateless-websocket-built-cli-rows1537-1498.test.ts`: the built agent
  over stdio against the Responses fixture (HTTP and WebSocket): tool round trip, agent restart and
  resume, model switch and back, `/compact`.
- Not covered locally: a live OpenAI account (owner step: run the built-agent test against
  `https://api.openai.com/v1` with a reasoning model and Response storage Off, and confirm the
  provider accepts the replayed items after a restart).
