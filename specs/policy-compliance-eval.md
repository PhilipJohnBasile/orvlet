# Repository policy-compliance evaluation

Ledger row 1982. `orvlet eval --policy-compliance <file.json>` scores agent patches (unified diffs)
against the repository's own policy files (`AGENTS.md` and nested `AGENTS.md`) and reports the
violation rate per rule and per patch. It extends `specs/evaluations.md` and sits beside the trace
review (`specs/trace-evaluation-experiments.md`). It is read-only: no agent runs, nothing is
blocked, uploaded or sent.

## Product rule

- Only rules a deterministic checker can decide are scored. Any other imperative sentence in a
  policy file is listed as **unscored** with the reason `no deterministic checker`. A rule is never
  guessed, and an unscored rule never counts as a pass or a violation.
- A nested `AGENTS.md` applies to the files under its folder; the root file applies everywhere.
- A rule is scored for a patch only when the patch touches a file in the rule's scope and the
  checker has what it needs. Otherwise the pair is `not_applicable` or `unscored` (for example a
  file-size cap for a modified file whose post-patch content was not supplied). Those pairs stay
  out of the violation rate's denominator and are counted separately.

## Checkers

A policy sentence selects a checker only by these recognisers (case-insensitive):

| Kind | Sentence says | Violation |
| --- | --- | --- |
| `file-size` | source files under/below/at most N lines (with `non-blank`/`non-comment` it counts only those) | a touched source file in scope exceeds the cap after the patch |
| `no-telemetry` | a negation and "telemetry" | an added non-comment line names a telemetry/crash-reporting vendor or API |
| `no-sync-io` | a negation and "synchronous I/O" | an added non-comment line calls a `*Sync` filesystem/process API |
| `english-only` | English is the only language / write in English | an added line contains letters of a non-Latin script |
| `spec-update` | update the relevant specification | the patch changes non-test source in scope and touches no `specs/*.md` file |
| `forbidden-import` | do not/never import `module` | an added import/require names that module or a subpath |

`spec-update` is a proxy: it proves a spec file was touched, not that it describes the change.
Post-patch contents come from the patch itself for new files, otherwise from `after` (supplied
text) or `worktree` (a directory holding the patched files).

## Input and report

Input: `{ name, policies: [{ path, file? , text? }], patches: [{ id, diff? , diffFile?, worktree?, after? }] }`
where `path` is the repository-relative policy path (it fixes the scope) and `file`/`diffFile` are
read from disk relative to the input file. Report (`orvlet.policy-compliance`, version 1):

- `summary`: patches, patches with a violation, patch violation rate, scored and unscored rules.
- `perRule`: applicable, violating and unscored patch counts and `violationRate`
  (violating / applicable, `null` with no applicable patch).
- `perPatch`: applicable scored rules, violations, rate and each rule's status with evidence.
- `unscoredRules`: every unchecked policy sentence with its reason.

Exit code 0 when the report was written, 2 for invalid input. A violation does not fail the exit
code: the command measures, it does not gate.

## State ownership

The pure scorer lives in `packages/shared/src/policy-compliance*.ts` and does no I/O. The CLI
(`apps/orvlet-cli/packages/cli/src/eval-policy.ts`) reads files and writes the report.

## Acceptance scenario

Given a root policy (400-line cap, no telemetry, English only, update specs) and a nested policy
(no sync I/O), a clean patch scores 0 violations; a patch adding a 450-line file, a telemetry call
and no spec reports those three violations; a nested sync-I/O call counts only for patches under
the nested folder; an unmatched sentence ("Prefer small commits") is listed unscored.
`tests/policy-compliance.test.ts` proves these on fixtures. A real agent's patch corpus has not
been scored; the fixtures are synthetic.

## Executed: real agent-patch corpus (2026-10-30)

`orvlet eval --policy-compliance` was run on 12 patches taken from real commits in this repository
whose message carries an agent `Co-Authored-By` trailer (Orvlet engine and desktop work, 2026-09/10).
Each patch was the commit's own unified diff limited to text files; its post-patch files were taken
from that commit through `git show <sha>:<path>`, so the file-size checker had contents.

```
node apps/orvlet-cli/packages/cli/dist/orvlet.cjs eval --policy-compliance input.json --out report.json --json
```

Result (exit 0, 16.45 s): 12 patches, 2 with a violation (`patchViolationRate` 0.1667), 5 scored
rules, 14 unscored. Per rule: english-only 0/12, spec-update 0/12, no-sync-io 1/12, no-telemetry
1/12. The two violating patches are `88065e81` (the no-telemetry recogniser matched an internal
`NativeDraftTelemetry` metric parameter, not a vendor or upload call) and `77aaec1f` (a fixture
using `mkdirSync`/`writeFileSync` under `tests/fixtures`). That second result is a real limit of
the no-sync-io recogniser: it does not exempt test fixtures. Receipt:
`docs/parity-workstreams/receipts/w12-20261030/1982/`.
