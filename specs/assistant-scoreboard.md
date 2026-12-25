# Judged assistant scoreboard (row 2730)

Library behaviour, ported by method from the owner's sole-authored earlier project (MIT; recorded in receipts). Scoring, hard-failure cap at 1, per-capability table and comparison implemented; no real serving-path run or model judge yet.

Module: packages/shared/src/assistant-scoreboard.ts. Not wired to a user-facing surface yet; no data is sent anywhere and no network is used.

Wired in Settings → Evaluations: `scoreboardFromJudgments` builds the per-case scoreboard of a judged run and the judge reports hard failures that cap its score (specs/post-run-model-scorers.md, "Hard failures and the scoreboard").
