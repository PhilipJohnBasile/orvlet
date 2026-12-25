# Reachable adapter type, full fine-tuning and optimizer (row 1555)

Status: implemented end to end for local fine-tuning (Train tab, strict request, Main admission,
the real worker, adapter library). Acceptance receipt:
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1555/`. External-route training
backends do not exist in Orvlet today (`TrainingSupervisor` runs one local `mlx-lm` worker); this
row admits modes for that local route only and adds no external route.

## Behavior

- The public `hyperparameters` of `startTraining` and `estimate` carry two more strict fields:
  `fineTuneType` (`lora` | `dora` | `full`) and `optimizer` (`adam` | `adamw` | `sgd` | `adafactor`
  | `muon`). They were already the names the worker read (`hp.get("fineTuneType", "lora")`,
  `hp.get("optimizer", "adam")`), but the strict schema could not carry them, so every job trained
  LoRA with Adam. A missing value in a saved job, preset or adapter record means `lora` and `adam`,
  which is what that job trained; legacy data is neither rewritten nor reset.
- **LoRA** wraps the attention and MLP linear layers of the last `numLayers` blocks in low-rank
  adapters. **DoRA** does the same with a learned magnitude vector per output row (`m`). **Full
  fine-tuning** unfreezes the weights of those blocks (projections and layer norms) and saves them as
  `adapters.safetensors`; embeddings, the output head and earlier blocks stay frozen. The optimizer
  is the named `mlx.optimizers` class with its library defaults (no per-optimizer settings are
  exposed; a learning-rate schedule is not part of this row).
- **Admission** (`admitTrainingMode`, pure, shared by Main and the UI):
  - GRPO trains LoRA only. Its frozen reference policy is computed by switching the adapter off,
    which DoRA's magnitude vector prevents and full fine-tuning does not have. SFT and DPO train all
    three types (DPO scores its reference before any layer is trainable).
  - Sequence packing trains LoRA or DoRA only, for every method (the worker refuses packing with full
    fine-tuning for SFT, DPO and GRPO alike).
  - Full fine-tuning needs unquantized weights: `mlx-lm` cannot train quantized tensors. A model
    whose `config.json` names a `quantization` is refused with its bit width.
  - DoRA needs dense layers: `mlx-lm` raises for mixture-of-experts switch layers. A config naming
    experts (`num_experts`, `num_local_experts`, `n_routed_experts`, `moe_num_experts`, or a `moe`
    model type) is refused.
  - If `config.json` cannot be read, only LoRA is admitted, because nothing else can be verified.
  - The strict request schema refuses the model-free combinations (GRPO with DoRA or full, packing
    with full) as field errors. `startTraining` re-admits against the exact model on every start,
    and `resume` re-admits the saved settings against the model as it is now, so a replaced or
    re-quantized model is a refusal (`This job's saved settings are no longer valid for ...`), not a
    worker crash. A refused request creates no job and writes no files.
  - The worker repeats the check on the real loaded layers before any optimizer update
    (`orvlet_training_modes.configure_trainable`), because a config can disagree with the weights:
    quantized layers for `full`, switch layers for `dora`, an unknown type or optimizer, and the
    method rules above. Its error text reaches the job unchanged.
- **Reached parameters are counted, not echoed.** After configuring the model the worker emits a
  validated `mode` event: adapter type, optimizer, trainable and total parameter counts, trainable
  tensors and bytes, adapter and magnitude layers, trained layers, whether the base is quantized,
  and whether float32 master weights are used. The job keeps it (`trainingMode`) and Train → Jobs
  shows it ("DoRA · AdamW · 0.7M of 135M parameters trainable (0.5%) · 56 adapter layers").
- **Float16 full fine-tuning** trains float32 copies of the trained blocks' weights and saves them
  back as float16. Measured on a real float16 model (receipt `nan-experiment`): Adam, AdamW and
  Adafactor give NaN from the second step, because a float16 second moment underflows and `eps`
  (1e-8) rounds to zero in float16. bfloat16 and float32 models are trained in their own dtype
  (a bfloat16 run trains, with updates below the format's resolution lost). The dtype comes from the
  safetensors headers, not `torch_dtype`, which conversions leave at the source model's value (the
  receipt's float16 model says `bfloat16`). Resume loads the checkpoint inside the same configuration
  step, so the masters are re-established after the weights load.
- **Resume**: exact optimizer-state resume remains row 1556. A resumed job reloads the saved
  trainable tensors (adapter tensors or full block weights) and restarts the optimizer, as before.
  The worker first reads the checkpoint's tensor names and refuses one whose type (LoRA: `lora_a`/
  `lora_b`; DoRA: also a magnitude `m`; full: neither) differs from the job's `fineTuneType`, before
  the model is frozen or changed, because `load_weights(strict=False)` would otherwise drop
  magnitude vectors or ignore the adapter silently. A checkpoint with no tensors is refused for every
  type ("holds no tensors"). A full fine-tune checkpoint must also name exactly this model's trainable
  tensors with the same shapes (`check_full_resume_keys`): an unrelated-tensor file, a file from a
  different model or layer count, or a partial file is refused, because `load_weights(strict=False)`
  would load nothing and train silently from the base weights. Main resumes with the job's own saved
  type and checkpoint, so the checks defend hand-edited job files and corrupted checkpoints.
- **Layer count**: `numLayers` is `-1` (all blocks) or at least 1. The worker refuses 0 and values
  below -1 for every type, before the model is loaded (`layers[-0:]` is the whole list and would
  train every block of a full fine-tune); the public schema already forbids 0.
- **Using the result**: a LoRA or DoRA adapter loads in the Orvlet Engine exactly as before. A full
  fine-tune is not an adapter: the engine refuses it, so the adapter row disables "Try in engine" and
  "Save as preset" for it, and the way to use it is Fuse (the worker's fuse writes a complete model;
  verified in the receipt) or Export GGUF, both unchanged.
- **Memory estimate** (`estimateTrainingMemory`) follows the mode:
  - trainable parameters: LoRA `rank x (in + out)` per projection; DoRA adds one magnitude per
    output row; full counts the projection weights and layer norms (an upper bound for grouped-query
    models). The New fine-tune card shows the count with the mode and optimizer.
  - optimizer state: tensors the size of the parameters: Adam and AdamW 2, Muon 1, SGD 1 (mlx keeps a
    momentum-shaped buffer even at momentum 0), Adafactor about 0 (factored). LoRA and DoRA add 4-byte
    weights and gradients; full adds gradients and state in the weights' dtype, doubled for the
    update step, which builds the new weights and state before the old are released, with four-byte
    masters for float16.
  - DoRA keeps about 10 bytes per base weight element per adapted layer for the norm of the adapted
    weight (one layer's worth with gradient checkpointing).
  - activations: 48 bytes per hidden unit plus 16 per MLP intermediate unit per trained layer per
    token (the earlier 34 per hidden unit read 0.5 to 0.7 of the measured peak on four real models),
    1.5 times that for float16 full fine-tuning, plus the logits as before.
  The estimate is an upper-bound style figure with the same caveats as before (examples shorter than
  the maximum use less); the job still shows the measured peak. The receipt compares it with
  measured peaks for every type/optimizer pair on one real model and with LoRA peaks on three more.

## Ownership

`packages/shared/src/train-and-export/hyperparameters.ts` owns the schema, labels, admission and
estimate. `trainingSupervisor.ts` owns admission at `estimate`, `startTraining` and `resume`, and the
job file the runner writes. `native/train-worker/orvlet_training_modes.py` owns what a selection does
to the model; `orvlet_train.py` validates before loading and reports the mode. The Train card only
renders the selection and the admission result and sends the request through `call`.

## Acceptance

`tests/train-training-modes-row1555.test.ts` (schema defaults and refusals, admission matrix,
safetensors dtype, estimator ordering and exact parameter counts, event and reducer, supervisor
start/refusal/stale resume with a fake trainer), `packages/ui/test/trainTrainingModesRow1555.test.tsx`
(the card), `tests/orvlet-training-modes-row1555.test.py` (real MLX modules: counts, key sets,
quantized and expert refusals, optimizer classes and state sizes, float16 masters), and the receipt:
the real worker with real models for SFT, DPO and GRPO, a real-app run from the Train tab, and the
estimate against measured peaks. Source tests do not establish quality: no claim is made that DoRA or
full fine-tuning beats LoRA, or that any optimizer converges better, on any task.
