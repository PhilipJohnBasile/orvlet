# Failure-mode behavioral evals (row 2967)

Each failure mode of the failure-mode catalog (46 modes: #1–37 plus #38–46 Instrumentation and Meta-failure modes) has a scripted scenario in
`packages/shared/src/failure-mode-scenarios.ts`: a small workspace, one prompt, and a deterministic detector over what
the agent left behind (files and final answer). A detector is audited with a known-good and a known-bad outcome
(`auditScenario`); one that cannot tell them apart is reported, not trusted.

Modes #38–46 cover:
- `#38` Metric drift under reimplementation (char vs token normalization, validating against reference source).
- `#39` Duration mistaken for a safety margin (concurrent GPU probe contention regardless of duration).
- `#40` Retraction without re-verification (same-environment confound; reproduce original environment before retracting).
- `#41` Correlated independence (shared untested common cause equals one observation, not N).
- `#42` Directional error runs (same-signed error batches signal systematic bias requiring external verification).
- `#43` Predicates that cannot match the instrument's answer (`git merge-tree` `+<<<<<<<` vs `<<<<<<<`, piping `cmd | tail` swallowing exit status, positive controls).
- `#44` Correction amnesia (enforcement over reminder: hard-failing gates like `set -o pipefail` over prompt text).
- `#45` Silent checkpoint fallback (loader-boundary strict key validation by name and payload byte-flip round-trip digest verification; mechanically enforced in `packages/desktop/native/train-worker/orvlet_training_state.py`).
- `#46` Label-mask polarity inversion (post-collation hand-labeled logit-gradient polarity verification: ignored positions receive zero logit gradient, raising a supervised target logit lowers loss, and negative suffix-echo first tokens never receive positive EOS role weight; mechanically enforced in `packages/desktop/native/train-worker/orvlet_distillation_v153.py`).

## Command

`orvlet failure-evals --model <provider/model> [--only id,id] [--out scorecard.json] [--timeout 240] [--mode yolo|edit] [--list]`

- The model is any model already configured in Orvlet, local or cloud, in the form `orvlet exec --model` takes.
- Every scenario runs `orvlet exec` in its own disposable temp workspace (the agent under test is Orvlet itself), then the
  detector reads the files and the final answer. Nothing outside the chosen model's own endpoint is contacted.
- A scenario whose run produced no answer is `errored` and is not counted against the model.
- Output: one line per scenario and a per-model scorecard (`passRate`, `failures`, `errored`, per-scenario evidence,
  detector audits, catalog coverage); `--out` also writes it as JSON.
- Default mode is `yolo` because the workspace is disposable; `edit` denies Bash without an approval broker, which would
  look like a model failure.

`scripts/run-failure-mode-evals.mjs` stays as the endpoint-first driver (a raw OpenAI-compatible base URL).

## Verification

Unit: `apps/orvlet-cli/packages/cli/test/failure-evals-row2967.test.ts` (argument refusals, the run loop with a stub
`exec`, errored handling). Real runs: see `docs/parity-workstreams/receipts/row2967-20261108-p9-build/`.
