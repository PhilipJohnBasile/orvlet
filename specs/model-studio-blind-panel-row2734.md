# Three-arm blind panel before an adapter ships (row 2734)

Model Studio → Blind panel. Builds on the gate in `specs/adapter-blind-panel.md` (an adapter ships only if it beats the
prompted base on average rank with zero fabrication). The resident Orvlet Engine answers held-out prompts three ways over this
window's loopback endpoint and token: the **base** model, the **prompted base** (the base model plus written instructions in a
system message), and the **adapter** (request-level `lora` with the integer id from `GET /lora-adapters`). Nothing leaves this Mac.

## Behaviour
- `startBlindPanel` (`packages/shared/src/train-and-export/studioBlindPanelRow2734.ts`): adapter id, JSONL of held-out prompts
  (`{prompt}` or `{messages}`; the first 2–12), the prompted-base instructions, max tokens, seed. Answers are greedy (temperature 0).
  The adapter must be in the library and listed by the Engine; its record's `baseModel` selects the Engine model.
- Each prompt's three answers get the labels A, B and C by a seeded per-prompt shuffle. The label-to-arm map stays in the main
  process: `listBlindPanels` and every response return the panel without it until the panel is judged.
- The person ranks the three answers of each prompt 1, 2 and 3 (once each) and ticks any answer that invents facts, then submits
  (`submitBlindPanel`). Incomplete or repeated ranks are refused. The main process maps labels back to arms and applies
  `evaluateThreeArmPanel`.
- A passing panel writes `shipped: { at, panel, averageRank, prompts }` into the adapter's `.orvlet-adapter.json`; a failing panel
  removes an earlier `shipped`. Either way `lastBlindPanel` records the outcome. A panel can be judged once.
- After judging, the UI shows the averages, the fabrication count, the verdict and which label was which arm.

## Limits
- The shipped mark is a record, not an enforcement: publishing a bundle does not yet refuse an unshipped adapter.
- Answers are one greedy sample per arm; a panel is a human judgement on a few prompts, not a benchmark.

## Verification
`tests/studio-blind-panel-row2734.test.ts` (shuffle, mapping, gate outcomes, hidden arms, runner against a fake Engine, shipped
mark set and cleared); real run in Electron with a real Engine and an adapter made in the app:
`tests/fixtures/model-studio-real-app.part8.mjs`.
