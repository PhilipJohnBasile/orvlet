# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""The local training loop that reports the gradients applied by its optimizer."""

import math
import time
from functools import partial


def gradient_l2_norm(gradients, *, mx_module=None, flatten=None):
    """Return the global L2 norm as an MLX scalar without transferring gradient tensors to CPU."""
    if mx_module is None:
        import mlx.core as mx_module
    if flatten is None:
        from mlx.utils import tree_flatten as flatten

    values = [value for _, value in flatten(gradients)]
    if not values:
        raise ValueError("Training produced no trainable gradients.")
    squared_norm = mx_module.array(0.0, dtype=mx_module.float32)
    for value in values:
        gradient = value.astype(mx_module.float32)
        squared_norm = squared_norm + mx_module.sum(gradient * gradient)
    return mx_module.sqrt(squared_norm)


def train_with_gradient_norm(
    model,
    optimizer,
    train_dataset,
    val_dataset=None,
    args=None,
    loss=None,
    iterate_batches=None,
    training_callback=None,
    exact_state=None,
):
    """Run the pinned mlx-lm trainer loop and report the pre-update gradient norm per update.

    With ``exact_state`` (``orvlet_training_state.ExactState``) the loop is fully resumable: the batch
    order is a pure function of the data seed, each step is seeded from the global iteration, and the
    optimizer is attached to the state so checkpoints can save and restore it. ``args.iters`` is then
    the number of iterations still to run after ``exact_state.start_iteration``.
    """
    import mlx.core as mx
    import mlx.nn as nn
    from mlx.nn.utils import average_gradients
    from mlx.utils import tree_flatten, tree_map
    from mlx_lm.tuner.trainer import default_loss, evaluate, grad_checkpoint, iterate_batches as mlx_iterate_batches

    if loss is None:
        loss = default_loss
    if iterate_batches is None:
        iterate_batches = mlx_iterate_batches
    if args is None:
        raise ValueError("Training arguments are required.")

    if mx.metal.is_available():
        mx.set_wired_limit(mx.device_info()["max_recommended_working_set_size"])
    world = mx.distributed.init()
    world_size = world.size()
    if args.grad_checkpoint:
        grad_checkpoint(model.layers[0])

    loss_value_and_grad = nn.value_and_grad(model, loss)
    grad_accum_steps = args.grad_accumulation_steps
    if grad_accum_steps < 1:
        raise ValueError("grad_accumulation_steps must be at least 1")

    import orvlet_dt_lora

    dt_plan = orvlet_dt_lora.plan_from_args(args)
    state = [model.state, optimizer.state, mx.random.state]

    # mx.compile traces a fixed input/output structure. The previous single compiled step switched
    # between None and a gradient tree (and flipped a Python bool), which crashes MLX with
    # "unordered_map::at: key not found" as soon as grad_accumulation_steps > 1. Compile two
    # fixed-structure pieces instead and keep the accumulation bookkeeping outside the trace.
    @partial(mx.compile, inputs=state, outputs=state)
    def compute_gradients(batch, branch_mask):
        (loss_value, tokens), gradients = loss_value_and_grad(model, *batch)
        # Row 2003: zero the frozen rank rows before any accumulation, so a step that straddles the
        # phase boundary cannot mix an active and a frozen branch into one update.
        gradients = orvlet_dt_lora.mask_gradients(gradients, branch_mask)
        return loss_value, tokens, gradients

    @partial(mx.compile, inputs=state, outputs=state)
    def apply_update(gradients):
        gradients = average_gradients(gradients)
        if grad_accum_steps > 1:
            gradients = tree_map(lambda value: value / grad_accum_steps, gradients)
        gradient_norm = gradient_l2_norm(gradients, mx_module=mx, flatten=tree_flatten)
        optimizer.update(model, gradients)
        return gradient_norm

    def step(batch, previous_gradient, do_update, branch_mask):
        loss_value, tokens, gradients = compute_gradients(batch, branch_mask)
        if previous_gradient is not None:
            gradients = tree_map(lambda current, previous: current + previous, gradients, previous_gradient)
        if not do_update:
            return loss_value, tokens, gradients, mx.array(0.0, dtype=mx.float32)
        return loss_value, tokens, None, apply_update(gradients)

    offset = 0
    seed_each_step = None
    if exact_state is not None and exact_state.enabled:
        offset = int(exact_state.start_iteration)
        exact_state.optimizer = optimizer
        exact_state.model = model
        order = exact_state.make_order(train_dataset, args.batch_size, args.max_seq_length)
        iterate_source = order.iterate(start_batch=exact_state.cursor_base)
        seed_each_step = lambda global_iteration: mx.random.seed(exact_state.seed_for(global_iteration))
    else:
        iterate_source = iterate_batches(
            dataset=train_dataset,
            batch_size=args.batch_size,
            max_seq_length=args.max_seq_length,
            loop=True,
            comm_group=world,
        )

    model.train()
    losses = 0
    token_count = 0
    steps = 0
    trained_tokens = int(exact_state.trained_tokens) if exact_state is not None and exact_state.restored else 0
    train_time = 0.0
    accumulated_gradient = None
    last_update_gradient_norm = None
    last_update_iteration = None
    last_reported_update_iteration = 0

    for iteration, batch in zip(range(1, args.iters + 1), iterate_source):
        global_iteration = offset + iteration
        if seed_each_step is not None:
            seed_each_step(global_iteration)
        if val_dataset and (global_iteration == 1 or global_iteration % args.steps_per_eval == 0 or iteration == args.iters):
            validation_started = time.perf_counter()
            validation_loss = evaluate(
                model=model,
                dataset=val_dataset,
                loss=loss,
                batch_size=args.batch_size,
                num_batches=args.val_batches,
                max_seq_length=args.max_seq_length,
                iterate_batches=iterate_batches,
            )
            model.train()
            if training_callback is not None:
                training_callback.on_val_loss_report(
                    {
                        "iteration": iteration - 1,
                        "val_loss": validation_loss,
                        "val_time": time.perf_counter() - validation_started,
                    }
                )

        step_started = time.perf_counter()
        applies_update = global_iteration % grad_accum_steps == 0
        branch_mask = orvlet_dt_lora.mask_tensor(dt_plan, global_iteration, mx)
        loss_value, tokens, accumulated_gradient, gradient_norm = step(batch, accumulated_gradient, applies_update, branch_mask)
        losses += loss_value
        token_count += tokens
        steps += 1
        mx.eval(state, losses, token_count, accumulated_gradient, gradient_norm)
        if applies_update:
            norm_value = float(gradient_norm.item())
            last_update_gradient_norm = norm_value if math.isfinite(norm_value) and norm_value >= 0 else None
            last_update_iteration = iteration
        if mx.get_cache_memory() > args.clear_cache_threshold:
            mx.clear_cache()
        train_time += time.perf_counter() - step_started

        if iteration % args.steps_per_report == 0 or iteration == args.iters:
            train_loss = mx.distributed.all_sum(losses, stream=mx.cpu).item() / (steps * world_size)
            reported_tokens = mx.distributed.all_sum(token_count, stream=mx.cpu).item()
            learning_rate = optimizer.learning_rate.item()
            iterations_per_second = args.steps_per_report / train_time
            tokens_per_second = float(reported_tokens) / train_time
            trained_tokens += reported_tokens
            peak_memory = mx.get_peak_memory() / 1e9

            if training_callback is not None:
                report = {
                    "iteration": iteration,
                    "train_loss": train_loss,
                    "learning_rate": learning_rate,
                    "iterations_per_second": iterations_per_second,
                    "tokens_per_second": tokens_per_second,
                    "trained_tokens": trained_tokens,
                    "peak_memory": peak_memory,
                }
                if last_update_iteration is not None and last_update_iteration > last_reported_update_iteration:
                    if last_update_gradient_norm is not None:
                        report["gradient_norm"] = last_update_gradient_norm
                        report["gradient_norm_iteration"] = last_update_iteration
                    last_reported_update_iteration = last_update_iteration
                if exact_state is not None:
                    exact_state.trained_tokens = trained_tokens
                training_callback.on_train_loss_report(report)

            losses = 0
            token_count = 0
            steps = 0
            train_time = 0.0


def train_sft_with_gradient_norm(args, model, train_set, valid_set, training_callback, exact_state=None):
    """Prepare the same LoRA SFT job as mlx-lm's `train_model`, using the observed-gradient loop."""
    from pathlib import Path

    import mlx.core as mx
    import mlx.optimizers as optim
    from mlx_lm.tuner.datasets import CacheDataset
    from mlx_lm.tuner.trainer import TrainingArgs, default_loss, iterate_batches
    from mlx_lm.utils import save_config
    from orvlet_training_modes import configure_trainable

    mx.random.seed(args.seed)
    configure_trainable(args, model, "sft")


    adapter_directory = Path(args.adapter_path)
    adapter_directory.mkdir(parents=True, exist_ok=True)
    save_config(vars(args), adapter_directory / "adapter_config.json")
    training_args = TrainingArgs(
        batch_size=args.batch_size,
        iters=args.iters,
        val_batches=args.val_batches,
        steps_per_report=args.steps_per_report,
        steps_per_eval=args.steps_per_eval,
        steps_per_save=args.save_every,
        adapter_file=adapter_directory / "adapters.safetensors",
        max_seq_length=args.max_seq_length,
        grad_checkpoint=args.grad_checkpoint,
        grad_accumulation_steps=args.grad_accumulation_steps,
        clear_cache_threshold=args.clear_cache_threshold,
    )
    # Row 2003: TrainingArgs is mlx-lm's dataclass; carry the plan inputs the shared loop reads.
    training_args.dt_lora = getattr(args, "dt_lora", None)
    training_args.total_iterations = getattr(args, "total_iterations", args.iters)
    training_args.method = getattr(args, "method", "sft")
    training_args.fine_tune_type = getattr(args, "fine_tune_type", "lora")
    training_args.sequence_packing = False
    training_args.lora_parameters = args.lora_parameters

    optimizer = build_optimizer(args)
    if exact_state is not None and exact_state.resume_request is not None:
        exact_state.apply_resume_request(optimizer, model)
    train_with_gradient_norm(
        model=model,
        optimizer=optimizer,
        exact_state=exact_state,
        train_dataset=CacheDataset(train_set),
        val_dataset=CacheDataset(valid_set),
        args=training_args,
        loss=default_loss,
        iterate_batches=iterate_batches,
        training_callback=training_callback,
    )


def build_optimizer(args):
    """The optimizer and learning-rate schedule a job selected, shared by stock and packed SFT."""
    import mlx.optimizers as optim
    from mlx_lm.tuner.utils import build_schedule

    optimizer_name = str(getattr(args, "optimizer", "adam")).lower()
    optimizer_config = dict((getattr(args, "optimizer_config", None) or {}).get(optimizer_name, {}))
    # FM #90: MLX Adam/AdamW default bias_correction=False, causing 3x-6.5x LR overshoot on short runs.
    if optimizer_name in ("adam", "adamw") and "bias_correction" not in optimizer_config:
        optimizer_config["bias_correction"] = True
    optimizer_classes = {
        "adam": optim.Adam,
        "adamw": optim.AdamW,
        "muon": optim.Muon,
        "sgd": optim.SGD,
        "adafactor": optim.Adafactor,
    }
    optimizer_class = optimizer_classes.get(optimizer_name)
    if optimizer_class is None:
        raise ValueError(f"Unsupported optimizer: {optimizer_name}")
    schedule = getattr(args, "lr_schedule", None)
    learning_rate = build_schedule(schedule) if schedule else args.learning_rate
    return optimizer_class(learning_rate=learning_rate, **optimizer_config)
