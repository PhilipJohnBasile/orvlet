# Current MCP Events compatibility for local automations

Status: source candidate, 2026-10-01. This document does not establish native acceptance.
The owning behavior specification is [Automation triggers](automation-triggers.md). Its MCP
section must be updated before implementation. The previous native row 1365 receipt proves
the recorded lifecycle against its legacy fixture; it does not prove the protocol below.

## Target and deployment boundary

Implement the current MCP Events webhook profile over MCP revision `2026-07-28` for an
explicitly configured server on this computer. Keep the scheduler's existing loopback listener,
local workspace scope, task permission mode, event claim path and persistent cursor/seen IDs.
There is no new relay, tunnel, vendor service, authentication flow or public listener.

The OpenAI integration requires public HTTPS callback destinations. Orvlet deliberately uses
its existing HTTP callback on `127.0.0.1`; a local server must explicitly support that deployment.
The accepted feature can be described as a complete **local MCP Events subscription lifecycle**
with current protocol messages. It cannot be described as interoperability with every hosted
server or compliance with the hosted callback deployment requirements.

The current integration supports verification controls; the linked experimental proposal also
defines `gap` and `terminated`, which that integration excludes. These are separate profiles.
Keep the existing local `subscription.expiring` renewal extension explicitly documented, and
reject unsupported controls without treating them as events or requesting renewal.
([OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events))

## Authority and checked-out implementation

Current protocol references:

- [Basic protocol](https://modelcontextprotocol.io/specification/2026-07-28/basic): required
  request metadata, result types, JSON Schema dialect and reference rules.
- [Discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover):
  `server/discover`, supported versions and capabilities.
- [Version negotiation](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning):
  revision negotiation and explicit unsupported-version errors.
- [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http):
  request-scoped JSON/SSE responses and matching request metadata headers.
- [Experimental Events proposal](https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/main/docs/design-sketch-proposal.md):
  distinct control envelopes, callback verification and delivery/subscribe races.

The checked-out lockfile and installed public `@modelcontextprotocol/client` package both
contain version `2.0.0`. Its public client supports a pinned modern protocol, discovery,
metadata, HTTP headers, JSON/SSE parsing and custom requests with runtime result schemas.
Declare this exact direct dependency in `@orvlet/services`; do not import the CLI adapter or
SDK internal bundle paths. Reuse existing resolved packages without upgrading them.

The SDK's default schema provider disables schema meta-validation. This implementation uses
public AJV `8.18.0` and `ajv-formats` `3.0.1` APIs as direct dependencies, with schema validation
enabled. These exact versions were already resolved; integration linked them offline with
scripts disabled. No private SDK fields or remotely fetched schemas are used.

## Ownership and contracts

The scheduler's event monitor remains the owner of lifecycle reconciliation and dispatch.
`automationMcpEventManager` owns each subscription generation, its client, secret, discovered
descriptor, compiled validators and pending verification. The webhook server authenticates and
classifies one incoming request and asks that owner whether the same generation is still admitted.
Repository state remains the durable projection owned through the existing monitor callbacks.

The client contract gains a complete event descriptor and an explicit `close()` operation.
A descriptor includes name, optional description, supported delivery modes, input schema and
payload schema. The contract exposes validated subscription results, never SDK transport objects.
Close cancels local resources; unsubscribe remains a distinct server operation.

The callback target becomes a discriminated pending/active generation with in-memory secret,
automation identity, expected event name and validators. Pending targets do not contain a
persisted subscription. The manager owns their provisional subscription ID. References supplied
to a webhook request cannot outlive their generation: admission is checked after body reading,
before verification acknowledgment, and before state changes or dispatch.

No new persisted fields or database migration are required for this profile. Verification IDs
and challenges are not occurrence IDs and do not enter persistent history, cursor or seen IDs.

## Modern protocol client

1. Create the public SDK client with protocol pinned to `2026-07-28`, empty client capabilities,
   input fulfillment disabled, a 10-second request limit and zero timeout/reconnection retries.
2. Connect through `server/discover`. The SDK's core discovery schema removes unknown extension
   capabilities, so one additional public custom-schema discovery request checks `events` after
   version negotiation. Require the selected revision and an `events` capability.
   Return an actionable error when either is absent. There is no implicit legacy fallback.
3. Use the SDK's per-request metadata and matching `MCP-Protocol-Version`/`Mcp-Method` headers.
   The modern flow sends neither initialization messages nor session IDs. HTTP 404 is an error;
   it cannot reopen a session or silently repeat a mutation.
4. Wrap fetch with the existing exact endpoint, loopback-only, manual-redirect restriction.
   Permit only expected POSTs. Maintain abort signals and an aggregate 1 MiB response bound
   across chunks. Stream JSON/SSE through the SDK so a final response need not wait for EOF.
5. Preserve correlation and runtime validation of RPC results. Require `resultType: "complete"`
   from the negotiated modern server; reject missing/unsupported result types and input requests.
   The core protocol's absent-means-complete bridge applies to earlier revisions, which this
   pinned current Events profile does not select.
6. Explicitly close the client when creation fails, its subscription is removed, or shutdown
   completes. A failed unsubscribe retains its existing manager-owned retry record and client.

This uses the current stateless exchange defined by
[Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
and the public installed SDK's pinned negotiation. The previous session-expiry regression must
be replaced by assertions about modern restart recovery and absence of a hidden retry.

## Discovery and payload schemas

Before the first subscribe for a generation, call `events/list` and select the configured event.
Follow at most 20 pages; repeated cursors or a still-paginated twentieth response are errors,
not a silently truncated successful result. Reject ambiguous duplicate names. Require webhook
delivery, validate descriptor fields and compile both advertised schemas before subscribing.

Validate the configured arguments against `inputSchema`. Validate normal occurrence `data`
against `payloadSchema`, after the already accepted signature/envelope checks and before dedupe,
dispatch or persistence. Invalid arguments stop subscription; invalid data returns 400 with
bounded English diagnostics and leaves the same event ID retryable after correction.

The supported dialect is 2020-12, also used when `$schema` is omitted. Other dialects, invalid
schemas and unresolved external references produce visible
configuration errors. There is no network dereferencing or coercion, default insertion,
property removal, asynchronous schema execution or mutation of the supplied arguments/data.
Bound each schema to 64 KiB, depth 32 and 2,048 total values before compilation. This follows the
[basic protocol's schema rules](https://modelcontextprotocol.io/specification/2026-07-28/basic).

Cache the selected descriptor and validators only in the active manager generation. A new
generation rediscovers it. Refresh the descriptor before a renewal so a changed definition is
checked before accepting further payloads; retain the prior active validator until renewal
successfully commits. Failed discovery cannot make an invalid new descriptor active.

## Subscription and verification order

The required order is:

```text
enabled trigger -> discover and validate -> pending generation with secret
                -> events/subscribe starts
                -> optional signed verification -> echo challenge
                -> subscribe result validates -> persist subscription -> activate generation
                -> signed occurrence -> validate -> claim run -> persist seen ID/cursor
```

Register the pending generation before sending `events/subscribe`. Verification may arrive
while the server is waiting for the subscribe response. A server with a still-valid verification
cache may omit this exchange, so lack of a challenge alone does not invalidate a successful RPC.

Authenticate verification with the pending secret and Standard Webhooks headers. Require a
bounded, non-empty subscription header and record it provisionally only after authenticating.
If a challenge is observed, its subscription ID must match the eventual RPC result. An active
generation continues to require its exact subscription ID. A valid verification envelope has a
`type` of `verification` and a bounded non-empty string challenge; it needs no normal event fields.
Echo the exact challenge in a successful JSON response. Repeated authenticated verification
requests must still receive the echo; they cannot become generic duplicate responses.

The challenge is used only in that response. Do not log or persist it. A verification never
starts a run, moves a cursor, fills occurrence dedupe, adds automation history or renews the
subscription. The body is authenticated before JSON parsing. Preserve current body limits,
Host/Origin checks, signing timestamp window, constant-time signature comparison and failure limit.

A correctly signed normal delivery while an initial subscribe is pending receives 425 and no
side effects, allowing server retry after activation. An unknown, replaced, paused or closed
generation receives the existing refusal without revealing whether an automation exists.
An already active generation may keep receiving valid deliveries during its renewal; stage the
renewal separately, merge the latest event state when committing, and retain the old active
generation on a failed renewal. A failed initial subscribe removes the pending secret.

The manager serializes occurrence and renewal-control state changes per automation. Renewal
fences new delivery admission while committing and drains already admitted deliveries first.
An admitted delivery completes its state write even if shutdown starts during its run claim.
Its latest cursor/seen IDs survive renewal; a stale reconciliation snapshot cannot replace them.
Repeated concurrent deliveries are checked against the latest committed seen IDs in this order.

Failure, mismatched result identity or shutdown after the server may have created a subscription
must schedule unsubscribe by original name, arguments and callback URL through the existing
cleanup owner. Block a replacement until that cleanup succeeds. A result arriving after a
generation was invalidated cannot activate it or overwrite a newer generation's state.

## Controls, lifetimes and replay

Classify authenticated JSON by the top-level control discriminator before requiring occurrence
fields. `verification` uses the response above. `subscription.expiring` is the explicitly
documented local compatibility extension: accept its existing eventId-bearing envelope,
deduplicate its webhook ID and request renewal under the current minimum interval.

Reject unknown controls, `gap` and `terminated` for the selected integration profile without
dispatch, renewal or state mutation. Their experimental meanings must not be aliased to the
legacy renewal behavior. Supporting that separate draft profile would require its own state
semantics and acceptance, especially durable termination and gap recovery.

Request `ttlMs: null` explicitly when asking for no expiration. Accept a finite, calendar-valid,
timezone-bearing `refreshBefore` if the server grants a bounded lifetime, and renew under the
existing interval policy before that deadline. Validate every subscribe result's ID, cursor,
truncated flag and expiration; missing or incorrectly typed required fields cannot silently
become an immortal subscription. A restart keeps the original subscription identity and saved
cursor while generating a new secret. Preserve multiple-signature rotation support.

Normal events retain the accepted name/timestamp/data/optional cursor schema. Preserve the
separation between old occurrence time and fresh signing time. Busy runs remain retryable and
unrecorded; accepted occurrence IDs survive restart. Truncation remains visible in history.

## Pause, shutdown and cleanup

Disposal immediately closes callback admission and invalidates pending verification generations,
then drains admitted work and runs the existing awaitable cleanup. Pause, removal, trigger changes
and port changes fence the old generation before issuing unsubscribe. Recheck the generation
after any awaited work so a body read or verification callback cannot revive a stale target.

Keep the existing pending-unsubscribe retry policy and bounded state. Closing an SDK client must
not erase the server cleanup identity. A renewal interrupted during discovery still retains the
previous live subscription for cleanup, even when no replacement subscribe request was sent.
Terminal disposal closes the local SDK client even if remote unsubscribe fails, because no live
retry owner remains. While the manager is live, a failed unsubscribe retains its client and
handle for the existing retry policy. The Main process's current force-kill deadline remains
a separate bound: tests can prove ordered, awaited cleanup for responsive servers, but cannot
claim that an arbitrarily slow server finishes before forced termination.

## Exact implementation ownership request

Existing production/spec files:

- `specs/automation-triggers.md`: replace legacy wire contract and document this profile.
- `packages/services/package.json`: exact public SDK dependency and any coordinated validator dependency.
- `pnpm-lock.yaml`: services importer only; reuse existing resolutions.
- `packages/services/src/session/automationMcpEventsClient.ts`: SDK adapter, discovery, descriptors and close.
- `packages/services/src/session/automationMcpEventManager.ts`: pending/active generations, schema ownership and cleanup.
- `packages/services/src/session/automationMcpEventDelivery.ts`: authenticated discriminated normal/control validation.
- `packages/services/src/session/automationWebhookServer.ts`: verification responses and generation admission.
- `packages/services/src/session/automationWebhookManager.ts`: route manager-owned verification/admission commands.
- `packages/services/src/session/automationEventMonitor.ts`: immediate admission fence during dispose.

New production file: `packages/services/src/session/automationMcpEventSchemas.ts`, owned by the
existing session module, for bounded runtime descriptor/schema compilation. No UI, Main, Host,
shared persistence schema, agent permission or provider changes are required.

Tests:

- New `packages/services/test/automationMcpEventsCurrentProtocol.row1365.test.ts`.
- New `packages/services/test/automationMcpEventVerification.row1365.test.ts`.
- Update existing `automationMcpEventTriggers.test.ts`, `automationMcpEventUnsubscribeRetry.v153-row1365.test.ts`,
  `automationEventMonitorShutdown.test.ts`, and `automationMcpEventDeliverySchema.row1365.test.ts`
  only for explicit modern contracts, required mock methods and retained regression coverage.

Root-owned native fixture changes: `tests/fixtures/wave20-mcp-events-server.mjs`,
`tests/fixtures/wave20-mcp-events-acceptance.mjs`, and `tests/fixtures/wave20-mcp-events-helpers.mjs`.
The fixture must require modern discovery/metadata, advertise real schemas, challenge before
subscribe completes, and correlate restart/pause using callback generations rather than sessions.

## Acceptance gates

1. Strict modern JSON and multi-chunk SSE server: discovery/capability, list pagination, matching
   body/header metadata, selected revision, response correlation, error/result validation,
   bounded bodies, timeout, redirect refusal, no session/GET/initialization/implicit RPC retries.
2. Descriptor/input/payload validation: 2020-12, declared dialect errors, malformed schemas,
   unresolved references, resource bounds, invalid arguments and invalid data with zero mutation.
3. Real HTTP verification before RPC return: exact echo, valid repeated challenge, malformed or
   incorrectly signed challenge, wrong/stale subscription, pending normal delivery retry,
   cached verification omission, subscribe failure, mismatched result and renewal concurrency.
4. Generation races: pause, delete, port/trigger change and dispose during body read, verification,
   subscribe and renewal; immediate late-event fence; ordered unsubscribe; failed-cleanup retry;
   no replacement until stale cleanup succeeds; no client resource leak.
5. Preserve all normal schema, signature, timestamp, cursor, dedupe, permission and shutdown tests.
   Prove known/unknown controls cannot reach dispatch and only the local expiry extension renews.
6. Root runs repository typecheck, lint, architecture check and workspace freshness; then builds
   the native desktop and performs the full UI-created lifecycle against the corrected modern
   fixture. Pin changed source, tests, fixtures, package/lock and output fingerprints. Include
   restart/cursor/secret rotation, distinct second dispatch, actual UI pause unsubscribe and late
   fence. Treat all earlier receipts as earlier source evidence.

Each receipt reports the current local profile and HTTPS deployment limitation. Source checks,
focused runtime checks, native behavior and untested hosted interoperability remain distinct.
