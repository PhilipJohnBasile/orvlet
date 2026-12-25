# Ollama Cloud sign-in and account status

Ollama Cloud model names such as `:cloud` use Ollama-hosted inference. The Ollama application
sign-in session belongs to the user's Ollama installation; it is separate from a provider API key
stored by Orvlet (`specs/provider-credentials.md`). Orvlet exposes that installation's account
status and sign-in lifecycle from the existing Ollama provider settings.

## Ownership and endpoint boundary

- The owning Local Host reads the selected provider's saved configuration and makes all account
  requests. The renderer never receives an API key or accesses the configured endpoint directly.
- Account controls appear only for the Ollama provider template configured with a loopback or
  user-configured local/private endpoint. The service removes the OpenAI `/v1` suffix when
  composing Ollama's native API paths.
- `POST /api/me` and `POST /api/signout` use the configured Ollama endpoint with no Orvlet provider
  API key, custom headers, cookies, or redirects to another origin. The Local Host's Ollama
  installation remains the sole owner of its sign-in key and browser handshake.
- The Host accepts at most 64 KiB of account response data. It rejects an oversized declared
  `Content-Length` before reading and cancels a response stream that crosses the limit.
- No status request runs at startup, when the provider settings page first opens, or on a timer.
  The user starts **Check status**, **Sign in**, and **Sign out** explicitly. After the default
  browser completes sign-in, the user can check again in Orvlet.
- The renderer opens only a validated HTTPS sign-in URL for `ollama.com` returned by that selected
  endpoint. The Orvlet platform service opens the URL in the user's default browser.

## Status and state transitions

`POST /api/me` returns signed-in account fields (`name` and optional `plan`) when successful. Only
fields present and correctly typed in that response are shown; Orvlet neither invents nor infers a
plan or model entitlement from a model tag. A 401 response with a valid `signin_url` means signed
out and enables **Sign in**. A 401 without a valid URL, 403, unsupported route, unreachable server,
and malformed response remain distinct actionable errors.

**Sign in** asks the selected local Ollama endpoint for its current `/api/me` result. If it returns a
sign-in URL, Orvlet opens it in the default browser. Opening the URL does not assert that sign-in
completed; the account card remains signed out until a user-initiated status check succeeds.

**Sign out** sends `POST /api/signout` to the same configured local endpoint. The server owns the
credential deletion. A response indicating that the endpoint is already signed out is idempotent;
other failures leave the UI's prior status unclaimed and visible as an error until checked again.

## Cloud inference failures

Ollama remains responsible for deciding account, plan, usage, and model entitlements when a cloud
inference request is made. Orvlet preserves the provider's actionable status and message; it does
not pre-authorize a `:cloud` model based on listing, fabricate an entitlement, silently fall back
to a local model, or retry a rejected request. A sign-in-required response is labeled as such only
when Ollama identifies it as an authentication failure. Other access, usage, rate, and server
errors retain their provider meaning. The account card is a status and login surface, not a source
of eligibility guarantees.

The model transport of a provider on the Ollama template (or a local endpoint on Ollama's port)
reads the bounded JSON body (at most 64 KiB) of a non-OK 401, 402, 403 or 429 response and
relabels only these refusals (`ollama-cloud-failure.ts`):

| Ollama response | Orvlet failure |
| --- | --- |
| 401 from a local or private-network Ollama server whose body carries a `signin_url` on `https://ollama.com`, or whose error message is `unauthorized` in any letter case (native `{"error":"Unauthorized"}`, or `{"error":{"message":"Unauthorized",…}}` on the OpenAI-compatible `/v1` API) | `ollama_cloud_sign_in_required`: not retried; the message says the Ollama server is not signed in and names **Settings → Model settings → Ollama Cloud account → Sign in** and `ollama signin` |
| 402, 403 or 429 whose error message names a subscription, usage, upgrade or plan (for example "This model requires a subscription or extra usage credits…") | `ollama_cloud_plan_or_usage_limit`: rate-limited reason, not retried, Ollama's own message is shown |
| anything else, including a 401 from Ollama's hosted API (an API-key refusal), a 401 with another message, a plain 429, a non-JSON or oversized body | unchanged; the shared classification applies |

The sign-in URL carries the server's public key, so it is not copied into the failure; the account
card asks the server for a fresh one on **Sign in**. The layer sends no request of its own and
leaves successful responses unread. A user-configured fallback chain (`specs/provider-neutral-models.md`)
may still try its next model after a plan or usage refusal; that switch is announced, never silent.
The desktop shows the failed turn's message, and the headless CLI prints the same message on
standard error (`specs/headless-cli.md`, "Failure message").

## Verification

Focused Host tests cover endpoint scope, `/v1` path composition, no API-key/header forwarding,
signed-in parsing, signed-out status with a trusted sign-in URL, actionable 401 errors without one,
bounded and cancelled oversized responses, HTTPS `ollama.com` sign-in URL validation, idempotent
signout, and unsupported/unavailable/error responses. Focused renderer tests cover explicit actions,
account status display, rechecking after browser return, and rejecting an untrusted returned sign-in URL.
Real Ollama daemon sign-in, cloud entitlements, and inference remain live acceptance gates.

Loopback protocol tests (no network, never the user's Ollama on port 11434):
`packages/services/test/ollamaCloudAccount-loopback-row625.test.ts` runs the account lifecycle
over real HTTP against a scripted server that speaks `/api/me` and `/api/signout` (signed out with
a sign-in URL, signed in after the stand-in browser handshake, sign-out, idempotent sign-out, an
upstream 502 and a stopped server). `apps/orvlet-cli/packages/adapters/test/ollama-cloud-failure.test.ts`
drives the real model execution stack (`/v1` and native `/api/chat`) through each row of the table
above. `apps/orvlet-cli/packages/cli/test/ollama-cloud-cli-row625.test.ts` runs the built `orvlet
exec` on a `:cloud` model against a scripted Ollama server: signed out fails once with the sign-in
action and no key-bearing URL, the same run succeeds after the server is signed in, and a
subscription refusal shows Ollama's message once.

Observed real daemon responses (Ollama 0.40.2, a daemon that was never signed in, 2026-10-14):
`POST /api/me` → 401 `{"error":"unauthorized","signin_url":"https://ollama.com/connect?name=…&key=…"}`;
a `:cloud` turn on native `/api/chat` → 401 `{"error":"Unauthorized"}` (no sign-in URL); on `/v1/chat/completions`
→ 401 `{"error":{"message":"Unauthorized","type":"api_error","param":null,"code":null}}`; `POST /api/signout`
→ 401 `{"error":"you are not currently signed in"}`, which sign-out treats as already signed out.

## Why there is no client-side pre-flight (2026-10-18, row 625 gate 2)

The v475 gate says that after sign-out a `:cloud` turn is refused "and no request reaches
the double". Executed evidence shows the signed-out turn sends exactly one chat request to
the local Ollama daemon, which refuses it 401; the turn fails once with the sign-in action
and is never retried (`ollama-cloud-failure.test.ts`, "row 625: a signed-out cloud turn
sends exactly one daemon request…"). A product pre-flight cannot satisfy the literal
clause and would be wrong-layered:

- Signed-in state belongs to the daemon (above: "The Local Host's Ollama installation
  remains the sole owner of its sign-in key"; "Ollama remains responsible for deciding
  account, plan, usage, and model entitlements"; "it does not pre-authorize a `:cloud`
  model"). The only authoritative check is `POST /api/me` — itself a request reaching the
  same daemon, so a pre-flight replaces one daemon request with another, not with zero.
- A cached local copy of the status would go stale: the user can run `ollama signin` /
  `ollama signout`, use another client, or restart the daemon outside Orvlet. A stale
  "signed-out" cache would falsely refuse working turns; a stale "signed-in" cache would
  still send the turn. This spec also requires that no status request runs except on an
  explicit user action.
- There are two independent turn stacks (desktop services and the CLI adapters'
  `AiSdkModelExecution`), and the failure layer is deliberately request-free ("The layer
  sends no request of its own"). A pre-flight would need a new shared, provider-aware
  gate in the generic model-execution path, keyed on detecting `:cloud` model names —
  name-based entitlement guessing this spec forbids ("Orvlet neither invents nor infers
  a plan or model entitlement from a model tag").

The strongest executable statement is therefore the pair: the account check after
sign-out reports signed-out with zero chat/inference requests
(`ollamaCloudAccount-loopback-row625.test.ts`), and the signed-out turn itself makes
exactly one daemon request, is refused there, and is never retried. Whether the ledger
gate is reworded to that statement or a pre-flight is built anyway is an owner ruling;
the consequences of each are recorded in the wave-5 report.

Live acceptance (`tests/fixtures/ollama-cloud-live-row625.mjs`) runs the account service, the built
`orvlet exec` and one isolated desktop session against a real Ollama daemon through a transparent,
recording loopback proxy. `ORVLET_OLLAMA_LIVE_EXPECT=signed-out` needs no account (a throwaway daemon
with its own home has a fresh, unregistered key); it never opens the browser. `signed-in` is the
owner's run against their own signed-in daemon: one desktop and one CLI `:cloud` turn must answer,
**Sign out** must reach the daemon, and both surfaces must then refuse with the sign-in action.
