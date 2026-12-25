# Local System One decision training — row 1431

## Status and scope

This is an independent Orvlet decision-tuning contract. It adds a locally trained LoRA decision adapter to the existing `POST /v1/systemone` scorer. It does not reproduce Jev weights, claim TypeSafe's undisclosed RLCD recipe, collect Jev outputs, or add a hosted dependency. The public information for RLCD names an objective but does not publish a reproducible loss or recipe; Orvlet therefore names and documents its own objective rather than implying equivalence.

## Decision input and score contract

Training uses only immutable prepared datasets with all three `train`, `valid`, and `test` splits. Each record is completion-format data whose `prompt` is a complete raw prompt for `orvlet-systemone-labels-v1` and whose `completion` is the correct one-letter candidate label. The prompt contains non-empty state, question instructions, and 2–26 unique lettered options in candidate order, ending in `Answer: `. Its answer label must be one of those option letters. Labels must each encode as one distinct tokenizer token and decode back exactly. Training and serving use the same pinned prompt revision, raw-completion tokenization, and fixed temperature 1 contract as native batched System One.

At inference the scorer softmaxes only the permitted A–Z logits in the request's option order. The highest probability selects the typed answer; the full normalized distribution remains available. Confidence is distribution concentration, not correctness probability. Training updates the local model's LoRA weights; no standalone classifier state or extra serving endpoint is introduced. A user explicitly applies the resulting adapter when loading its matching MLX base through the existing engine load contract.

## Objective

For each labeled example, let `z` contain only logits for the candidates present in that example, in option order; let `p = softmax(z)` and `y` be the one-hot labeled choice. Minimize:

`L = mean(-log(p_y) + lambda * sum_i((p_i - y_i)^2) / C)`

where `C` is the number of present candidates and `lambda` is a bounded, recorded Brier coefficient. The first term is multiclass log loss; the second is the multiclass Brier score. Both are proper scoring rules. This is a direct candidate-distribution objective, not token-sequence SFT, pairwise DPO, or exact-match GRPO. It uses only owned or explicitly licensed human-authored labels. It neither needs nor accepts model-generated reasoning, teacher probabilities, or Jev-service outputs. Proper scoring rules do not guarantee calibration on a new task.

## Dataset provenance and protected test

Before admission, the user reviews and records the label source, author/owner, SPDX license or an owned-work declaration, and a confirmation that the labels do not contain Jev outputs. The receipt binds the declared provenance to the exact source hashes and reviewed prepared manifest. The declaration is not an automatic rights determination. Missing, changed, or contradictory provenance refuses admission.

Split assignment is reviewed before training. Normalized state/question/ordered-option input groups cannot cross splits; each split must contain independent groups. The training worker reads only `train.jsonl` and `valid.jsonl`; the protected `test.jsonl` hash and row count may be verified by Main, but its examples are not opened, sampled, used for validation, or used for checkpoint selection by the training process. After the recipe, adapter and scorer are frozen, a separate evaluation reads the test split exactly once and reports untuned base and reloaded-adapter accuracy, log loss, Brier score, and expected calibration error. Any test failure or parameter selection after test access requires a fresh test set.

## Ownership, admission and persistence

Main's `TrainingSupervisor` remains the sole owner of job admission and process lifecycle. It accepts this method only with a reviewed prepared snapshot, an explicit data-rights receipt, a known license record for the local MLX text base, and a valid memory estimate. It records that model license with the adapter, but does not infer new rights beyond the existing model-library record. It copies immutable prepared splits and provenance into the job directory before starting the existing attempt-scoped offline worker. The worker validates split hashes, prompt revision, target membership, distinct candidate token IDs, numeric settings and all sequence lengths before applying an update. It never reads the protected examples. Invalid input fails before the first optimizer update. Pause/stop take effect at an optimizer-step boundary and save the ordinary adapter checkpoint; stale worker attempts remain ignored.

On successful completion Main saves the adapter with the existing adapter hash record plus the decision objective version, prompt revision, objective settings, source/split hashes, rights declaration, label provenance, and test-split hash. No source file is overwritten or deleted. The adapter remains a local optional load setting and can be fused/exported through existing user actions.

After the run, `orvlet_decision_eval_row1431.py` is a separate offline command. It requires an explicit `--frozen` confirmation, verifies the prepared-manifest/test/adapter hashes, writes a mode-0600 one-shot consumption receipt under the adapter directory before opening test rows, then loads the base and on-disk adapter in separate model instances and scores the same test examples once. A repeated attempt refuses; a failed attempt records that the holdout was consumed and requires a fresh test set. The result includes no source prompts or labels.

## Acceptance

1. CPU tests establish exact prompt parsing, candidate order/token eligibility, objective values, proper-scoring arithmetic, invalid/non-finite refusal, provenance tamper detection, split leakage refusal, and proof that training never opens the protected test records.
2. Main/renderer tests require a reviewed prepared three-way dataset and explicit provenance confirmation, preserve source/split hashes, and reject stale/tampered artifacts before process launch.
3. A local MLX run on an already-present base produces nonzero LoRA updates, pauses/resumes through the existing owner, saves a checksum-bound adapter, reloads it with identical candidate logits, and scores through the existing System One engine path.
4. One prospectively protected test evaluation compares the frozen base and frozen reloaded adapter and reports sample counts plus accuracy, log loss, Brier score and ECE. The result qualifies only this dataset/task/prompt/model receipt; it does not establish general reasoning, Jev parity, or calibrated correctness on other distributions.
5. Typecheck, lint, architecture checks, focused source tests, real local model run, package/UI acceptance, and deployment/release remain separate gates. No model download or hosted Actions run is part of acceptance.

## Implementation addendum (2026-10-18, wave 4)

State owners stay as above: `TrainingSupervisor` (Main) owns admission and the job record; the
attempt-scoped worker `orvlet_train.py` owns training; `orvlet_decision_eval_row1431.py` owns the
one-shot protected-test evaluation. No new owner or endpoint is added.

- Public schema (`packages/shared/src/train-and-export/`): `method: "decision"` joins
  `sft|dpo|grpo` in `trainingHyperparametersSchema`, with `decisionBrierCoefficient` (finite,
  0–2, default 0.5). The decision loop trains LoRA with Adam and no sequence packing or gradient
  checkpointing (`orvlet_decision.train_decision`); any other combination is refused by the
  schema (`methodModeRefusal` plus decision-specific refinements) and re-refused by the worker's
  `validate_selection`, so no setting is silently ignored.
- `startTraining` gains `decisionProvenance` (`decisionTrainingV153Row1431.ts`):
  `rightsBasis: "owned"|"licensed"` (`licensed` requires `spdxLicense`), non-empty
  `labelSource`/`labelOwner`/`labelMethod`, and the literals `rightsConfirmed: true` and
  `noJevOutputs: true`. The schema requires it exactly when `method` is `decision`, together
  with a `preparedDatasetId` and no `datasetPath`; other methods must not carry it.
- Supervisor admission for `decision`: the prepared snapshot must be `completions` format (all
  three splits, as every prepared snapshot carries), and the base model must carry a known
  license record (`OrvletEngineModel.license`, outside the `unknown` category); otherwise admission refuses before any
  job or process exists. The supervisor binds `{objective, promptRevision, brierCoefficient,
  baseModelLicense, preparedManifestSHA256, protectedTestSHA256, provenance}` onto the job
  (`decisionTraining`) at admission; `writeAdapterRecord` copies it verbatim into the adapter
  record's `decision` field on completion. `readPreparedOrLegacyTrainingInput` additionally
  returns the two prepared hashes so the supervisor never re-reads the snapshot.
- Worker: `orvlet_train.py` dispatches `decision` to `orvlet_decision.prepare_dataset` (train and
  valid only; the copied `test.jsonl` is never opened by training) and `train_decision`.
  Checkpoints are adapter-only: exact optimizer/RNG state is disabled for this loop
  (`ExactState(enabled=False)`), so pause/stop save the ordinary adapter checkpoint at an
  optimizer-step boundary and resume restarts the optimizer from that checkpoint (the job's
  existing `optimizerRestart` resume mode), never claiming exact continuation.
- Disabled by default: nothing routes through a decision adapter automatically. It is scored
  only when the user explicitly loads it with its matching base through the existing engine
  load contract, or runs the one-shot evaluation command. Training changes no routing setting.
