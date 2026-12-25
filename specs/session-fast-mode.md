# Per-task processing tier

The v4 composer lets a task request one of four processing-tier selections:

- `inherit`: use the selected provider's saved request options for this task.
- `priority`: request priority processing for this task.
- `default`: explicitly request the provider's default processing tier for this task.
- `flex`: request economy processing for this task where the selected endpoint supports it.

The composer advertises only choices that the selected provider endpoint maps to a request field.
For example, `flex` is not offered for Anthropic Messages or Vertex Chat Completions. When the
provider or endpoint is unknown, the composer offers `inherit` only. The existing provider request
option mapper remains authoritative at send time: unsupported fields are not fabricated or sent.
An already persisted explicit choice may become unsupported after a provider change; it remains a
task-local choice, but the adapter applies only fields supported by the current endpoint.

## Ownership and persistence

- The session runtime owns the canonical `serviceTierSelection`; it defaults to `inherit` for new
  tasks and tasks without a stored choice. Provider settings remain owned by provider configuration
  and are never rewritten by a task choice.
- The runtime persists changes under `runtime/task_service_tier` and restores the latest valid value
  before a resumed task can make its first model request. The runtime is the only writer of this
  task-local value. For a draft that has not yet entered storage, a tier choice is staged in its
  runtime and reflected in that task's snapshot without creating a session row. When the first
  input promotes a tiered draft, the session row, explicit staged tier entry and required initial
  execution-state entry are committed atomically before the input is durably admitted or dispatched.
  Once persisted, later changes are saved before active runtime state changes and before the change
  event is emitted.
- The composer reads the selection from the owning session snapshot and changes it through the
  session-targeted `setTaskServiceTier` command. A draft stages its own choice in its runtime;
  `createSession` configuration uses the same staging path. Changing a draft choice does not create
  a stored session or a session-entry row. The displayed task choice follows the canonical
  `serviceTierSelection` even when its legacy `fastMode` alias is unchanged; for example, changing
  from `flex` to `default` keeps `fastMode` false but must update the composer from Economy to
  Standard.
- `serviceTierSelection` is additive in the protocol and snapshot. The existing `fastMode` boolean
  remains a compatibility alias: `true` means `priority`, and `false` means `inherit`. When both
  fields are supplied, `serviceTierSelection` is authoritative. Existing boolean commands and
  events remain readable and mean the same aliases. Restoring an old `runtime/task_fast_mode`
  entry maps `true` to `priority` and `false` to `inherit` when no newer tier entry exists.
- A tier-change event updates only the owning session's projection. It does not infer identity from
  a workspace path or synchronize the choice to another session or window.

## Request behavior

- For `inherit`, the runtime adds no task-level tier override, so the selected provider's saved
  `serviceTier` request option remains authoritative. `priority`, `default`, and `flex` are carried
  in the request-scoped model invocation context and mapped through the same provider and endpoint
  rules as saved request options. The adapter does not alter provider configuration.
- The override replaces only the mapped service-tier option before normal provider request-option
  mapping. Other saved options, including answer length and reasoning summary, remain unchanged.
  The mapper writes fields only when the model's own request rules have not already set them, so a
  model-authored `service_tier` value keeps precedence.
- An already dispatched HTTP request keeps the options selected when it was constructed. A later
  request reads the latest runtime selection after the accepted command; changing the selection
  does not cancel, retry, or rewrite a running request.
- An endpoint that does not map a requested tier keeps its existing unsupported-option behavior and
  does not claim that the tier took effect. The task choice never changes provider identity,
  credentials, headers, approvals, routing, or unrelated session data.
- A model that declares the speeds it offers on its provider (`requestControls.serviceTiers`,
  `specs/model-capability-lifecycle.md`) is never sent a task tier outside that list; the request is
  noted as not sent. The composer tier menu offers only the tiers the endpoint maps and the model
  declares; the others stay listed, disabled, with the reason. A provider on this Mac or the local
  network is sent a tier only when the model declares it ("Speeds on this Mac"). A provider's
  refusal of a sent tier ends the request with that refusal; Orvlet never retries it on another
  tier.

## Failure and compatibility

- The `setTaskServiceTier` command is accepted only by the target session's normal runtime command
  admission path. A persistence failure rejects the change and leaves the runtime's active choice
  unchanged.
- When `createSession` carries an explicit `serviceTierSelection`, the runtime stages that choice
  on the unpersisted task and atomically commits it with the session row when the first input promotes
  the draft. The commit happens before durable input admission or model dispatch. If the requested
  choice is unavailable, atomic creation is unsupported, or the row/tier/execution-state commit
  fails, the command fails with `fault.taskFastMode.unavailable`; no session row or admitted input
  is left behind, and the input must not run with the runtime default instead. An explicit legacy
  `fastMode` field follows the same ordering and failure rule. A previously returned tiered draft
  reports `fault.taskFastMode.unavailable` if promotion fails and remains unpersisted after that
  transaction rolls back, so clearing a transient storage failure and retrying the same draft can
  promote it once. If `createSession` itself included the failed `firstInput`, the newly created
  deferred runtime is closed because its failed acknowledgment does not return a usable session id.
  If a previously returned draft fails promotion on its first send, that draft remains available for
  correction or retry. Cleanup failure must not replace the original tier persistence error, and an
  already persisted session is never closed by this path. This does not
  change the warning-and-runtime-default behavior for unrelated optional `createSession.config`
  fields. The outer `createSession` command still follows normal CommandInbox admission and final-ack
  handling.
- External agents own their model and processing mode and cannot apply Orvlet's task tier. A
  `createSession` request with `externalAgent` and either an explicit `serviceTierSelection` or an
  explicit legacy `fastMode` value fails with `fault.taskFastMode.unavailable` before creating a
  session or admitting `firstInput`. Omitting both settings preserves existing external-agent
  creation behavior.
- Resume reads the latest valid `runtime/task_service_tier` entry first. If none exists, it reads
  the latest valid legacy `runtime/task_fast_mode` entry. A missing, malformed, or unreadable value
  falls back to `inherit` and must not affect unrelated task data.
- This setting does not create a provider, login, entitlement, network service, hidden retry policy,
  or claim about capacity, cost, or response speed. `priority`, `default`, and `flex` are request
  choices whose availability and effect depend on the selected provider endpoint and account.
- The composer tier menu visibly discloses that Priority may cost more, availability and pricing
  depend on the provider, and faster responses are not guaranteed. The trigger title repeats this
  disclosure. This copy does not change tier state, persistence, admission, or request mapping.

## Verification boundary

Focused tests must prove the composer can choose and persist each supported task selection, the
selection survives resume and remains scoped to its task, `inherit` preserves provider-saved
options, explicit `default` and `flex` reach supported endpoints, unsupported tiers are not sent,
model-authored tier fields keep precedence, boolean legacy entries and commands remain compatible,
and an external-agent `createSession` rejects an explicit choice before creating a session or
admitting its first input. Unit tests establish local mapping and state ownership only. They do not
prove that a provider account has a particular processing tier available or that a live response is
faster or cheaper.
