# Verifier gold-set audit and composite verifier

Rows 2796 and 2797. Independently implemented Orvlet code, pure TypeScript in
`packages/shared/src/train-and-export/verifierAuditRows2796-2797.ts`. No I/O, no model, no network.

## Vocabulary

A verifier is a function taking a sample and returning pass or fail (sync or async). Wrapping a command, a test
runner or a judge model into that function is the caller's job; this module never spawns anything.
A gold set is a list of samples each labelled `good` or `bad` by a human or a trusted source.
A false positive is a bad sample that the verifier passes. A false negative is a good sample that it fails.

## Row 2796: gold-set audit gate

`auditVerifier(verifier, goldSet, policy)` runs the verifier on every gold sample and reports counts, the
false-positive rate (FP / bad), the false-negative rate (FN / good), a Wilson 95% upper bound on the false-positive
rate, and the number of verifier errors. A thrown or rejected verifier call counts as a fail and is tallied in `errors`.

The audit refuses (`usable: false`, with English `reasons`) when any of these hold:
- the false-positive rate exceeds the user-set `maxFalsePositiveRate` (required, no default);
- the gold set has fewer than `minBad` bad or `minGood` good samples (defaults 5 and 5), because a rate cannot be
  trusted without both classes;
- the verifier errored on more than `maxErrorRate` of samples (default 0.05).

`requireAuditedVerifier(verifier, report)` returns the verifier only when the report is usable and throws
`VerifierRefusedError` otherwise. Data filters and RL reward code must obtain their verifier through it.
The audit never edits samples and keeps no state.

## Row 2797: composite verifier

`fitCompositeVerifier(checks, goldSet, options)` combines several weak checks (tests, schema, regex, judge model).
1. Every check is run once per gold sample, giving a 0/1 feature vector.
2. The gold set is split deterministically (seeded, stratified by label) into train and held-out parts.
3. Weights and a bias are fitted on train by L2-regularised logistic regression with full-batch gradient descent
   (fixed iteration count, zero start, so the result is deterministic).
4. The decision threshold is chosen on train: the lowest false-positive rate whose false-negative rate stays at or
   below `maxFalseNegativeRate` (default 0.25); ties go to the lower false-negative rate.
5. On the held-out part the composite and each single check are measured. The best single check is the one with the
   lowest held-out false-positive rate among checks whose held-out false-negative rate is within
   `maxFalseNegativeRate`; if none qualifies, the highest Youden J (recall minus false-positive rate).
6. `compositeBeatsBestSingle` is true only when the composite stays within the false-negative limit and its held-out
   false-positive rate is strictly below the best single check's. The report states this plainly, including when false.

The composite is then itself audited with `auditVerifier` on the held-out part against the user's
`maxFalsePositiveRate`, so the 2796 refusal rule applies to it too. Held-out data is never used for fitting.

## Report

`VerifierAuditReportSchema` and `CompositeVerifierReportSchema` (zod) describe the JSON-serializable results for a
later UI. `parseVerifierAuditReport` and `parseCompositeVerifierReport` validate untrusted input. Rates are numbers in
[0, 1], or null when their denominator is zero.

## Limits (stated, not hidden)

- Rates are only as good as the gold labels; the module cannot detect mislabelled gold samples.
- Checks are treated as binary. Correlated checks add less than independent ones; the report shows per-check numbers
  so a user can see when a combination does not help.
- A small held-out part gives wide uncertainty; the Wilson bound is reported for the composite as well.

## Verification

`tests/verifier-audit.row2796-2797.test.ts` uses seeded synthetic checks with known noise, a gold set where the
combined gate must beat every single check on held-out cases, a correlated-checks case where it must not be claimed,
refusal cases, determinism, and schema round trips. Real tests, schemas, regex and a judge model are not run here.
