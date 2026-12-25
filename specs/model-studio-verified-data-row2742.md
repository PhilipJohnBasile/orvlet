# Verifier-gated rejection-sampling data (row 2742)

Model Studio → Verified data. A local chat model in this window's Orvlet Engine writes N answers per brief
(`packages/shared/src/rejection-sampling-sft.ts` runs the loop). A hard gate (`mustMatch`, `forbid`, `maxWords`; every
condition must hold) decides which answers survive; the survivor with the best score becomes the SFT target (score = word
overlap with the brief's `reference` when it has one, otherwise 1). A brief with no survivor is dropped with its reason.
Optional grounding rows `{question, gold}` become pairs with two other golds as distractors, written as a chat row that asks
for the supported option.

Output folder `studio/verified-data/<name>/`: `train.jsonl` (SFT rows plus grounding rows, ready for New fine-tune), `sft.jsonl`,
`grounding.jsonl`, `report.json` (gate, kept records with every candidate score, dropped briefs, SHA-256). Nothing is trained
or sent anywhere else; one build at a time, at most 200 briefs, patterns at most 120 characters.

## Flywheel anti-collapse mixing and diversity-collapse stop

When `packages/shared/src/rejection-sampling-sft.ts` assembles multi-round flywheel SFT datasets (`assembleFlywheelSftMix`,
`validateFlywheelAnchorMix`, or `buildSftDataset` with `anchorRecords` / `roundHistory`):

- **Real-anchor + replay floor (`70/30` default).** A configurable `minAnchorShare` (default `0.30`, i.e. at most `70%`
  fresh verified synthetic and at least `30%` seed-replay / real-anchor rows) prevents pure-synthetic model collapse.
  Pure synthetic recursion (`0` anchor rows when `freshVerified` is non-empty and `minAnchorShare > 0`) is refused. When
  the anchor pool is smaller than needed for all fresh rows, fresh rows are ranked by verifier score and capped so the
  assembled dataset satisfies `anchorCount / totalCount >= minAnchorShare`.
- **Diversity-collapse stop (`evaluateFlywheelDiversityCollapse`).** Across rounds (`k >= 4`, default `k = 8`), if
  `pass@1` rises while `pass@k` stays flat or falls, the helper emits `"stop_flywheel_diversity_collapse"`.

## Verification
`tests/studio-verified-data-row2742.test.ts` and `packages/shared/test/rejection-sampling-sft.row2742.test.ts`; real run `tests/fixtures/model-studio-real-app.part6.mjs`, receipt
`docs/parity-workstreams/receipts/n12-20261031/app-part6/`.

## Not run
- Writer models larger than one billion parameters; verifiers that execute code (this gate is pattern and length only).
