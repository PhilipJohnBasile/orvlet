# Concurrent requests share one prefill of a new common prefix (row 2430)

Status: audit contract for parity row 2430 (TensorFold). This document states the
behavior the row requires and what the shipped engine does today, so the ledger
verdict can be checked against a run instead of an assumption.

## Required behavior

When several chat requests arrive together carrying the same new system prompt
(a prefix no retained cache covers yet):

1. Only one of them prefills that prefix.
2. The others wait for that prefill and then reuse its retained cache instead of
   prefilling the same tokens again.
3. A test shows the last first-token time (TTFT) of the concurrent group falls
   versus the same group prefilling the prefix separately.

## Shipped mechanism (as read before the audit run)

- `NativePromptReuse` keeps one retained entry per partition plus a
  `SharedPromptPrefixTree` of retained branches. Both expose only *completed*
  caches: `publish`/`publishBatch` run after the producing request unwinds.
- `takeBatch` performs a one-shot lookup; nothing parks a request on a sibling's
  in-flight prefill. Two requests admitted to the same parallel batch with the
  same new prefix therefore both miss and both prefill.
- Whether clause 1 and 2 hold on the default API route depends on generation
  admission: if generations on one loaded model are admitted one at a time, the
  later requests wait at admission and then reuse the first request's retained
  cache, which satisfies the observable contract. If the route admits them into
  one parallel batch, the prefix is prefilled once per request and the contract
  fails.

## Audit

`docs/parity-workstreams/receipts/muse-2430/concurrent-prefill.mjs` starts a
fresh engine, loads one model, warms it, then runs concurrent arms of three
streamed chats with fresh system prefixes and tiny distinct user turns: one arm
sharing one prefix, one arm with three distinct prefixes, plus a sequential
shared-prefix control and a same-conversation appends control. It records
per-request TTFT and the `/v1/cache/stats` counters around each arm.

The row is `Have` only if the shared arm shows exactly one cold miss for the
prefix (the other requests hit, with reused tokens covering the prefix) and its
last TTFT is materially below the distinct arm's last TTFT.

Measured on Qwen3.8-27B (default VLM load, paired-text route) with ~21.7K-token
prefixes: the shared arm took one cold prefill (2 store misses = main + draft of
one request), the two waiters hit and reused 20,480 tokens each (94% of the
prefix; the tail after the last shared chunk checkpoint is prefilled per
request), and last TTFT was 30.4 s against 82.7 s for the distinct arm. The
sequential control matched (same counters), and the appends control reused as
row 2978 established. The outcome the row requires therefore holds on the
default API route: generations on one loaded model are admitted one at a time,
so concurrent requests wait at admission and then reuse the first request's
retained cache. There is still no in-flight dedup inside a parallel batch
(`takeBatch` remains a one-shot lookup); routes that batch rows in parallel are
not covered by this measurement.

Measured boundary: with ~4.7K-token prefixes nobody reused, sequentially or
concurrently. A prompt that prefills as a single chunk has no interior chunk
checkpoint to resume from (`NativePromptSchedule.standard` returns one chunk at
or below the prefill step), so sharing engages once the prompt spans multiple
chunks with a shared leading chunk end. Exact-repeat requests still hit the
prompt-boundary row at any size.
