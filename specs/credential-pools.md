# Credential pools

## Goal

A provider can hold several API keys (for example several accounts or projects at the same
service). When a request is rate limited or a key's quota is exhausted, the next model request
attempt uses another key of the **same provider** instead of failing or waiting. Keys that are
cooling down or invalid are visible in the provider's settings.

A credential pool never changes the provider, endpoint, protocol or model of a request. Switching
to another model is the separate **Model fallback** feature (`specs/provider-neutral-models.md`,
"Model fallback"): a pool is tried first, and only when every key of the provider is rate limited
does the failure reach the existing retry and fallback path.

With a single key (no pool configured) nothing changes: no pool metadata is stored, no pool
information crosses the Host/agent protocol and requests are sent exactly as before.

Design references (concepts only, no code): Hermes credential pools, OMP round-robin credentials
with sibling rotation on usage limits, Agent Orchestrator multiple agent accounts.

## Storage

- The provider's existing API key is the pool's first key (**Key 1**). Additional keys are added in
  the provider's settings. A pool holds at most 16 keys.
- Secrets live only in the host-owned credential store (`specs/provider-credentials.md`). The
  provider's single credential payload gains an optional `poolKeys: [{ id, apiKey }]`; it is written,
  read back and bound to the provider id exactly like `apiKey` and `headers`.
- The provider file stores only non-secret metadata in `access.keyPool`:
  `{ strategy: "round-robin" | "fill-first", primaryHint?, keys: [{ id, hint? }] }`. `id` is a random
  opaque id (`k-` and 12 hexadecimal characters) generated when a key is saved; replacing a key's
  value gives it a new id. `hint` is `…` followed by the key's last four characters, stored only for
  keys of at least 16 characters (shorter keys show no hint), which is what most providers show in
  their own dashboards. The full value is never stored in the provider file, in app settings, in
  renderer state, in logs or in the request inspector.
- Transient write input: `access.keyPool.keys[i].apiKey` adds (no id) or replaces (with id) a key;
  an entry with only an id keeps that key; an id missing from the list removes that key;
  `access.keyPool: null` removes the pool. Omitting `keyPool` keeps it. Writes follow the provider
  credential write order: the new payload is saved and read back before the provider file changes.
- A pool cannot be combined with a credential source (`access.credentialSource`,
  `specs/cloud-provider-credentials.md`); such a provider configuration is invalid.
- Removing Key 1 while other keys exist promotes the next key to Key 1.
- Files and payloads without the fields parse unchanged. `serializePublicProviderConfig` and the
  registry projection never carry key values; the registry projection sent to the agent carries no
  pool metadata at all, because the agent never chooses keys.

## Selection (Host)

The Host that resolves a request's credential (`createProviderRequestAuthResolver`) owns the pool
state. It is memory only, per Host (one per window): cooldowns and last-used times are not
persisted and start empty after a restart.

- Pool order is Key 1, then the additional keys in the order shown.
- A key is **available** when it is not invalid and its cooldown has ended.
- **Round robin** (default): the next available key after the key used last, wrapping.
- **Fill first**: the first available key in pool order, so later keys are used only while earlier
  ones cool down.
- When no key is available, the key whose cooldown ends first is used (invalid keys are skipped;
  when every key is invalid, Key 1). The request is then sent as today and its failure takes the
  existing retry and fallback path.
- Every selection records the key's **last used** time.
- Key 1 keeps the pool id `primary` when its value changes, so a provider save that replaces or
  removes the API key (Key 1; removal promotes the next key) forgets Key 1's cooldown, invalid mark
  and last use (`CredentialPoolState.forget`). Additional keys get a new id when replaced, which drops
  their state.

The agent reports an attempt's outcome for the key it used:

| Outcome | Response | Effect |
| --- | --- | --- |
| `rate_limited` | HTTP 429; HTTP 402; HTTP 400/403 whose error code is a quota or spend-limit code (`insufficient_quota`, `credit_balance_exhausted`, the spend/usage-limit codes) or a rate-limit code | Cooldown until now + `retry-after-ms` / `Retry-After` (seconds or HTTP date), clamped to 1 s – 1 h; 60 s when absent. |
| `invalid` | HTTP 401, or an error code `invalid_api_key` | Invalid until the key is replaced or removed, or the Host restarts. |

Outcomes for key ids that are not in the provider's current pool are ignored.

## Protocol

- `interaction/requestProviderRuntimeHeaders` params gain optional
  `credentialOutcome: { keyId, outcome: "rate_limited" | "invalid", retryAfterMs? }`; the Host
  applies it before selecting.
- A successful response gains optional `credentialPool: { keyId, available, poolSize }`, sent only
  for a provider with a pool. `available` says whether the selected key is available (false when
  every key is cooling down or invalid).
- Both are additive and runtime-validated. The agent sends `credentialOutcome` only after the Host
  returned `credentialPool` for that request, so a Host that has no pool support never sees it.
  Agent and Host come from the same build (remote agents are deployed from the desktop's assets).

## Rotation (agent)

- Rotation happens inside one model request attempt, at the HTTP layer and before any response
  body reaches the model stream (`createCredentialRotationFetch` in the model adapter, innermost
  around the provider transport). When a response is a rate-limit, quota or invalid-key response
  (table above) and the request carried a pool key, the agent reports the outcome, receives the next
  key and re-sends the identical request (same URL, body and headers; only the credential value is
  replaced). The response is returned unchanged when the Host has no other available key, when the
  request body cannot be replayed (a stream), after `poolSize − 1` rotations, or when the response
  was redirected by a transport that follows redirects itself (defense in depth; the provider
  transport never does, see "Redirects").
- The `Retry-After` value the agent reports is clamped to 0 – 1 h before it is sent (the Host's
  maximum cooldown), so a long server value such as a daily quota reset still rotates to the next
  key instead of failing the Host protocol's bound.
- The key is replaced only in credential headers, and only by exact value: `Authorization` whose
  value is `Bearer <previous key>`, and `x-api-key`, `api-key`, `x-goog-api-key` or a
  user-configured header (the provider's custom header names) whose whole value is the previous
  key. Every other header, and a credential header holding anything else, is sent unchanged, so a
  short key that happens to occur inside another header value (a title, a user agent) never
  alters it.
- Empty keys are never pooled: saving an additional key that is empty or only whitespace, or a
  pool whose Key 1 is blank, is refused with "An empty API key cannot …"; the Host skips a stored
  pool key that is blank; the agent never rotates from or to a blank key. The provider, base URL and model are those of
  the model bound for the request; the Host returns keys only from the pool of the provider named in
  the request, after the same credential binding check as today.
- Every rotated key value is added to the request's credential redactor, so diagnostics, model I/O
  records and the request inspector never show it. Logs name only key ids, the provider id and the
  HTTP status (`event: "model.credential.rotated"`).
- Rotation applies to main sessions, subagents, workflow actors, compaction and title requests
  alike, because it is part of the provider transport. A rate limit that arrives inside a stream
  after a 200 response is not rotated; it takes the existing retry and fallback path.

## Redirects

Fetch removes `Authorization` when it follows a redirect to another origin, but keeps custom key
headers (`x-api-key`, `api-key`, `x-goog-api-key` and any user-configured header). An automatically
followed redirect could therefore hand a key to another origin. This applies to every provider,
with or without a pool.

- Every request that carries provider credentials is sent with `redirect: "manual"`
  (`createSameOriginRedirectFetch` in `@orvlet/provider`): model requests (the provider transport
  in the agent's model adapter, below credential rotation) and provider model discovery on the
  Host.
- A 301, 302, 303, 307 or 308 whose `Location` has the **same origin** (scheme, host and port) is
  followed with the same headers, at most 20 times. 307 and 308 re-send the same method and body;
  303, and 301/302 after a POST, continue as GET without a body, like fetch.
- A redirect to **another origin** (including https to http on the same host) is refused and
  nothing is sent there. Model requests fail with a non-retryable error; discovery fails with an
  "unexpected response" error. The message names both origins: "The provider at <origin>
  redirected the request to another origin (<target origin>). Orvlet does not follow redirects to
  another origin because they would forward the API key. If the provider moved, change its base
  URL in Settings."
- Following a cross-origin redirect after removing the credential headers was rejected: the
  request body (prompts, files) would still go to the other origin, and a user-configured header
  cannot be recognized as a credential reliably. A provider that moved is fixed by updating its
  base URL.
- Knowledge embeddings and Orvlet Engine media requests keep `redirect: "error"` (no redirect is
  followed at all).

## Settings

The provider card shows an **API keys** group under the API key field once a key is saved:

- One row per key: "Key 1", "Key 2", …, the hint (`••••1a2b`, or `••••` without a hint), the
  status — **Ready**, **Cooling down until 14:05**, or **Invalid — replace or remove this key** —
  and **Last used 14:02** or **Not used yet**. Status comes from the Host
  (`IProviderSettingsService.getCredentialPoolStatus(providerId)`), which returns ids, states and
  times only. It is read when the card opens, after a save and with **Refresh**; nothing polls.
- **Remove** on every additional key; Key 1 keeps the existing Remove action of the API key field.
- **Add another key**: a password input and **Add key**; the value is sent once and never shown
  again.
- **When a key is rate limited**: **Use the next key (round robin)** or **Use keys in order (fill
  first)**, shown when the pool has two or more keys.
- The help text says: "Orvlet switches to another key of this provider when one is rate limited or
  out of quota. It never switches to another provider or model; use Fallback models on a model for
  that."

A remote workspace reads pool status from its own Host, like every other provider fact.

## Verification

- `packages/services/test/credentialPool.test.ts`: round robin and fill first, cooldowns from
  Retry-After with clamping, the invalid state, all keys unavailable, outcomes for unknown ids, and a save that replaces Key 1 forgetting its state.
- `tests/provider-credential-pools.test.ts`: pool secrets stored only in the credential payload
  (the provider file, the public view and the registry projection contain no key value), add,
  replace, remove and promotion, request auth selection with outcomes and the binding check.
- `tests/credential-pool-rotation.test.ts`: the real model adapter against a local
  OpenAI-compatible server and the real Host resolver: rotation on 429 to the next key with the
  same URL and body (no provider or model change), round robin past several limited keys, every key
  limited (each tried once, the 429 surfaces), a single key unchanged, 401 marks a key invalid,
  quota codes, Retry-After parsing, and no key value in logs or the surfaced error.
- `tests/provider-credential-redirects.test.ts`: the real model adapter with a single key and a
  custom `api-key` header against loopback servers: a cross-origin redirect is refused with the
  target origin named, is not retried and sends nothing to the other origin; a same-origin 308 is
  followed with the same headers and body; discovery refuses a cross-origin redirect (with
  `x-api-key`) and follows a same-origin 301; the redirect guard's 303 handling; rotation replaces
  only exact-value credential headers (a short key inside other headers is untouched); no rotation
  from or to an empty key; the Host never pools a blank key.
- `tests/provider-credential-pools.test.ts` also covers refusing an empty additional key and a
  blank Key 1 when saving a pool.
- Real app: two OpenAI-compatible servers on 127.0.0.1, one returning 429 for key A; a task on
  that provider completes with key B and the provider card shows key A cooling down.
