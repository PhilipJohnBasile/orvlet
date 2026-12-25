# Background results open their own round

Ledger row 2180 (ThinkRail gap audit, clean-room from the behaviour in `apps/web/src/chat/SPEC.md`).

A finished background command, subagent or workflow whose result starts an agent turn is shown as its own
round in the chat: a separate turn group with its own divider (the task title) and its own completion time,
never folded into the earlier round that started the task. A review "Fix" request that starts a turn is a
user comment turn and has its own user message and round the same way.

## Existing behaviour this row pins

- A background result turn has its own turn id (`data-turn-id`) and `backgroundSource` on its turn header; the
  conversation timeline groups by turn id, so the result cannot join the earlier round.
- The round's divider is the background task's title (`originMeta.title`), not "Worked for ...".
- The round's footer shows its own `Completed <time>`.

## Verification

`tests/fixtures/background-result-round-real-app.row2180.mjs` (real Electron, scripted loopback model).
Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2180/README.md`.
Review Fix request: `tests/fixtures/review-fix-round-real-app.row2180.mjs` (real Electron, scripted reviewer) passed on 2026-10-31: the fix turn is its own round with its own user message and completion time (receipt `docs/parity-workstreams/receipts/p9-forge-20261030/row2180/`). Not run: a finding from a real model; a background subagent or workflow result.
