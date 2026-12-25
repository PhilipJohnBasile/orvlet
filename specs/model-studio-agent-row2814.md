# Agent-driven training with approvals (row 2814)

Two app-control tools (`specs/app-control-tools.md`): **`app_plan_training_job`** (read-only; no prompt) takes a job and measurable success criteria — `fine_tune` (local model, JSONL dataset, name, iterations), `merge_adapters` (adapters of one base, weights, name) or `quantize` (MLX, bits) — and returns a plan. **`app_start_training_job`** takes that plan back. It is always-ask (`alwaysAskInTasksGroup`: no "always allow", the approval reviewer and remembered rules cannot approve it); the prompt shows Orvlet's job summary, expected cost and success criteria and warnings, rendered from the plan, not from agent prose.

Path: Host tool → `AppControlTrainingPort` (`appControlHost.ts`) → Host bridge (`trainingAgentMainBridge.ts`, private `training-agent-request` message) → Main (`trainingAgentService.ts`). Main computes the cost (fine-tune: `planTraining`, calibrated from this Mac's finished jobs or labelled rough; quantize: disk = size × bits ÷ 16; merge: small) and signs the plan with HMAC-SHA-256 under a per-run secret. A start request is refused unless the signature matches (any changed field, or a plan from another run, fails), the plan is under 30 minutes old, and then runs the ordinary supervisor request (`startTraining`, `quantizeMlx`, `saveSoup`), so the licence gate, busy checks and power policy still apply.

Not covered: data preparation jobs are not offered to the agent (dataset assembly needs interactive review).

## Verification
`tests/training-agent-row2814.test.ts` (sign, tamper, stale, other run, each kind); real app receipt `docs/parity-workstreams/receipts/n12-20261031/row2814/` from `tests/fixtures/model-studio-agent-real-app.row2814.mjs` (scripted chat model; deny starts nothing, allow starts a real fine-tune, an altered plan is refused).

## Not run

- Data-preparation jobs are not offered to the agent; only fine-tune jobs were run end to end through the agent (approve, deny and forged-plan paths).
