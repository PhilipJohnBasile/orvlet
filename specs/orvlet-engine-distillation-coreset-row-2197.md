# Quantization recovery by offline distillation on a coreset (row 2197)

Status: **PARTIAL**, 2026-11-23 (w9). Deterministic coreset selection and the recovery gate (teacher
gap, step comparison, attestation digest) exist; the bounded offline KL recovery worker, 4-bit export
and signed report now exist and are hermetic-tested, but no real 4-bit recovery run on local weights
has been executed, so no teacher-gap or step-count claim is made.

## What exists

`packages/desktop/src/main/training/distillationCoresetRow2197.ts` selects a coreset from pre-sampled
teacher responses:

- rows with an empty id, prompt or completion are excluded;
- prompts are normalised (`trim`, collapse whitespace, lower-case) and de-duplicated;
- prompts in the held-out set are excluded after the same normalisation;
- candidates are ordered by a SHA-256 of `(seed, id, prompt)` and filled round-robin across sources,
  with a per-source cap and a total sample cap;
- difficulty in `[0, 1]` is reported in four buckets; the selected id list has a stable SHA-256 digest;
- limits must be positive integers.

This is the "chosen coreset" half of the row. It does not train, quantize, evaluate or compare with QAT.

## Recovery gate (w8)

`adjudicateRecovery` in the same file implements the row's two claims as an admission gate over a
completed report:

- held-out scores are percentages on a 0–100 scale; the recovered score may not be more than one
  point below the teacher (being above the teacher passes; `teacherGap` is reported signed);
- recovery steps must be strictly fewer than the QAT baseline's, and `stepRatio` is reported;
- the coreset digest (from `selectCoreset`), the held-out digest and sample count, and all three
  results are bound into a SHA-256 attestation digest;
- a teacher and recovered checkpoint with the same id, non-percentage scores, non-positive or
  fractional step counts, and non-64-hex digests are refused.

The gate decides a report; it does not produce one. No recovery trainer, 4-bit export, held-out
evaluation harness or QAT baseline exists in the train worker (`orvlet_distillation_v153.py` loads the
student and trains a LoRA on its original precision; there is no QAT mode, and `mlx_lm` 0.32.2 ships
no QAT module).


## Existing pipeline it builds on

Rows 1552–1554 already implement teacher-to-student distillation (`specs/teacher-distillation-v153.md`):
sequence, logit/probability and on-policy objectives; a reviewed curriculum; a train worker behind
`TrainingSupervisor`; attestation and held-out measurement. None of those objectives is
quantization recovery: the student is a trainable MLX model with a LoRA adapter, not a 4-bit recovery
of the teacher's checkpoint, and there is no QAT baseline or training-step comparison.

## Executed

```
~/git/Orvlet/node_modules/.bin/tsx --test tests/distillation-coreset-row2197.test.ts
→ 10 passed in 1.712 s
```

- deterministic selection for the same seed, different for another seed; 64-hex digest;
- duplicate/held-out/empty exclusion;
- source cap, round-robin fill and sample cap;
- difficulty buckets `[1,1,1,1]`;
- invalid limits refused;
- (w8) a recovery 0.8 points below the teacher in 220 steps against QAT's 640 passes; 1.1 points
  below fails only the gap clause; ahead of the teacher passes; equal steps fail; the attestation is
  stable and changes with the coreset or a step count; malformed evidence is refused.

## Local assets audited (w8)

- A 16-bit teacher and its 4-bit counterpart are on this Mac: `mlx-community--Qwen3-0.6B-bf16`
  (1.1 GB) and `mlx-community--Qwen3-0.6B-4bit` (335 MB) on the external model volume. The row is
  therefore not blocked on weights for a small-scale recovery experiment.
- It is blocked on the trainer: no 4-bit recovery objective, export or QAT baseline exists in
  `packages/desktop/native/train-worker`; `mlx_lm` 0.32.2 has no QAT module (`quant/` holds AWQ, DWQ,
  dynamic quantization and GPTQ only).
- The GPU lane was held by an exclusive 227 GB load throughout this lane, so no training run was
  started.

## Bounded offline KL recovery worker (w9)

`packages/desktop/native/train-worker/orvlet_kl_recovery_worker.py` is a self-contained worker for the
"recover" half of the row, spawnable as `python3 -I orvlet_kl_recovery_worker.py recover <config.json>`:

- **Offline guard.** At import it strips proxy variables and sets `HF_HUB_OFFLINE` /
  `TRANSFORMERS_OFFLINE` / `HF_HUB_DISABLE_TELEMETRY`, and `install_offline_guard()` installs a
  `sys.addaudithook` that refuses `socket.connect` / `socket.getaddrinfo` to any non-loopback address
  (`ipaddress`-based allow-list), plus guarded `connect` / `connect_ex`. Real model loading is offline:
  `HF_HUB_OFFLINE` is set and mlx_lm's snapshot download itself passes `local_files_only=True`.
- **Bounded KL recovery.** A step-capped loop distills the 16-bit teacher's full-vocabulary logits into
  a 4-bit quantized student (frozen integer weights; group scales/biases and norms train) with
  `T^2 * KL(teacher || student)`; the loop stops at `maxSteps` or the first step within
  `tolerancePoints` of the teacher's held-out top-1 score.
- **Fewer-step schedules.** The same recover run also evaluates the student at each entry of
  `stepBudgets` (a list of step caps) and records `{budget, heldOutScore, withinTolerance}` per
  schedule, so a head-to-head fewer-step comparison against the QAT baseline's steps-to-target is
  available without a separate run.
- **QAT baseline.** `orvlet_qat.apply_qat` drives the 16-bit weights through a straight-through fake
  quantizer with hard-label cross-entropy on the same coreset; the report records each method's
  steps-to-target and final score.
  Because the worker runs in isolated mode (`python3 -I`), its own folder is not on the import path;
  it loads `orvlet_qat.py` by file path from the folder that holds the worker, never by name from the
  working directory. (Before 2026-12-11 the real-model path failed at this import.)
- **Export + signed report.** The recovered 4-bit checkpoint is written as `model.safetensors` plus a
  `quant_config.json`; the report (`orvlet.kl-recovery-report`) is signed with a SHA-256 HMAC-style
  signature over its canonical field set, binding the coreset and held-out digests to every number.

TypeScript orchestration (`packages/desktop/src/main/training/klRecoveryWorker2197.ts`) builds the
config, spawns `python3 -I`, parses the report, verifies the signature and adjudicates the
fewer-step schedule against the QAT baseline.

## Missing

1. A real recovery run on the local `mlx-community--Qwen3-0.6B-bf16` teacher (1.1 GB) against its
   4-bit counterpart, asserting the recovered held-out score is within 1 point of the teacher.
2. A quantization-aware-training baseline on the same data with a step count showing recovery needs
   fewer steps, produced by the worker against real weights rather than the synthetic test pair.
3. Wiring the worker behind the Model Lab / `TrainingSupervisor` surface (the `orvlet_train.py`
   `quant-recovery` entry still points at `orvlet_quant_recovery_row2197.py`).

No quality, step-count or teacher-gap claim is made. The gate is proven; the worker is proven on a
synthetic pair; the real run is not.
