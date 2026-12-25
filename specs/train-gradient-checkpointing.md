# Training gradient checkpointing

## Current behavior

The Train form stores `gradientCheckpointing` in the validated training hyperparameters. Main writes
those hyperparameters unchanged into the supervised worker's local `job.json`. The MLX worker maps
the boolean to `args.grad_checkpoint` and passes that namespace to `mlx_lm.lora.train_model`.

This is the `mlx-lm` training option that trades additional computation for lower activation memory
by recomputing intermediate values during the backward pass. It is not activation quantization and
does not implement Unsloth's separate custom offloaded gradient-checkpointing path. The feature name
and memory estimate must not be used as evidence that either mechanism is present.

The worker reports the trainer's per-step `peak_memory` in progress events and MLX's
`get_peak_memory()` in the completion event. The UI estimate is a model-based estimate, not an
observation of allocated memory. A lower estimate with the toggle enabled does not prove a real
memory reduction.

## Ownership and failure behavior

- The UI owns only the draft form value; the shared hyperparameter schema owns its validation.
- Main owns the job and the worker process. The worker owns no durable job state beyond its existing
  adapter checkpoints and event stream.
- The selected `mlx-lm` runtime owns checkpoint execution. Orvlet does not silently substitute a
  different implementation if the runtime rejects the option; that training job follows the usual
  worker error path.
- This behavior does not change pause, stop, resume, checkpoint naming, tool approvals, or network
  access. The worker continues to force Hugging Face offline mode.

## Verification boundary

`packages/desktop/native/train-worker/test_gradient_checkpointing_v153_row1227.py` exercises both
values through `train()` and checks that progress and completion expose the trainer's peak-memory
fields. Its trainer stub verifies forwarding only; it does not prove a memory reduction.

A memory claim requires a real run through Main and the selected Python add-on with the same local
model, dataset, batch size, maximum sequence length, trained layers, and runtime version, changing
only the checkpointing setting. Record the exact runtime, model and dataset identities, settings,
and reported peak for both runs. Do not infer support for 14B models on 16 GB from estimates or from a
different model's run.
