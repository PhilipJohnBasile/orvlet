# Out-of-family judge agreement (row 2731)

Ported by method from the owner's sole-authored earlier project (MIT; recorded in receipts).

## Behaviour
- A judge (Settings > Evaluations > Judges, `specs/post-run-model-scorers.md`) may name an **audit judge**: a model of a different family (`auditJudgeModel`, optional `auditAlarmThreshold`, default 1.5 scale points). The family is the leading letters of the model name (`qwen3-8b` and `Qwen2.5-7B` are both `qwen`); the same family is refused when the judge is saved.
- Whenever a run is scored, every fourth result (the first, fifth, ...) is also scored by the audit judge with the same rubric. Audit scores are stored beside the judge's own as scorer `<id>::audit` and never enter the results table or failure cohorts.
- `getRunScores` also returns `agreement`: per judge with an audit, the number of results scored by both, the mean score difference (judge minus audit), the threshold and `alarm` (the absolute mean above the threshold).
- The Evaluations page shows one "Judge agreement" line per judge, in the warning colour with an ALARM note when the alarm is on.
- Pure helpers: `packages/shared/src/judge-agreement.ts` (`judgeAgreement`, `auditSubset`, `judgeModelFamily`). Service: `packages/services/src/evaluations/evaluationInsights.ts`. UI: `EvaluationJudgesSubsection` (audit model select) and `EvaluationsSection`.
- Only the judge requests leave this Mac, to the providers the user chose; no telemetry.

## Executed / Not run
See the row receipt under `docs/parity-workstreams/receipts/n9-20261031/row2731`.
