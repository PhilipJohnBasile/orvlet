# Paired arm evaluation (row 2361)

A routing or policy change (`specs/shadow-adaptive-routing-row1545.md`) is judged by replaying the
same tasks under four arms: `static`, `shadow`, `route` and `full`. `evaluatePairedArms` in
`packages/shared/src/paired-arm-evaluation.ts` runs a caller-supplied runner for every task and arm in
a fixed order and returns a report.

- **Byte-comparable prompts.** The runner returns the exact bytes of the task's first model request.
  The report stores only their SHA-256. The task prompt is the request's last user message together
  with the model id and the offered tools (`taskPromptSha256`); the system message and the
  evaluation's warm-up turn are excluded, because a real model can word the same warm-up answer
  differently between arms. A task whose four first prompts do not hash equal is listed as
  excluded and is left out of every difference, because the arms then did not face the same input.
- **Hash-only artifacts.** The report holds task names, hashes, pass/fail booleans and counts. No
  prompt text, response or file content is kept.
- **Paired difference.** For each of shadow, route and full against static: tasks better, worse and
  equal, both pass rates and the pass-count delta, over the compared tasks only.
- No network, clock or randomness in the module; the runner owns all effects.

## Executed
`pnpm exec tsx --test tests/paired-arm-evaluation.row2361.test.ts` with a scripted runner.

## Live runner (row 2361)

`scripts/evaluate-adaptive-routing-row1545.ts` runs the sealed workload under the same four arms with
two real local llama-server models and the real protocol agent. Each run records the full SHA-256 of
its task prompt (last user message, model id and tools; system and warm-up turns excluded) and the
script writes `paired-arms.json` (`summarizePairedArms`) plus the printed paired difference. The
entry point `evaluatePairedArmsByHash` accepts those hashes directly, so the live path never holds
prompt text. A task missing an arm is named in `incompleteTasks` and left out of the differences.

The 24 arm runs are split across bounded invocations for the machine lane: `--tasks` selects a group
and appends to `runs.jsonl`, and `--report-only` rewrites `report.json` and `paired-arms.json` from
the runs already recorded without starting a model. The report covers every run in the output folder,
so the split does not change the pairing.

## Not run / open
The live runner uses the sealed 6-task workload only; a larger held-out set and hosted providers are
out of scope for this row.

## Executed live
See `docs/parity-workstreams/receipts/w97-20261030/2361/README.md` for the real two-model run and its
`paired-arms.json`.
