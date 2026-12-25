# Engine token confidence and loop monitor

## Goal

Expose bounded token-distribution diagnostics from Orvlet Engine's MLX and GGUF generators while
they stream. The local engine reports each generated token's normalized entropy, while the runtime
tracks rolling perplexity from the selected tokens' log-probabilities. The existing loop monitor
can use the chosen-token confidence signal together with repeated visible text to flag a loop or
stop and retry one step according to the user's saved setting.

These values describe the model's distribution. They do not measure factual accuracy, prove that a
claim is a hallucination, or authorize an action. Providers that do not return the required signal
produce no diagnostic; the runtime does not estimate or synthesize one.

## Ownership and delivery

```text
MLX / GGUF logits
  → native token record (chosen logprob + normalized entropy)
  → local OpenAI-compatible stream chunk
  → adapter's runtime-only token-metrics callback
  → one watch owned by the main model step
  → live transcript projection and existing loop-monitor action
```

- Each native generator computes entropy from the full finite logit row it already uses to compute
  the chosen token's log-probability, before sampler selection and sampler filters. Entropy is
  Shannon entropy in nats, normalized by `ln(vocabulary size)` into `[0, 1]`; a one-token
  distribution has entropy `0`. Masked or non-finite logits have zero mass. A row with no finite
  logits has no metric. The `0.20` loop cutoff is a fixed initial policy, not an empirically tuned
  per-model threshold. Entropy itself is not a calibrated cross-model score.
- A generated token record carries its chosen-token log-probability and optional entropy. This is an
  additive, optional stream field; OpenAI `logprobs` response fields keep their existing shape.
- The adapter passes runtime-only numeric metrics with the token text before local stream
  hold-back. The callback is scoped to the request and is never serialized into model history,
- The main-step owner attaches only the rolling aggregate to the existing `ModelStreaming` text
  delta, throttled to at most once every 250 ms and once at stream end. This lets the assistantText
  row reconstruct the strip without a second event stream; individual values are not attached to the
  transcript or model history. Existing user-enabled local model-I/O capture retains its own policy
  for raw provider responses.
- The main model step is the sole owner of rolling values and loop detection. It retains at most
  64 valid token records in memory. Rolling perplexity is `exp(-mean(logprob))`; rolling normalized
  entropy is the arithmetic mean of valid per-token entropy values.
- Any transcript strip is a derived view of the main step's live numeric summaries. It is omitted
  when a step supplies no metrics and cleared with that step. It cannot be used by subagents or
  auxiliary requests.
- Loop actions retain the existing low-confidence behavior and add one bounded low-entropy branch:
  visible repeated text plus a rolling mean normalized entropy below `0.20`, after at least 8
  entropy-scored tokens in the 64-token window. The threshold is fixed and backend-local; it is
  separate from the user's existing chosen-token confidence threshold. Both branches still require
  the monitor to be enabled and use the user's selected `flag` or `stop` action. Entropy and
  perplexity are diagnostics, not a factuality classifier. `flag` leaves output untouched; `stop`
  discards the partial answer and retries once with the existing reminder. Stop and permission
  behavior are unchanged.

## Validation and failure behavior

- Ignore non-finite values, positive log-probabilities, out-of-range entropy, and malformed token
  metrics. Do not report zero or a default score for a step without signal.
- If entropy computation is unavailable for a token, still deliver its valid chosen-token
  log-probability. If any delivery field is rejected or missing, generation continues normally.
- On cancellation or stream failure, discard live summaries with the aborted step; never attach
  them to a later request or retry.
- Keep the existing stream-rule and loop-monitor admission, turn ownership, stop limits, and stale
  result defenses intact.

## Verification

- Native arithmetic tests cover stable entropy on known distributions, uniform and deterministic
  rows, masked logits, and rows without finite values. Wire tests prove the field is optional and
  bounded.
- Adapter/runtime tests prove token metrics reach only the owning main-step watch, rolling values
  are bounded and computed correctly, malformed or absent metrics create no strip, a repeated
  low-entropy stream is detected even when chosen-token confidence is high, and low entropy without
  repeated text is not detected. The fixed entropy cutoff is strict (`< 0.20`), requires 8 valid
  entropy values and uses only the most recent 64 scored tokens; missing or non-finite values cannot
  trigger it, and confident repetition at or above the cutoff remains unflagged.
- A local scripted stream proves the transcript strip updates and clears, while the existing loop
  monitor flag/stop tests continue to prove output preservation, discard, and one retry.
- Native build/runtime and real Electron model acceptance are reported separately from source tests.
