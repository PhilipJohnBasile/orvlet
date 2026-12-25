# Orvlet Engine: multi-checkpoint prefix cache for sliding-window Flint (row 2161)

A rotating 513-token window cannot be rewound, so a prompt that shares only its first part with an earlier one cannot reuse the earlier
cache. `NativeFlintModel.prepare` (its prefill) keeps a copy of all 49 caches at every multiple of 2,048 prompt tokens, keyed by a SHA-256 of
the token prefix (`NativeFlintPrefixCheckpoints`). A prompt with cold caches resumes from the longest stored checkpoint whose prefix it shares
(the last token is always left for the first forward), prefills the rest in chunks aligned to the same 2,048 grid, and stores new checkpoints
as it goes. At most 64 are kept, least recently used first out, and never more than the memory cap (4 GiB by default; a checkpoint larger than
the cap is not kept). `status` reports count, bytes, cap, hits and misses; `memoryCapBytes`, `maximumCheckpoints`, `interval` and `enabled`
change it. Caches that already hold tokens (the Engine's own kept-cache reuse), prompts with masks or media, and prompts of 2,048 tokens or fewer
take the library's chunked prefill unchanged.

Executed (2026-10-26): `NativeFlintPrefixCheckpointsRow2161Tests`, 4 passed. Small model: a prompt sharing 70 of its tokens resumes at the 64-token
checkpoint and its first-token logits equal a cold prefill's to 1e-4; one changed token before a checkpoint rules that checkpoint out; the
count and byte caps hold and a disabled store stores nothing. Real weights: session A (19,000 shared tokens plus 1,200 of its own) stored 9
checkpoints (2.06 GB); session B (the same 19,000 plus 1,000 different tokens) resumed at 18,432 and its first token took 1.59 s against
28.65 s cold (18x), with identical logits (relative difference 0.0) and the same top token.
Not run: the cap shown in the Engine settings UI (only the `status` data and setters exist), a chat request through the HTTP route, the
retained bytes counted by the memory governor (they are not), and prompts shorter than 2,048 tokens (never checkpointed). Verdict PARTIAL.

## Settings, governor and HTTP (p5-cache, 2026-10-31)

- Each retained checkpoint takes a governor lease (`NativeFlintPrefixCheckpoints.reserve`, set at load); a refused
  reservation evicts the oldest checkpoint, and an eviction or clear releases the lease. Status reports `governedBytes`.
- `GET /v1/cache/stats` carries `flint_checkpoints`; `GET/POST /orvlet/cache/flint-checkpoints` reads and changes
  `enabled`, `maximum_checkpoints` (1-64), `memory_cap_bytes` (<=64 GiB) and `clear`. Control method `flintCheckpoints`
  does the same for Main; Settings → Model library shows the count, bytes, hits and a cap field.
- The prompt boundary no longer prefills a cold Flint prompt above the checkpoint interval on its fixed schedule: it
  uses the model's checkpointed prepare, so the HTTP path stores and resumes checkpoints.

Executed: real Flint int4 over HTTP (45K-token prompts sharing ~44.9K): second chat first token 3.29 s vs 22.79 s
cold (engine log; 5.8x by the client clock), 5 checkpoints / 4.04 GB governed, cap change to 1 GiB kept 1, clear kept 0;
`NativeFlintPrefixCheckpointsRow2161Tests` 4/4; UI source test; `pnpm typecheck`.
Not run: the Settings row in a real Electron window.
