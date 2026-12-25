# Anthropic 5.x request compatibility

## Goal

Requests to Claude Fable 5.1, Claude Mythos 5.1, Claude Opus 5.5 and Claude Sonnet 5.5 (and later
5.x point releases) never carry a request shape these models reject, and replayed thinking survives
whenever the API allows it. Earlier models (Claude 4.x, Claude Opus 5, Claude Sonnet 5, Claude
Fable 5) keep their current requests byte for byte.

This is a request-shape rule, not a catalog: nothing is preselected, listed or recommended.

## What the API does (sources)

Confirmed on 2026-09-30 against:

- https://platform.claude.com/docs/en/release-notes/overview — model ids `claude-fable-5-1`
  (2026-09-01), `claude-opus-5-5` (2026-09-22), `claude-sonnet-5-5` (2026-09-28). Forced
  `tool_choice` (`any`, `tool`) returns 400 on all three, and the Fable 5.1 entry names Claude
  Mythos 5.1 too ("On Claude Fable 5.1 and Claude Mythos 5.1, `tool_choice` types `any` and `tool`
  aren't supported"); `auto` and `none` are unchanged.
- https://platform.claude.com/docs/en/build-with-claude/thinking and
  https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting —
  `thinking: {type: "enabled"}` and `{type: "disabled"}` return 400 on Fable 5.1, Mythos 5.1,
  Opus 5.5 and Sonnet 5.5. Omitting `thinking` (or `{type: "adaptive"}`) runs adaptive thinking and
  `output_config.effort` sets the depth. Only Sonnet 5.5 accepts `{type: "between_tools"}` (no
  up-front thinking), and only at effort `high` or below.
- https://platform.claude.com/docs/en/build-with-claude/preserved-thinking — Fable 5.1, Opus 5.5
  and Sonnet 5.5 run the prefix check on replayed thinking ("Claude Mythos 5.1 and models before
  Claude Fable 5.1 don't run the prefix check"): a block stays valid only while the `system` prompt,
  the `tools` and every earlier message are unchanged. Accounts created on or after 2026-08-31 get a
  400 by default; older accounts are not enforced unless the request sets
  `thinking.block_binding.prefix_mismatch_behavior`. With the `thinking-binding-controls-2026-08-01`
  beta (Claude API, Amazon Bedrock, Google Vertex AI) and `prefix_mismatch_behavior: "drop_block"`
  the API drops mismatched blocks instead of failing, on every account. On Sonnet 5.5
  `block_binding` works only with adaptive thinking (400 with `between_tools`). `drop_block` drops
  the failing block and every thinking block after it. With the beta header every response of a
  thinking-capable model carries `input_transformations` (on `message_start` when streaming), and
  each dropped block is listed as `{type: "thinking_dropped", path: "messages.<i>.content.<j>",
  reason: "prefix_binding_mismatch"}` (`model_binding_mismatch` for another model's block); without
  the header the drop is silent (checked 2026-10-14). Blocks the current
  model cannot read (another model's) are dropped without an error: "Keep sending the full history
  on every request, thinking blocks included, and let the API drop what the current model can't
  read."
- https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages —
  mid-conversation system messages work on Fable 5.1, Mythos 5.1, Fable 5, Mythos 5, Opus 5.5,
  Opus 4.8, Opus 5 and Sonnet 5.5 ("This feature is not available on Claude Sonnet 5"). Tool
  changes by reference (`tool_addition` / `tool_removal` blocks in a `role: "system"` message,
  naming a tool declared in `tools` with `defer_loading: true`) need the
  `mid-conversation-tool-changes-2026-07-01` beta and work on the Claude API, Amazon Bedrock and
  Google Cloud. "Adding a tool without `defer_loading: true` changes the prefix and invalidates
  earlier thinking."

## Which models follow these rules

Each model has **Anthropic request rules** in its settings (Settings → Models → the model →
Anthropic request rules), stored as `properties.anthropicRequestRules` in the model's personal
configuration:

| Value | Meaning |
|---|---|
| absent / `auto` | Decided by the Auto rule below |
| `5x` | Always apply the 5.x rules |
| `earlier` | Never apply them (requests are sent as for earlier Claude models) |

Configurations without the field parse unchanged and mean Auto. Restoring the recommended
configuration removes it with the other manual values.

**Auto rule** (`resolveAnthropicRequestRules` in `@orvlet/shared/model-config`) needs both:

1. The model id contains `claude-` followed by `fable`, `mythos`, `opus` or `sonnet`, then `-5`,
   then `.` or `-` and a point release of one or two digits (1–99) not followed by another digit;
   or it is one of the aliases `claude-fable-latest`, `claude-mythos-latest`, `claude-opus-latest`,
   `claude-sonnet-latest` (which currently resolve to these models).
2. The provider's base URL is not on this Mac or the local network (`isLocalNetworkHost`): a model
   served locally is a local model even when its name mentions Claude (for example an Ollama
   `hf.co/…/claude-sonnet-5-1-distill:Q4_K_M`).

It matches `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-1`, `anthropic/claude-opus-5.5`
(OpenRouter), `claude-opus-5-5[1m]`, Amazon Bedrock ids (`anthropic.claude-opus-5-5-v1:0`, the
cross-region `us.`/`global.` profiles, and a system inference-profile ARN that contains one), and
Google Vertex AI ids (`claude-opus-5-5`, `claude-opus-5-5@20260922`). It does not match
`claude-opus-5`, `claude-sonnet-5`, `claude-fable-5`, dated Claude 5 ids
(`claude-opus-5-20260401`, `anthropic.claude-opus-5-20260401-v1:0`, `claude-opus-5@20260401`) or
any 4.x model. An **application inference-profile ARN** (`arn:aws:bedrock:…:application-inference-profile/…`)
names no model, so it is never matched: set the rules to Claude 5.x for such a model, and for a
gateway alias or a local proxy to Claude 5.x; set Earlier for a matched model that is not one.

**History binding** (the prefix check) applies to models under the 5.x rules except those whose id
names Mythos, because Claude Mythos 5.1 does not run the prefix check.

**Endpoints with beta controls**: the Anthropic Messages format sent to `api.anthropic.com`, or to
Amazon Bedrock or Google Vertex AI through their credential sources
(`specs/cloud-provider-credentials.md`; Bedrock receives the betas as `anthropic_beta` in the body).
Other Anthropic-compatible endpoints (gateways, proxies) may not forward beta headers or new fields,
so they never receive them.

## Rules

### Forced tool choice

Orvlet never sends `tool_choice` `any` or `tool` to a model under the 5.x rules, on any API format.

- `ModelRequest.toolChoice` (`auto`, `none`, `required`, `{type: "tool", toolName}`) reaches the
  provider for every model; `auto` and `none` are sent unchanged.
- For a 5.x model, `required` and `{type: "tool"}` are sent as `auto` plus one appended user
  instruction naming the tool(s) ("Respond only by calling the `X` tool. …"). Appending keeps the
  history before it unchanged.
- The reply is valid when it calls at least one tool and every call is to an allowed tool (the
  named tool, or any offered tool for `required`).
- An invalid reply is retried **once**, visibly: the runtime logs a warning naming the model and
  the tool, and the retry is its own model request (status events, request inspector, usage and
  cost). The retry appends a firmer instruction in place of the first ("Respond only by calling …
  now; a reply without that tool call cannot be used."); the invalid reply is not shown to the
  model. Each attempt still follows the normal model retry policy (for example a 429 or a network
  error is retried by the runner as for any request); the fallback adds at most one attempt.
- If the retry is also invalid the request fails with a non-retryable error: "<model> did not call
  the required tool `X`, even after one retry. This model does not accept forced tool use
  (tool_choice), so Orvlet asked for the tool in the prompt instead."
- The result names the instruction that produced the accepted reply in `appendedMessages` (on
  `ModelTextResult` and on the stream's `finish` event). A caller that keeps the reply in a
  conversation appends these messages before it, so the history stays append-only and the reply's
  thinking stays valid on the next turn.
- The runtime carries `appendedMessages` through both streaming and non-streaming results.
  Its existing assistant commit path adds them once, immediately before the accepted assistant,
  to both canonical history and the current request history. Refusal retries, confidence pruning,
  stream-rule discards and cancelled requests never commit their adapter instructions. Output-limit
  continuation uses the same assistant commit path after restoring the actual request entries.
- The accepted assistant stores these messages in its own metadata, so reopening or rewinding a
  task restores them immediately before that assistant. Hydration validates the messages against
  the model-message contract and fails closed on malformed metadata. Accepted tool-call assistants
  save this metadata before tool execution, so a later tool interruption preserves the request.
  The `adapter_request` source keeps the instruction in its causal position during provider
  projection, without moving it among legacy reminders. They remain synthetic input,
  never a new real-user turn or a separate visible transcript row. Existing records without this
  metadata retain their existing behavior; no migration or fabricated historical instruction is added.
- A streamed request with a forced choice is buffered per attempt and its events are released only
  after validation, so an invalid first reply never reaches the conversation. The first attempt's
  token usage is added to the usage the retry reports, so cost and budgets count both.
- As a last guard, the Anthropic Messages body of a 5.x model is checked just before it is sent: a
  `tool_choice` of type `any` or `tool` that still reached it is replaced by `auto` and a warning is
  logged.

### Thinking configuration

- Orvlet's reasoning levels map to `thinking: {type: "adaptive"}` and `output_config.effort` for
  these models (builtin model API rules, which accept Vertex's `@version` suffix). Claude Sonnet
  5.5 through Anthropic Messages also offers the `disabled` level, sent as
  `thinking: {type: "between_tools"}` without an effort field (its default effort is `high`, which
  `between_tools` accepts).
- Just before sending, the body of a 5.x model is checked: `thinking.type` `enabled` or `disabled`
  (for example from a personal reasoning-level map written for earlier models) is removed, so the
  model runs adaptive thinking at the requested effort, and a warning names the removed value.
- Earlier models keep their maps (`disabled` still turns thinking off on Claude 4.x, Opus 5 and
  Sonnet 5).

### Mid-conversation system messages

Claude Sonnet 5.5 through Anthropic Messages is marked as supporting mid-conversation system
messages (builtin model API rule, cited above), like Opus 5.5 and Fable 5.1 already were, so
Orvlet's reminders reach it as `role: "system"` messages.

### Replayed thinking blocks

Thinking is always passed back as it was returned, and for a model with history binding it is
protected in one of two ways:

- **API drop (endpoints with beta controls, adaptive thinking).** The request carries
  `anthropic-beta: thinking-binding-controls-2026-08-01` and
  `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` (with
  `thinking: {type: "adaptive"}` added when the body had no `thinking`, which is these models'
  default). The API drops exactly the blocks whose history changed, on old and new accounts alike,
  and Orvlet removes nothing itself. This is never sent with `between_tools` (Sonnet 5.5's
  disabled level), which rejects `block_binding`.
- **Client check (every other case: gateways, proxies, and `between_tools`).** Every thinking block
  a 5.x model returns is recorded with a digest of the request prefix it was produced after: the
  tools sorted by name (name, description, input schema, strict flag, provider-native
  declaration) and every message sent before the reply (role, content, tool calls and results,
  reasoning signatures), ignoring cache markers and the local provider/model tags. The digest is
  stored with the block's provider metadata (`orvlet.thinkingPrefix`), persisted with the
  conversation and restored by the session history hydrator, so it survives a reload. Before a
  request, an assistant message's signed or redacted thinking is kept only when its recorded
  digest equals the digest of the prefix it is sent after now; otherwise that message's thinking is
  removed (text and tool calls stay), which also changes the prefix of every later block. A block
  without a recorded digest (an earlier build, another model before the rules applied) is unproven
  and removed.
- **Model switch.** For a model with history binding, thinking produced by other models is no
  longer removed before the request: the API drops what the current model cannot read, and the
  reasoning is back if the conversation returns to that model. Models without history binding keep
  the existing cross-model rule.
- The check and the digests run on the history the model sees: private `!!` rows are removed by
  `modelVisibleMessages` before a request is built.
- If the API still rejects replayed thinking with a 400, the existing one-time signature repair
  (strip all signed thinking from that request copy and retry once, retry reason
  `reasoning_signature_repair`) recognizes the 5.x wording. When that repair retry runs on a
  history-bound 5.x model (both non-streamed `generateText` and streamed `streamText`), the runner
  recomputes the reply's `orvlet.thinkingPrefix` digest over the repaired prefix actually sent on
  the retry (and client-check removal uses the same ordered block normalization as signature
  repair), so the next turn's `signedReasoningReset` prefix matches without loosening mismatch
  checks when earlier messages or tools change.

### Deferred tools

Tool search (`specs/provider-neutral-models.md` "Tool search") loads connected MCP, plugin and
extension tools on demand. Each load used to append the tool to `tools`, which changes the prefix:
every earlier thinking block was invalidated and the prompt cache restarted.

For a model under the 5.x rules on an endpoint with beta controls, while tool search is active:

- `tools` declares every deferrable tool from the first request, in the fixed tool order, with
  `defer_loading: true`; the list stays the same while the connected servers stay the same.
- When tools are loaded (a ToolSearch result, a direct call by name, automatic selection at the
  start of a turn), one entry naming them is added to the conversation history at that point
  (append-only) and sent as a `role: "system"` message with one `tool_addition` block per tool
  (`{"type": "tool_reference", "name": …}`), with the `mid-conversation-tool-changes-2026-07-01`
  beta. It is placed after a user or tool-result message and before the next reply, as the API
  requires.
- A tool already loaded when the history no longer shows its addition (after compaction, a
  rewind or a reload) is added again the same way.
- The entries are never sent to other models: a session that switches to another provider or model
  sends the loaded tools in `tools` as before, and the entries are left out of its requests.
- Other providers and models are unchanged: loaded tools are appended to `tools`.

### Per-turn reminders

Replayed thinking stays valid, and every provider's prompt cache keeps working, only while the
history before it never changes. Every reminder Orvlet adds during a turn is therefore stored in the
running conversation's history where it was first sent and never moved or removed, for every
provider. The per-request sources (`SYSTEM_REMINDER_PER_REQUEST_SOURCES`):

| Source | How it enters the history |
|---|---|
| `always_instructions` | Added at the turn's first model step: at the first turn, when the text changed, when the last copy is gone (compaction, rewind), and otherwise every 5 user turns (`specs/personalization.md`) |
| `capability_selection` | Added at the turn's first model step when something was selected |
| `runtime_mode`, `plan_mode_exit`, `output_style` | Committed to the history by the turn loop when due |
| `hook_context` | Added to the history by the hook runner |
| `date_change`, `referenced_session_context`, `relevant_memory` | Added to the history at the start of a turn (`relevant_memory`: `specs/memory-auto-recall.md`) |
| `model_anomaly`, `stream_rule`, `review_feedback` | Committed to the history when raised |
| `prompt_attachment` | Stored with the user message it belongs to (restored by the hydrator) |
| `incoming_message` | Rendered from the stored incoming message each time, identically |
| `diagnostics` | Not produced by the runtime today |

`always_instructions` and `capability_selection` were the two sent with each request of a turn and
dropped afterwards; they are now stored like the others. Reminders live in the running session's
history: a session reloaded from storage rebuilds its history without the runtime-only reminders,
so the first request after a reload has a different prefix before them (the API drops, or the
client check removes, thinking produced after them) and starts a new prompt cache.

### Errors

A 400 for one of these reasons is reported in English, naming the setting, instead of "Provider
rejected the model request.", and is not retried again:

- forced tool choice: "The model rejected forced tool use (tool_choice "any" or "tool"). Set
  Anthropic request rules to Claude 5.x for this model in Settings → Models so Orvlet sends
  tool_choice "auto" with an instruction instead."
- `thinking.type` `enabled`/`disabled`: "The model rejected the thinking setting "<type>"
  (thinking.type). Set Anthropic request rules to Claude 5.x for this model in Settings → Models,
  or choose a different reasoning level."
- `between_tools` not supported, or an effort above `high` with it: "The model rejected thinking
  type "between_tools" (the disabled reasoning level). Choose a different reasoning level for this
  model."
- replayed thinking bound to a changed history (after the one repair retry): "The model rejected
  thinking blocks replayed from earlier in the conversation because the history changed
  (compaction, rewind, an edit or a model switch). Set Anthropic request rules to Claude 5.x for
  this model in Settings → Models so Orvlet removes them."

## Ownership and boundaries

- The preference and the Auto rule live in `@orvlet/shared/model-config` and are carried by the
  provider model configuration (`packages/provider`); the UI edits them in the model editor.
- The agent's model adapter (`apps/orvlet-cli/packages/adapters/src/model`) owns every request
  change: the forced-tool fallback wraps the model executor, the prefix digests run where the
  Anthropic history is projected, and a fetch layer under the reasoning-level map adds the beta
  controls, `tool_addition` blocks and the body guard. The error wording is part of failure
  classification.
- The runtime (`apps/orvlet-cli/packages/core`) owns the conversation history: per-turn reminders
  and tool-addition entries are committed there. It learns whether the model takes deferred tools
  from `Model.deferredToolActivation`, which the adapter sets.
- No hidden network retries: the forced-tool retry and the signature repair are each at most one
  logged extra request.

## Verification

- `tests/anthropic-5x-compatibility.test.ts` runs the real model adapter, with each model's
  configuration resolved from the builtin catalog, against a fake Anthropic Messages server on
  127.0.0.1 (`tests/support/anthropic5xFakeServer.ts`) that records requests, signs each thinking block with a hash of the wire prefix it
  answered, rejects the forbidden shapes with the documented 400 messages, and implements
  `drop_block` like the API (including the `input_transformations` report under the beta). It covers the Auto rule (ids, aliases, local endpoints, Bedrock and
  Vertex forms) and the override, forced tool → `auto` with an instruction, the retry wording, one
  logged retry, `appendedMessages` and the final error, the thinking mapping, the beta controls on
  the Claude API (and not on a gateway or with `between_tools`), the client check after
  compaction, an edit and a changed system prompt, thinking kept across a model switch, Mythos 5.1
  without history binding, order-insensitive tool digests, Claude 4.x requests unchanged, the error
  texts, the one-time signature repair, and deferred tools declared with `defer_loading` and
  activated with `tool_addition`.
- `apps/orvlet-cli/packages/bootstrap/test/v4-append-only-reminders.test.ts` runs the real protocol
  agent against a fake Anthropic server (a gateway, so the client check runs): thinking replayed
  per request went from `[0, 1, 0, 0]` before the reminders were stored to `[0, 1, 2, 3]` over three
  turns with no rejected replay, each request's messages are a prefix of the next, and after the
  agent is restarted and the session reloaded, the next request replays the earlier thinking (the
  digests survive the hydrator).
- `apps/orvlet-cli/packages/core/test/deferred-tool-activation.test.ts` covers the tool list and
  the addition entries in the runtime.
- `packages/ui/test/modelPromptProfile.test.ts` covers storing and clearing the setting.

- `tests/anthropic-5x-live-row-1387.test.ts` is the live acceptance check. It is skipped unless
  `ORVLET_LIVE_ANTHROPIC_API_KEY` is set, and then sends, through the same real model adapter and
  the builtin catalog's configuration, to `https://api.anthropic.com` (model
  `ORVLET_LIVE_ANTHROPIC_MODEL`, default `claude-sonnet-5-5`): one forced-tool request (must go out
  as `tool_choice` `auto` with the instruction and return the tool call), the no-thinking requests
  (Sonnet 5.5's `between_tools` level, and a personal `thinking: {type: "disabled"}` map that the
  guard removes), and the edited-history requests twice — once on the Claude API (beta controls,
  `drop_block`, the stale block passed back) and once configured as a gateway that forwards to the
  same API (client check, the stale block removed) — each after an unchanged-history request that
  replays the thinking. Every request must be answered 200 without a repair retry. On the Claude API
  the API's own report decides what happened to the replayed thinking: `input_transformations` must
  list no `thinking_dropped` block after the unchanged history and must list the stale block (by its
  `messages.<i>.content.<j>` path in the request Orvlet sent) after the edit. Two raw control
  requests (`tool_choice` `any`, `thinking` `disabled`) bypass Orvlet and record whether the API
  still rejects those shapes; they are recorded, not asserted. A credential-free evidence JSON
  (status, `request-id`, wire `tool_choice`/`thinking`/betas, thinking blocks sent) is written to
  `ORVLET_ROW1387_EVIDENCE` or the temp directory. `ORVLET_ROW1387_REHEARSAL=1` runs the same file
  against the fake server in `tests/support/anthropic5xFakeServer.ts` to check the harness offline;
  a rehearsal is never live evidence.
- `tests/anthropic-5x-live-built-cli-row-1387.test.ts` runs the same live gate through the built
  agent as the desktop Local Host starts it (`orvlet.cjs app-server --stdio --surface desktop`),
  driven over stdio by the v4 test Host, with the Anthropic template at `https://api.anthropic.com/v1`
  and the key supplied by the Host per request in memory (`interaction/requestProviderRuntimeHeaders`),
  never written to disk. Four real turns: adaptive thinking with the binding controls; an
  unchanged-history turn whose replayed thinking the API must keep; a switch to plan mode (the system
  prompt or tools change before every earlier block) after which the stale blocks are passed back and
  the API must report dropping them; and the `disabled` level sent as `between_tools`. Every model
  request must be accepted and none may carry `tool_choice` `any`/`tool` or `thinking`
  `enabled`/`disabled` (the built agent has no product path that forces a tool; the adapter check
  above covers the forced-tool fallback). The agent reaches the API through its own proxy and
  custom-CA settings (`ORVLET_HTTP_PROXY`, `ORVLET_AGENT_CA_CERT`) and
  `tests/support/anthropicRecordingProxy.ts`, which accepts only `api.anthropic.com`, terminates TLS
  with a throwaway CA, records a credential-free summary of each request and response (wire
  `thinking`, betas, system/tools digests, thinking-block paths sent, `input_transformations`,
  `request-id`) and forwards it unchanged. Same skip, rehearsal and evidence rules
  (`ORVLET_ROW1387_CLI_EVIDENCE`); it also needs the built CLI.
- `tests/anthropic-recording-proxy-row-1387.test.ts` (offline, always runs) checks that
  instrumentation: the agent's proxy fetch reaches `api.anthropic.com` through it, the body and
  credential are forwarded unchanged, no credential is recorded, `input_transformations` is read from
  streamed and JSON answers, and other hosts are refused.
- These test files and their support files are type-checked by `pnpm typecheck`
  (`tests/tsconfig.anthropic-5x.json`).

Not verified: a live request to the real models (the live checks above need an owner's API key),
Bedrock or Vertex, the packaged Electron app's own Host process (the built agent above is the
process it starts), and the desktop model editor rendered in a real Electron window.
