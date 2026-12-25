# Local GRPO training

Status: implementation contract for the row-479 RL slice. This is a feature-scoped supplement to `specs/train-and-export.md`; the parent-owned integration reference in that existing specification is still pending file ownership.

## Purpose and boundary

Add one reward-driven, on-policy training method for local MLX chat models. A GRPO job samples several answers from the current policy for each prompt, scores each answer with Orvlet's built-in deterministic verifier, and updates the LoRA adapter from within-prompt relative rewards. It uses only the already selected local Python/MLX add-on and local files. It does not add a reward-model service, user-executable scoring code, telemetry, model downloads, or a network path.

SFT remains supervised fine-tuning of text/chat/completion records. DPO remains offline optimization over fixed `prompt`/`chosen`/`rejected` pairs. GRPO is a third method and must not be described as DPO.

## Input and reward

- Input is the existing `completions` dataset: each record has a non-empty `prompt` and `completion`. For GRPO, `completion` is the expected answer used only as a local reward target; it is never appended to the prompt or used for teacher-forced policy loss.
- A dataset can use the existing selected JSONL path or an immutable reviewed prepared snapshot. The existing source hash, train/validation/test separation, and dataset limits remain authoritative. A prepared `test` split is never sampled during training or validation.
- A prompt is rendered using the selected base model's chat template as one user turn with a generation prompt. Generate `groupSize` responses from the current policy, bounded by `maxSequenceLength`, then stop at the tokenizer's EOS token.
- The verifier applies Unicode NFKC normalization, case folding, and whitespace collapsing. Reward is 1 for an exact normalized match and 0 otherwise. Do not log or emit prompts, targets, or generated answers.
- Normalize rewards within each prompt group to zero-mean, unit population variance. A group whose rewards have zero variance has zero advantage, contributes no policy gradient, and is skipped; this is standard GRPO.
- If no group in an optimizer batch has reward variance, the batch applies no update and training continues with the next batch. The progress event for that iteration reports the batch's mean reward, `trainLoss: null`, no gradient norm, and the job's running `skippedBatches` count, so the UI says plainly that the batch was skipped because every answer in each group scored the same.
- `grpoUniformBatchLimit` (1–64, default 8) bounds consecutive skipped batches. When that many consecutive batches are all uniform, training stops early:
  - If at least one update was applied, the adapter is saved, a checkpoint is reported, and the job completes with `stopReason: "noRewardVariance"` and the last iteration reached. The job detail says that rewards had no variance for that many consecutive batches, so further steps could not change the adapter. Typically the policy now answers every training prompt the same way (all right or all wrong).
  - If no update was ever applied, the job fails with an actionable error (add prompts with answer diversity, raise the temperature or group size) and no adapter is reported as trained.

## Optimization and settings

- Follow Group Relative Policy Optimization (GRPO), as described in DeepSeekMath (arXiv:2402.03300): for each prompt, draw a fixed group from the current policy, normalize scalar rewards within that group, and optimize the clipped token policy ratio against the detached old policy. Add the paper's nonnegative KL estimator against the frozen base policy: `exp(log πref − log πθ) − (log πref − log πθ) − 1`. Average masked token terms within each response, then across valid responses. Prompt tokens and padding never contribute. The base is the same local model with its LoRA update disabled; no second model copy, endpoint, or reward model is introduced.
- Use mlx-lm's public `generate_step` and `make_sampler` APIs for sampled actions, `orvlet_training_modes.configure_trainable` (LoRA only for GRPO) for adapter layers, and MLX `nn.value_and_grad` with the job's selected optimizer (Adam by default; row 1555) for updates. Rollout sampling and old-policy scoring use the same temperature-scaled categorical distribution. Recompute action log-probabilities with teacher-forced model calls; do not train from the generator's diagnostic/base log-probabilities. Freeze old-policy and reference scores for all PPO epochs of an update. `grpoEpochs` is bounded to 1–4 (default 2).
- `batchSize` is the number of prompts per update. `grpoUniformBatchLimit` is described above. `grpoGroupSize` is bounded to 2–8 (default 4) and controls responses per prompt. `grpoClipEpsilon` is bounded to 0.05–0.4 (default 0.2), generation `grpoTemperature` to 0.1–2 (default 0.7), and `grpoKlCoefficient` to 0–1 (default 0.04). Validate all values before job allocation.
- The memory estimate includes `batchSize × grpoGroupSize` generated sequences and their policy/reference score tensors. It remains an estimate; the job reports the measured peak.
- Seed rollout sampling from the user-visible training seed and global iteration. Store only aggregate reward and loss metrics in job state; never persist raw prompts, targets, or rollouts.

## Ownership, protocol, and lifecycle

Main's `TrainingSupervisor` and `TrainingJobStore` remain the sole owners of job admission, job state, progress persistence, and worker lifecycle. The UI sends the existing validated `trainAndExport` request. Main validates the method/data pairing and all settings before staging an immutable job snapshot and starting the existing supervised Python worker. The worker reports only the existing bounded JSON-lines event protocol plus aggregate reward values; Main validates events, folds them through the existing attempt-aware job reducer, and ignores events from stale attempts.

Pause and stop take effect between optimizer steps and save the LoRA checkpoint. Applied updates are never lost: when the worker stops for any reason after at least one update (completion, early stop, pause, stop, or a training error), it first saves the adapter and reports a checkpoint for the last iteration reached. Resume uses the last checkpoint and the existing stated boundary that optimizer moments are restarted. Unexpected process exits use the existing bounded restart policy; a worker-reported validation or training error marks the job failed and does not auto-restart. The user's source file and prepared snapshot are never modified or deleted.

A GRPO request still requires the user to select a local MLX chat base model and press Start. The existing power-policy, one-active-job, Python add-on, job-directory, parent-death watchdog, and environment isolation boundaries remain unchanged. The worker remains offline. No task/session state, CommandInbox command, tool approval, or permission mode is involved.

## Acceptance

1. Pure and tiny MLX tests verify answer normalization/reward, group-relative advantages, masked clipped/KL loss and gradients, including uniform-reward, non-finite-gradient and invalid-input cases, uniform-batch skipping, the consecutive-uniform early stop with and without prior updates, and that a training error after an update still saves the adapter.
2. Main tests prove completion data is admitted for GRPO, preference data remains DPO-only, invalid method/data pairs fail before job creation, and the method/reward aggregates survive job persistence and resume without stale-attempt updates.
3. UI tests show GRPO's expected-answer semantics and bounded settings, gate Start on a valid completion dataset/model/Python add-on, and display aggregate rewards without exposing raw data.
4. A short local run on an already-present small MLX model produces sampled rollouts, nonzero reward variance, an updated adapter with a verifiable checksum, persisted reward/progress, and an adapter that loads through the Engine. Record the exact model, machine, dataset hash, iterations, and outputs. This local runtime result does not by itself establish packaged Electron acceptance.
5. Typecheck, lint, architecture checks, targeted tests, actual local-model evidence, and packaged application/UI acceptance are reported as separate gates. No hosted Actions, model download, or full application build is required for this contract.
