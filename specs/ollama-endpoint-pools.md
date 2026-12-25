# Local inference endpoint discovery and pools

This feature lets a user find and explicitly add LAN Orvlet Engine or Ollama
instances, then distribute requests for the same configured model across the
user's endpoints. It does not join peers automatically, retry failed requests,
or split a model across machines.

## Discovery and enrollment

- Discovery starts only from a visible user action. Main runs one bounded
  Bonjour browse for `_orvlet._tcp` and `_ollama._tcp`, resolves a capped set of
  records, and returns validated endpoint candidates. A record without TXT data
  is resolved by its "can be reached at" line alone (dns-sd prints no TXT line
  for it, so the bounded resolve ends at its time limit with a complete answer);
  only a resolve that ends without that line counts as unresolved. It never probes a
  candidate, reads credentials, or changes settings as a side effect of
  browsing.
- The user reviews each candidate and presses Add before it becomes an
  endpoint. A discovered address is untrusted display data; the endpoint URL is
  rebuilt from the resolved host and port with a fixed provider path.
- Each endpoint has its own credential entry. Ollama endpoints may be keyless;
  Orvlet Engine peers require the peer's existing LAN key, which the user enters
  through the normal credential form. Discovery never advertises or requests a
  key.
- **Add as provider** creates a personal provider for the announcement (the
  `ollama` template for an Ollama announcement, `local-openai-compatible` for an
  Orvlet Engine peer) whose base URL is the rebuilt endpoint, selects it, and for
  a keyless endpoint opens the provider's existing model-list dialog so the user
  confirms which announced model identifiers to save. An Orvlet Engine peer is
  not listed until its LAN key is saved. A candidate whose base URL already
  belongs to a saved provider is shown as already added.
- An endpoint pool is membership between saved providers: the primary provider
  names other saved local providers (`access.endpointPool.providerIds`, at most
  16) that use the same API format and list a shared model identifier. The
  provider editor offers only such providers. The Host re-checks at request time
  that a member still uses the same API format, a safe local URL, and lists the
  exact selected model identifier as enabled; a member that does not is simply
  not eligible for that request.
- The user can remove an endpoint or pool membership from Settings. Removing
  it does not delete another provider, model, or credential.

## Pool routing

- Provider settings own the durable pool membership and endpoint configuration.
  The host credential store owns endpoint secrets. The provider runtime owns
  ephemeral in-flight counts and recent health state; these are rebuilt on
  restart and are not persisted as user settings.
- A pooled provider always asks the Host before each request, also when the primary is keyless
  (a local Ollama instance); the Host then binds the request to an endpoint without fabricating a
  credential. (Before row 1546 only a stored credential triggered the Host request, so a keyless
  primary's pool was silently never used.)
- Immediately before each physical model request, the provider runtime chooses
  the eligible endpoint with the fewest in-flight requests. Ties use stable
  configured order. An endpoint is eligible only while it serves the exact
  selected model identifier and is not in a temporary unhealthy cooldown.
- The selected endpoint and only its credential are bound to that request. The
  selected provider and model identity, task ownership, approval state, and
  workspace identity do not change.
- The lease is carried in the provider-request authentication exchange. The
  Host answers the first attempt of a logical request with the member's own
  credential (or none for a keyless instance), `requestAuth.endpoint` (the
  member's base URL and id) and `endpointLease` (lease id, endpoint id, pool
  size). The agent applies the endpoint base URL only to a provider that has an
  endpoint pool, and only when both the configured and the pooled URL are on the
  local network. Every later attempt of the same logical request (the adapter's
  own same-endpoint retries, a credential-pool rotation) names its lease; the
  Host returns the same endpoint or, if it was released, revoked from the pool,
  stopped serving the model or is cooling down, reports it unavailable so that
  attempt fails. A request is never re-placed on another endpoint.
- A primary provider with an endpoint pool asks the Host for every request even
  when it is keyless (a local Ollama without a key), because the Host owns the
  in-flight counts. For a keyless primary the Host binds the selected endpoint
  without loading or inventing a credential: an empty `requestAuth` plus
  `endpointLease` when the primary itself is selected, or the member's own
  credential (if any) with `requestAuth.endpoint` when a member is selected.
  A keyless primary without a pool still never asks the Host.
- The active request holds its lease until its stream succeeds, fails, or is
  cancelled, including when the consumer abandons the stream. The agent then
  sends one `interaction/providerEndpointLeaseReleased` notification with the
  outcome (`success`, `transient-failure`, `rate-limited` with the server's
  Retry-After when known, `authentication-failure`, `cancelled`). Completion
  releases the lease once; a stale, duplicate or foreign lease id changes
  nothing. Leases are owned by the workspace runtime's agent process; when that
  process goes away the Host drops its remaining leases so they never count as
  in flight.
- Errors are returned to the caller without replaying the prompt elsewhere.
  Transient transport failures, rate limits and partial-stream failures open
  that endpoint's circuit for a bounded cooldown (15 s by default, doubled for
  each consecutive failure, the Retry-After when given, at most one day);
  authentication failures and cancellations remain actionable and change
  neither health nor the endpoint. A later, distinct request can select another
  healthy endpoint (see "Circuit and canary").
- Discovery and pool status do not claim distributed model sharding or
  cross-Mac inference coordination.

## Circuit and canary

Ledger row 1546. The pool owner above (`ProviderEndpointPoolState`, the Host's provider dispatch
owner; no extra proxy or router) admits requests by each endpoint's circuit and can send a bounded
share of new requests to one explicitly selected member.

- **Circuit.** Closed: eligible. Open: a failed outcome (`transient-failure`, `rate-limited` or
  `partial-stream-failure`) excludes the endpoint until its cooldown ends. Half-open: after the
  cooldown exactly one new request (the trial) is admitted; other new requests are not sent there
  while it runs. The trial's success closes the circuit; its failure opens it again for twice as
  long; a cancelled or refused (authentication) trial frees the trial slot without a verdict. The
  trial's own later attempts (adapter retries) keep their lease; nothing is re-placed.
- **Outcomes.** The agent reports `partial-stream-failure` when the upstream failed after the
  stream had delivered content (text, reasoning or a tool call) to the caller; the turn is stored
  as incomplete by the runtime (specs/interrupted-turns.md) and needs the user's explicit recovery;
  it is never replayed on another endpoint or provider. A client abort is `cancelled`, even
  mid-stream.
- **Canary.** `access.endpointPool.canary: { providerId, percent }` (1–50; the card offers 5, 10, 25,
  50) names one pool member, which must be listed in `providerIds`. The pool primary is never the
  canary. New requests go to the canary only while its admitted count stays within its share of
  all new requests since it was selected; the others use least-busy selection among the other
  endpoints, so an unavailable canary never draws the rest of the traffic and an open canary
  receives nothing. Selection, outcomes, circuit and the exact backend (endpoint id and base URL
  the requests went to) are recorded in memory on this Host (`canaryStatus`): admitted, succeeded,
  failed, partial-stream failures, cancelled, circuit and `rollbackRecommended` (a failure while
  the circuit is not closed). A changed selection or share (a configuration reload) starts a new
  record; leases admitted under the old selection finish normally and are not counted in the new
  record.
- **Reviewed rollback.** Orvlet never rolls a canary back or promotes it by itself. The provider
  card's **Canary** group (shown for a pool with members) reads the record through
  `IProviderSettingsService.getEndpointPoolStatus` (Refresh reads it again), shows "This canary
  failed. Review its failures, then roll it back or keep it." when recommended, and offers **Roll
  back: remove <member> from the pool** (saves the pool without the member and without a canary)
  and **Keep as a pool endpoint** (ends the canary, keeps membership). Editing membership keeps the
  canary while it is still a member.
- Privacy and destination policy never change: the canary is a saved pool member with its own
  credential and the same safe-local-URL rule.

## Failure and privacy behavior

- DNS-SD command execution, output size, instance count, resolve concurrency,
  and elapsed time are bounded. Missing Bonjour support is distinct from an
  empty browse. Malformed records, duplicate peers, invalid ports, unsafe hosts,
  unrelated service types, and command-like TXT values are rejected.
- Endpoint HTTP requests use the configured proxy and TLS policy. Redirects to
  a different origin are refused so an endpoint credential is never forwarded
  elsewhere. No credential is fabricated for a keyless Ollama instance.
- Endpoint names and credentials are not logged or sent to telemetry. Pool
  health is local and ephemeral.

## Acceptance

- Unit tests cover Bonjour parsing, bounded resolve admission, same-model
  enrollment, least-busy selection, unhealthy exclusion, stable ties,
  concurrent leases, cancellation, and duplicate/stale completion handling.
- Service tests drive the real provider-request authentication path and verify
  that only the selected endpoint's credential and base URL reach the request.
- UI tests verify no browse on mount, explicit discovery, explicit Add, endpoint
  removal, visible failure states, and persistence through a provider reload.
- The real desktop app is driven end to end on one Mac with loopback-only
  Bonjour registrations (`dns-sd -lo -R`, which the system resolver reports on
  interface `-1` and resolves to `localhost`) and scripted OpenAI-compatible
  loopback servers: two endpoints are discovered and added, the pool is
  configured and revoked in Settings, concurrent requests land on the least-busy
  endpoint, a failing endpoint's request fails without a replay elsewhere, and
  an endpoint that was discovered but never added receives nothing.
- Row 1546: `packages/services/test/providerEndpointCanary-row1546.test.ts` (circuit, trial,
  share, rollback recommendation, config reload), `tests/endpoint-pool-canary-circuit.row1546.test.ts`
  (the real adapter, Host resolver and pool owner with fake faults — HTTP 500, malformed stream,
  stalled stream, cut-off stream, client abort, one trial — and two real `llama-server` processes:
  share, killed canary, a stream killed mid-answer, one-trial recovery),
  `packages/ui/test/providerEndpointCanarySection-row1546.test.tsx` and the real-app fixture
  `tests/fixtures/endpoint-pool-canary-real-app.row1546.mjs`.
- Real Bonjour visibility across two Macs and inference against live Ollama or
  Orvlet Engine instances on other machines remain separate environment
  acceptance gates.
