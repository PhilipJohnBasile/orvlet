# Provider rate-limit continuation (row 1381)

## Behavior

A normal model turn that receives a retryable provider rate-limit response with a provider-reported future reset stays owned by its current model request. The adapter releases request admission while waiting, emits the existing `model_retry_scheduled` status with the reset delay, then retries the same request when that reset arrives. If the ordinary attempt budget expires on a rate-limit response, the adapter may extend it by one attempt for that reported reset. A later rate-limit response can schedule another extension when it reports a later reset. The foreground turn therefore continues automatically without constructing a second turn or replaying tools.

The runner uses only dates parsed from the failed response's `Retry-After` / `Retry-After-Ms` or exact provider rate-limit reset headers. For multiple exhausted windows, it waits for the latest future reset reported; if no window reports remaining capacity, it conservatively uses the latest future exact reset. When providers report positive remaining capacity and no exhausted window, window resets alone do not trigger a retry; a future `Retry-After` can still do so. Structured-field window lengths are not reset times. No missing or malformed time is estimated. If there is no future reset, normal retry-budget behavior applies and the failure ends the turn as before.

## Ownership and order

The active adapter attempt loop is the single owner of the retry and its timer:

```text
provider 429 response -> classify RateLimited -> parse reset from that same response
  -> publish failed + scheduled status -> release admission -> abortable wait
  -> reacquire admission on next attempt -> retry original model request
```

The agent's current turn, abort signal, request admission, and model request remain authoritative. The wait holds no concurrency ticket. The existing Stop/cancellation path aborts the wait. No new session queue, timer owner, continuation prompt, persistence record, event protocol, or second command is introduced. Stream retries retain the existing retry-boundary rule: a response that has committed output or a tool call is never replayed.

## Retry boundaries and failures

- The feature applies to the default bounded retry budget after that budget is exhausted, and to ordinary eligible retries when a provider reset is known.
- An explicit single-attempt budget stays single-attempt.
- Existing model-fallback eligibility remains authoritative; a reset wait cannot suppress a selected fallback. As in the current Retry-After parser, `x-should-retry: false` prevents the response's timing headers from scheduling this reset continuation.
- Non-rate-limit transient failures remain bounded by the existing attempt budget and delay policy.
- Unknown, malformed, or already-passed reset times do not extend the attempt budget.
- A reset date beyond the platform timer maximum is waited in abortable timer-sized chunks, avoiding overflow and early retries. Once the failed response is converted to a relative delay, timer chunks use monotonic elapsed time; wall-clock adjustments do not shorten or prolong that wait.

## Migration

None. Absolute reset timestamps and raw reset header values are used only in-process and are not persisted or sent to another service. The existing retry status and log carry the chosen relative delay; response header values remain sanitized. The provider rate-limit snapshot and `/limits` behavior remain unchanged.

## Verification

A focused adapter test drives a bounded model request through scripted 429 responses with exact future reset headers, proves that the scheduled delay reaches the existing status event, verifies completion after the reset, and checks that missing reset, single-attempt policy, fallback, cancellation, and output-commit boundaries do not gain unauthorized retries. Existing non-rate-limit retry-budget and retry-after behavior remains covered separately.

The opt-in `tests/fixtures/row1381-provider-reset-cli.mjs` and desktop counterpart
bind unchanged row source to an existing build receipt and verify real loopback HTTP
requests against a scripted capacity peer. Each run owns a new private home, workspace,
databases, output directory and ephemeral port. The desktop gate uses ordinary Settings,
composer and Stop controls. Three initial failures exercise the existing visible retry
indicator. The peer refuses every attempt in the checked-out default budget, so only a
genuine reset extension can complete on the next attempt. Completion remains one turn,
and Stop during a separate exhausted-budget wait must prevent a later physical request
after the reported reset. A fresh turn after Stop must still complete in that same task.
Scripted responses prove deterministic wire and cancellation behavior, not live cloud
provider or real model inference. CLI evidence alone cannot qualify the desktop gate.
