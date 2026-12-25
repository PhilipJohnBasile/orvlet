# Compaction retry indicator names what is retrying

Ledger row 2177 (ThinkRail gap audit, clean-room from the behaviour in `apps/web/src/chat/SPEC.md`).
Extends `specs/model-context-compaction.md`.

## Behaviour

- When an **automatic** context compaction attempt fails with a retryable error, the next attempt (at most
  three in all) now starts after a short wait: 2 s before attempt 2 and 4 s before attempt 3. A cancelled turn
  does not sit through the wait. Manual compaction is unchanged (one attempt).
- The `retrying` compaction event carries `retryAt` (epoch ms of the next attempt). The compact timeline marker
  row carries `retry: { attempt, maxAttempts, retryAt? }` while the attempt waits and drops it when the attempt
  starts or the operation ends.
- The chat shows that marker as **`Retrying summarization (2/3) · next attempt in 2s`**, counting down each
  half second, in the compaction marker's place.
- A retry of the agent's own model request keeps its separate indicator beside the composer, now labelled by
  its own source: `Retrying agent request... 1/3`. The two indicators never share a label.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2177/README.md`.
Not run: a real provider failing a summarization.
