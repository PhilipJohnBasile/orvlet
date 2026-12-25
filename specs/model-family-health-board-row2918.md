# Model family health board (row 2918)

Settings → Model library → **Family health**. One page lists every model family with its newest trending checkpoints, what works,
the latest measured speed against each competing engine on this Mac, and any regression since the previous run. It is rebuilt each
time it opens from files in the board's **feed folder**; nothing is fetched and nothing leaves this Mac.

## Feed folder
`<data>/family-health/` with three subfolders, filled by the daily check, by the receipt scripts, or by the page's
**Add snapshots or receipts…** button (which copies recognised files in and refuses the rest with the reason; a file is never
overwritten by a different one):
- `trending/`: `orvlet.trending-model-families.v1` snapshots written by `scripts/trending-model-families.mjs` (row 1721), e.g.
  `node scripts/trending-model-families.mjs --out <data>/family-health/trending/$(date +%F).json --previous <older>.json`.
- `receipts/`: per-checkpoint family receipts from `scripts/n2-family-receipt.mjs` (load, chat, stream, tool and bench phases).
- `comparators/`: installed-engines comparator receipts (row 1451: lanes, cells, resident decode tokens per second).

## What the page shows (`packages/shared/src/family-health-board.ts`, pure)
- **Families** from the trending rows' `family`, receipts (by `model_type`, folder and label) and comparator weights, ordered with
  regressed families first, then by the newest checkpoint's trending score.
- **Newest checkpoints**: up to four per family from the latest snapshot: repository, trending rank, size, formats, and whether the
  Engine registers the architecture; "new" when the previous snapshot did not list the repository.
- **What works** per receipt: chat (a non-empty 200 reply), streaming, tool calls, reasoning and vision (the model's listed
  capabilities), context tokens, mean decode tokens per second, and the chip it ran on. A family with no receipt says so.
- **Speed** from the newest comparator receipt: the best Orvlet lane against every other engine on the same cell, with the ratio.
- **Regressions** (a drop of more than 10% or a flip, compared with the previous run): a family receipt of the same checkpoint and
  MTP setting that decodes slower or whose chat, streaming or tools check went from passing to failing; a repository the Engine
  supported in the previous snapshot and no longer registers; an Orvlet comparator lane that got slower than in the earlier comparison.

## Limits
- It reports what the files say. Families without a receipt or comparator show no speed, never an estimate.
- The comparator receipt is the 2026-10-24 installed-engines run; refreshing it means importing a newer one.
- The daily check is a script run by a person or a scheduled job; the app does not run it or reach the network itself.

## Verification
`tests/family-health-board-row2918.test.ts` (real repository files, regressions from changed copies, import and refusal); real run in
Electron: `tests/fixtures/family-health-board-real-app.row2918.mjs` with a real trending snapshot and a real family receipt of
2026-11-01 (`docs/parity-workstreams/receipts/n12-20261031/row2918`).
