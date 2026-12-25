# Versioned quality canons with weighted, evidence-gated criteria (row 1699)

Status: specified and implemented (2026-10-21; inspired by an earlier project's versioned quality
canons).

## Goal

Define immutable, SHA-256-sealed `slug@semver` quality canons containing weighted criteria,
`required` flags, severity tiers (`critical`, `major`, `minor`) and explicit `evidenceRequired`
gates; score task evaluations per task while downgrading unsupported `"pass"` claims to `"unknown"`;
and produce a model-swap retention report comparing a candidate model against a baseline model over
the same canon and task set.

## Contract (`@orvlet/shared` and `orvlet canon`)

`packages/shared/src/quality-canons.ts` and `apps/orvlet-cli/packages/cli/src/canon-command.ts`
provide:

1. **Canon schema and sealing (`createQualityCanon`, `verifyQualityCanon`)**:
   - Identified by `id: "${slug}@${version}"` (lowercase kebab-case `slug`, strict `MAJOR.MINOR.PATCH`
     `version`).
   - Contains `title`, `principles: string[]`, `failurePatterns: string[]`, `passThreshold: number`
     (in `(0, 1]`, default `0.8`), `publishedBy: "owner"`, `publishedAt`, and non-empty
     `criteria: QualityCriterion[]` with unique `id`, `title`, positive `weight`, `required: boolean`,
     `severity: "critical" | "major" | "minor"`, `evidenceRequired: boolean`, and optional
     `acceptedEvidenceKinds: string[]`.
   - `sha256` hashes the canonical JSON representation of the canon (excluding `publishedAt` and
     `sha256`). Any mutation of criteria, weights, flags or principles invalidates `verifyQualityCanon`.
   - Publishing (`orvlet canon publish`) requires `--owner`, writes mode `0600`, and refuses to
     overwrite an existing `slug@version` file so published canons remain immutable.

2. **Evidence-gated per-task scoring (`scoreTaskAgainstCanon`)**:
   - Verifies the canon's `sha256` first; refuses tampered canons.
   - Evaluates each criterion in the canon against the task's reported criterion results:
     - Missing criterion result -> effective status `"unknown"`.
     - If `criterion.evidenceRequired === true` and the reported status is `"pass"` or `"partial"`,
       the result must carry at least one non-empty evidence record (`{ kind, ref, summary? }`)
       whose `kind` is in `criterion.acceptedEvidenceKinds` (when specified). Otherwise the status
       is downgraded to `"unknown"` with `downgradedForMissingEvidence: true`.
   - Computes `weightedScore` (`sum(weight * score) / sum(weight)`, where `pass = 1`,
     `partial = 0.5`, `fail = 0`, `unknown = 0`), `requiredPassed` (all `required: true` criteria
     have effective status `"pass"`), `criticalFailures` (all `severity === "critical"` criteria
     whose effective status is not `"pass"`), and `passed = requiredPassed && criticalFailures.length === 0 && weightedScore >= canon.passThreshold`.

3. **Model-swap retention report (`compareCanonRetention`, `orvlet canon retention`)**:
   - Takes a verified `QualityCanon`, baseline model task evaluations, and candidate model task
     evaluations over matching `taskId`s (refusing empty or mismatched task sets).
   - Computes `baselineMeanScore`, `candidateMeanScore`, `retentionRatio`
     (`candidateMeanScore / baselineMeanScore`), `passRateDelta`, per-task score deltas,
     per-criterion retention and regressions (criteria that passed in baseline and regressed to
     `"fail"`, `"partial"` or `"unknown"` in candidate), `requiredRegressions`, and
     `heldUp: retentionRatio >= minRetentionRatio && requiredRegressions.length === 0`.

## Verification

- `tests/quality-canons-row1699.test.ts`: covers immutable canon sealing, tamper refusal, non-owner
  and overwrite refusals, evidence-gate downgrade from `"pass"` to `"unknown"`, required/critical
  gate failures, model-swap retention reports, and the `orvlet canon publish|verify|score|retention`
  CLI subcommands.
