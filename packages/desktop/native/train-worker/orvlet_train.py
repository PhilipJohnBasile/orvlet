# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Orvlet's Train and export worker (specs/train-and-export.md).

Runs in the Python add-on the user chose or created, never in Orvlet itself. It uses mlx-lm's public
training functions (``mlx_lm.lora.train_model``, ``mlx_lm.tuner``) and adds only what Orvlet needs:

- one JSON object per line on stdout (``{"event": ...}``); everything else goes to stderr;
- ``pause`` and ``stop`` lines on stdin, honored after the current step with a checkpoint;
- checkpoints named by the global iteration, so a paused or interrupted job resumes where it was.

Subcommands: ``probe`` (versions and loadable architectures, no model access), ``train <job.json>``,
``fuse <job.json>``, ``evaluate <evaluation.json>``, ``palettize-coreml <job.json>`` (Core ML weight palettization of a
sentence encoder, ``orvlet_coreml_palettize.py``), ``vlm-train <job.json>``, ``vlm-evaluate <evaluation.json>``, ``vlm-grpo-train <job.json>``, ``vlm-grpo-evaluate <evaluation.json>``,
``prune <job.json>``, ``mtp-train <job.json>`` (MTP-head adapter, ``orvlet_mtp_adapter.py``), ``drafter-train <job.json>`` (shortlist drafter, ``orvlet_shortlist_drafter.py``), ``pretrain <config.json>``, ``verify-pretrain <config.json>``, ``distill <config.json>``,
``distill-generate <config.json>``.
Nothing here reaches the network: models and data are local paths, and Hugging Face offline mode is
forced before mlx-lm is imported.
"""

import json
import math
import os
import sys
import threading
import time

PROTOCOL = 1
# Row 2735: a training set under this many examples is "small data" and checkpoints at least every 25 iterations.
SMALL_DATA_EXAMPLES = 1000
MAX_SMALL_DATA_SAVE_EVERY = 25
_stdout = sys.stdout


def emit(event, **fields):
    fields["event"] = event
    _stdout.write(json.dumps(fields, separators=(",", ":")) + "\n")
    _stdout.flush()


def emit_raw(event):
    """Forwards an already-built event dict (used by the row 1564 pretraining module)."""
    fields = dict(event)
    emit(fields.pop("event"), **fields)


def offline_environment():
    for key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE"):
        os.environ[key] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")


def version_of(name):
    try:
        from importlib.metadata import version

        return version(name)
    except Exception:
        return None


def mlx_lm_architectures():
    """Model types this interpreter's mlx-lm can load, read from its files without importing MLX.

    mlx-lm resolves ``config.json``'s ``model_type`` through ``MODEL_REMAPPING`` and then imports
    ``mlx_lm.models.<type>``; the list is those module names plus the remapped keys. ``None`` when
    mlx-lm is absent or its layout is not recognized.
    """
    import ast
    import importlib.util

    try:
        spec = importlib.util.find_spec("mlx_lm")
    except (ImportError, ValueError):
        return None
    locations = list(getattr(spec, "submodule_search_locations", None) or []) if spec else []
    if not locations:
        return None
    root = locations[0]
    models = os.path.join(root, "models")
    if not os.path.isdir(models):
        return None
    names = set()
    for entry in os.listdir(models):
        if entry.endswith(".py") and not entry.startswith("_"):
            names.add(entry[:-3])
    try:
        with open(os.path.join(root, "utils.py"), encoding="utf-8") as handle:
            tree = ast.parse(handle.read())
        for node in tree.body:
            if isinstance(node, ast.Assign) and any(
                isinstance(target, ast.Name) and target.id == "MODEL_REMAPPING" for target in node.targets
            ):
                remapping = ast.literal_eval(node.value)
                names.update(key for key, value in remapping.items() if value in names)
    except (OSError, SyntaxError, ValueError):
        pass
    return sorted(name for name in names if 0 < len(name) <= 64)[:1000] or None


def probe():
    """What this interpreter offers; importing nothing heavy."""
    info = {
        "protocol": PROTOCOL,
        "python": "%d.%d.%d" % sys.version_info[:3],
        "executable": sys.executable,
        "prefix": sys.prefix,
        "virtualEnvironment": sys.prefix != getattr(sys, "base_prefix", sys.prefix),
        "machine": os.uname().machine,
        "packages": {},
    }
    for name in ("mlx", "mlx-lm", "mlx-metal", "mlx-vlm", "mlx-audio", "miniaudio", "transformers", "numpy", "safetensors", "sentencepiece", "torch", "gguf", "coremltools", "tokenizers"):
        info["packages"][name] = version_of(name)
    architectures = mlx_lm_architectures() if info["packages"]["mlx-lm"] else None
    if architectures:
        info["mlxLmArchitectures"] = architectures
    emit("probe", **info)


class Control:
    """Reads ``pause`` / ``stop`` lines from stdin on a background thread."""

    def __init__(self):
        self.request = None
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in sys.stdin:
            word = line.strip().lower()
            if word in ("pause", "stop"):
                self.request = word
        # End of input: Orvlet is gone or wants the worker to stop; save and leave.
        if self.request is None:
            self.request = "stop"


class EarlyStopped(Exception):
    """Held-out loss stopped improving (row 2811); the last adapter is kept and the best iteration reported."""

    def __init__(self, iteration, best_iteration, best_loss):
        super().__init__("earlyStop")
        self.iteration = iteration
        self.best_iteration = best_iteration
        self.best_loss = best_loss


class Interrupted(Exception):
    def __init__(self, kind, iteration):
        super().__init__(kind)
        self.kind = kind
        self.iteration = iteration


def save_adapter(model, directory, iteration, keep_checkpoint=True):
    import mlx.core as mx
    from mlx.utils import tree_flatten

    from orvlet_training_modes import restore_saved_dtypes

    weights = restore_saved_dtypes(dict(tree_flatten(model.trainable_parameters())))
    names = ["adapters.safetensors"]
    if keep_checkpoint:
        names.append("%07d_adapters.safetensors" % iteration)
    for name in names:
        final = os.path.join(directory, name)
        temporary = os.path.join(directory, ".partial-" + name)
        mx.save_safetensors(temporary, weights)
        os.replace(temporary, final)
    return names[-1]


def training_backend(mx):
    """The device MLX trains on (memory profiler). Returns ``(backend, None)`` or ``(None, reason)``."""
    try:
        device = str(mx.default_device())
        metal = bool(mx.metal.is_available())
        backend = {"device": device[:200], "metal": metal}
        try:
            info = mx.device_info() if hasattr(mx, "device_info") else mx.metal.device_info()
        except Exception:
            info = {}
        for source, target in (("device_name", "deviceName"), ("architecture", "architecture")):
            if isinstance(info.get(source), str) and info[source]:
                backend[target] = info[source][:200]
        for source, target in (("memory_size", "memorySizeBytes"), ("max_recommended_working_set_size", "recommendedWorkingSetBytes")):
            value = info.get(source)
            if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                backend[target] = value
        for package, target in (("mlx", "mlx"), ("mlx-lm", "mlxLm")):
            value = version_of(package)
            if value:
                backend[target] = value[:64]
        return backend, None
    except Exception as error:
        return None, ("%s: %s" % (type(error).__name__, error))[:500]


def train(job_path):
    with open(job_path, "r", encoding="utf-8") as handle:
        job = json.load(handle)
    offline_environment()
    control = Control()
    started = time.monotonic()

    import types
    from pathlib import Path

    import mlx.core as mx
    import numpy as np

    # A single-process fine-tune never needs a distributed group, and a Python whose MLX finds an MPICH (not Open MPI)
    # aborts the whole worker inside mx.distributed.init() (seen with Anaconda). Distributed runs use their own rank script.
    class _SoloGroup:
        def rank(self):
            return 0

        def size(self):
            return 1

    mx.distributed.init = lambda *args, **kwargs: _SoloGroup()
    mx.distributed.all_sum = lambda value, *args, **kwargs: value
    from mlx_lm.lora import CONFIG_DEFAULTS
    from mlx_lm.tuner.callbacks import TrainingCallback
    from mlx_lm.tuner.datasets import CacheDataset, load_local_dataset
    from mlx_lm.utils import load
    from orvlet_gradient_training import train_sft_with_gradient_norm, train_with_gradient_norm

    phases = {"imports": round(time.monotonic() - started, 3)}
    output = job["adapterDirectory"]
    os.makedirs(output, exist_ok=True)
    total = int(job["iterations"])
    start_iteration = int(job.get("startIteration", 0))
    save_every = max(1, int(job.get("saveEvery", 100)))
    hp = job["hyperparameters"]
    from orvlet_training_modes import set_mode_reporter, validate_selection

    # The selected adapter type and optimizer are refused before the model is loaded (row 1555).
    validate_selection(
        hp.get("method", "sft"),
        hp.get("fineTuneType", "lora"),
        hp.get("optimizer", "adam"),
        bool(hp.get("sequencePacking", False)),
        int(hp["numLayers"]),
    )
    # Row 2003: the optional rank split is refused before any weights are read, too.
    from orvlet_dt_lora import plan_from_hp

    plan_from_hp(hp, total)
    if hp.get("pretrain"):
        from orvlet_pretrain_mix import validate_pretrain

        validate_pretrain(hp)  # row 2801: refused before any weights are read
    qat = None
    if hp.get("qat"):
        from orvlet_qat import validate_qat

        bits, group_size = validate_qat(hp)  # row 2802: refused before any weights are read
        qat = {"bits": bits, "groupSize": group_size}
    set_mode_reporter(lambda summary: emit("mode", **summary))

    args = dict(CONFIG_DEFAULTS)
    args.update(
        {
            "model": job["modelPath"],
            "train": True,
            "data": job["dataDirectory"],
            "method": hp.get("method", "sft"),
            "fine_tune_type": hp.get("fineTuneType", "lora"),
            "optimizer": hp.get("optimizer", "adam"),
            # Row 2003: the optional DT-LoRA split; absent means plain LoRA.
            "dt_lora": hp.get("dtLora"),
            "qat": qat,
            "total_iterations": total,
            "seed": int(hp.get("seed", 0)),
            "num_layers": int(hp["numLayers"]),
            "batch_size": int(hp["batchSize"]),
            "iters": total - start_iteration,
            "val_batches": int(hp.get("validationBatches", 25)),
            "learning_rate": float(hp["learningRate"]),
            "steps_per_report": 1,
            "steps_per_eval": max(1, int(hp.get("stepsPerEval", 200))),
            # Orvlet writes checkpoints itself, named by the global iteration.
            "save_every": 10**12,
            "adapter_path": output,
            "max_seq_length": int(hp["maxSequenceLength"]),
            # Row 2700: DPO/KTO/RLOO score a dense head tile by tile (GRPO does the same in its own
            # loop). Quantized or LoRA-wrapped heads keep the full-logits path; values are identical.
            "fused_head": True,
            # mlx-lm's standard mode recomputes intermediate values; it does not offload or quantize them.
            "grad_checkpoint": bool(hp.get("gradientCheckpointing", False)),
            "grad_accumulation_steps": int(hp.get("gradientAccumulationSteps", 1)),
            "lora_parameters": {
                "rank": int(hp["rank"]),
                "dropout": float(hp.get("dropout", 0.0)),
                "scale": float(hp["scale"]),
            },
            # Worker-level only (no UI): a cosine/linear schedule dict as mlx-lm's build_schedule reads it.
            "lr_schedule": hp.get("lrSchedule"),
            "mask_prompt": bool(hp.get("maskPrompt", False)),
            "sequence_packing": bool(hp.get("sequencePacking", False) and hp.get("method", "sft") == "sft"),
            "grpo_group_size": int(hp.get("grpoGroupSize", 4)),
            "grpo_temperature": float(hp.get("grpoTemperature", 0.7)),
            "grpo_clip_epsilon": float(hp.get("grpoClipEpsilon", 0.2)),
            "grpo_kl_coefficient": float(hp.get("grpoKlCoefficient", 0.04)),
            "grpo_epochs": int(hp.get("grpoEpochs", 2)),
            "grpo_uniform_batch_limit": int(hp.get("grpoUniformBatchLimit", 8)),
            # Row 2795: group-relative variants, DAPO's clip-higher bound and the local verifier script.
            "grpo_variant": str(hp.get("grpoVariant", "grpo")),
            "grpo_clip_epsilon_high": float(hp.get("grpoClipEpsilonHigh", 0.28)),
            "grpo_verifier": hp.get("grpoVerifier"),
            # Row 1431: bounded again inside orvlet_decision.train_decision before any update.
            "decision_brier_coefficient": float(hp.get("decisionBrierCoefficient", 0.5)),
            "resume_adapter_file": job.get("resumeAdapterFile"),
            "report_to": None,
            "project_name": None,
        }
    )
    args = types.SimpleNamespace(**args)
    np.random.seed(args.seed)

    phase_started = time.monotonic()
    model, tokenizer = load(args.model, tokenizer_config={"trust_remote_code": False})
    phases["load"] = round(time.monotonic() - phase_started, 3)
    phase_started = time.monotonic()
    pretrain = None
    method = hp.get("method", "sft")
    if method not in ("sft", "dpo", "grpo", "decision"):
        raise ValueError("Unknown training method.")
    if method == "decision" and args.grad_checkpoint:
        raise ValueError("Decision training does not use gradient checkpointing; turn it off.")
    if method == "dpo":
        from orvlet_dpo import prepare_dataset, train_dpo
        beta = float(hp.get("dpoBeta", 0.1))
        preference_objective = str(hp.get("preferenceObjective", "dpo"))
        if not math.isfinite(beta) or not 0.01 <= beta <= 1:
            raise ValueError("DPO beta must be between 0.01 and 1.")
        train_set, valid_set, train_lengths, valid_lengths = prepare_dataset(args.data, tokenizer, model, args.max_seq_length)
    elif method == "grpo":
        from orvlet_grpo import prepare_dataset

        train_set, valid_set, train_lengths, valid_lengths = prepare_dataset(args.data, tokenizer, args.max_seq_length)
    elif method == "decision":
        # Row 1431: reads the prepared train/valid splits only; the protected test split is never opened.
        from orvlet_decision import prepare_dataset

        train_set, valid_set, train_lengths, valid_lengths = prepare_dataset(args.data, tokenizer, args.max_seq_length)
    elif hp.get("pretrain"):
        # Row 2801: raw text packed into fixed-length blocks with replay mixing; held-out sets are scored before and after.
        from orvlet_pretrain_mix import PretrainData

        pretrain = PretrainData(hp, args.data, tokenizer, args.max_seq_length, args.seed)
        train_set, valid_set = pretrain.train, pretrain.domain_held
        train_lengths = [len(train_set[i]) for i in range(len(train_set))]
        valid_lengths = [len(valid_set[i]) for i in range(len(valid_set))]
    else:
        train_set, valid_set, _ = load_local_dataset(Path(args.data), tokenizer, args)
        def lengths(dataset):
            cached = CacheDataset(dataset)
            return [len(cached[i][0]) for i in range(len(cached))]
        if hp.get("maskPrompt", False) and method == "sft":
            # Row 2736: every row must keep enough completion tokens once the prompt is masked, else refuse the dataset.
            from orvlet_completion_gate import completion_counts, refusal

            message = refusal(completion_counts(CacheDataset(train_set), args.max_seq_length))
            if message:
                raise ValueError(message)
        train_lengths = lengths(train_set)
        valid_lengths = lengths(valid_set) if len(valid_set) else []
    every = train_lengths + valid_lengths
    phases["dataset"] = round(time.monotonic() - phase_started, 3)
    emit(
        "dataset",
        trainExamples=len(train_set),
        validExamples=len(valid_set),
        trainTokens=sum(train_lengths),
        validTokens=sum(valid_lengths),
        longestExampleTokens=max(every) if every else 0,
        truncatedExamples=(sum(1 for i in range(0, len(every), 2) if max(every[i:i + 2]) > args.max_seq_length)
            if method == "dpo" else sum(1 for n in every if n > args.max_seq_length)),
    )
    if len(train_set) < SMALL_DATA_EXAMPLES and save_every > MAX_SMALL_DATA_SAVE_EVERY:
        # Row 2735: on a small set the validation minimum comes early, so checkpoint at least every 25 iterations from the start.
        save_every = MAX_SMALL_DATA_SAVE_EVERY
        emit("note", message="Small data set: saving a checkpoint every %d iterations so an early validation minimum is kept." % save_every)
    if len(valid_set) < args.batch_size and method != "decision":
        # mlx-lm needs a full batch to validate; a smaller split trains without validation.
        # Decision training instead refuses a sub-batch split inside its own loop.
        valid_set = []

    state = {"last": None, "learningRate": None}
    early = {"best": None, "bestIteration": None, "bad": 0, "file": None}

    from orvlet_training_state import ExactState, manifest_path_for_adapter_file, run_identity

    # Exact full-state resume covers every local method: stock SFT, packed SFT, DPO and GRPO. Each has a
    # restartable data order (or seed-derived prompt order for GRPO) and its own loop counters.
    kind = "grpo" if method == "grpo" else "dpo" if method == "dpo" else "packedSft" if args.sequence_packing else "sft"
    exact = ExactState(
        # Row 1431: the decision loop carries no exact optimizer/RNG state; its checkpoints are
        # adapter-only and resume restarts the optimizer, so exact state stays disabled for it.
        enabled=method != "decision",
        kind=kind,
        rng_scheme="grpoSeedPlusIteration" if method == "grpo" else "stepSeed",
        directory=output,
        identity=run_identity(args.model, args.data, hp),
        job_seed=args.seed,
        accumulation_steps=1 if method == "grpo" else args.grad_accumulation_steps,
        start_iteration=start_iteration,
        announce=lambda **fields: emit("resume", **fields),
        backend_versions={key: value for key, value in (("mlx", version_of("mlx")), ("mlxLm", version_of("mlx-lm"))) if value},
    )
    if args.resume_adapter_file is not None:
        exact.resume_request = {
            "manifest": job.get("resumeStateManifest") or manifest_path_for_adapter_file(args.resume_adapter_file),
            "iteration": start_iteration,
        }

    def write_checkpoint(iteration):
        file = save_adapter(model, output, iteration)
        saved = exact.at_boundary(iteration) and exact.save(iteration, file, exact.trained_tokens, state["learningRate"]) is not None
        emit("checkpoint", iteration=iteration, file=file, **({"exactState": True} if saved else {}))

    def may_interrupt(iteration):
        # Between optimizer updates only, so a saved state never holds half-accumulated gradients.
        return control.request is not None and (not exact.enabled or exact.at_boundary(iteration))

    def gradient_norm_fields(info):
        value = info.get("gradient_norm")
        if value is None:
            return {}
        try:
            norm = float(value)
        except (TypeError, ValueError):
            return {}
        if not math.isfinite(norm) or norm < 0:
            return {}
        fields = {"gradientNorm": norm}
        update_iteration = info.get("gradient_norm_iteration")
        if isinstance(update_iteration, int) and not isinstance(update_iteration, bool) and update_iteration > 0:
            fields["gradientNormIteration"] = start_iteration + update_iteration
        return fields

    from orvlet_early_stop import STOP_REASON, EarlyStopper

    stopper = EarlyStopper(int(hp.get("earlyStopPatience", 0) or 0), float(hp.get("earlyStopMinDelta", 0.0) or 0.0))

    class Reporter(TrainingCallback):
        def on_train_loss_report(self, info):
            iteration = start_iteration + int(info["iteration"])
            loss = float(info["train_loss"])
            state["last"] = loss
            state["learningRate"] = float(info["learning_rate"])
            emit(
                "progress",
                iteration=iteration,
                iterations=total,
                trainLoss=loss if math.isfinite(loss) else None,
                learningRate=float(info["learning_rate"]),
                iterationsPerSecond=float(info["iterations_per_second"]),
                tokensPerSecond=float(info["tokens_per_second"]),
                trainedTokens=int(info["trained_tokens"]),
                peakMemoryBytes=int(float(info["peak_memory"]) * 1e9),
                activeMemoryBytes=int(mx.get_active_memory()),
                elapsedSeconds=round(time.monotonic() - started, 3),
                **gradient_norm_fields(info),
            )
            if iteration % save_every == 0 and iteration < total:
                write_checkpoint(iteration)
            if may_interrupt(iteration):
                kind = control.request
                if not (iteration % save_every == 0 and iteration < total):
                    write_checkpoint(iteration)
                raise Interrupted(kind, iteration)

        def on_val_loss_report(self, info):
            iteration = start_iteration + int(info["iteration"])
            loss = float(info["val_loss"])
            emit("validation", iteration=iteration, validLoss=loss)
            if not math.isfinite(loss):
                return
            early["lastLoss"] = loss
            best = early["best"]
            min_delta = stopper.min_delta if stopper.enabled else 0.0
            if best is None or loss < best - min_delta:
                # Row 2735: the best held-out evaluation is always kept, so the run can finish on it instead of on a worse last step.
                early.update(best=loss, bestIteration=iteration, bad=0, file=os.path.join(output, save_adapter(model, output, iteration)))
            if stopper.observe(iteration, loss) is not None:
                early["bad"] = stopper.stale
                raise EarlyStopped(iteration, stopper.best_iteration, stopper.best_loss)

        def on_grpo_loss_report(self, info):
            iteration = int(info["iteration"])
            # A skipped uniform-reward batch applies no update and reports no loss (specs/train-grpo.md).
            loss = info.get("train_loss")
            state["learningRate"] = float(info["learning_rate"])
            exact.trained_tokens = int(info["trained_tokens"])
            if loss is not None:
                state["last"] = float(loss)
                state["updatedIteration"] = iteration
            skipped = info.get("skipped_batches")
            emit(
                "progress",
                iteration=iteration,
                iterations=total,
                trainLoss=float(loss) if loss is not None else None,
                **({"skippedBatches": int(skipped)} if skipped is not None else {}),
                trainReward=float(info["train_reward"]),
                learningRate=float(info["learning_rate"]),
                iterationsPerSecond=float(info["iterations_per_second"]),
                tokensPerSecond=float(info["tokens_per_second"]),
                trainedTokens=int(info["trained_tokens"]),
                peakMemoryBytes=int(info["peak_memory_bytes"]),
                activeMemoryBytes=int(info["active_memory_bytes"]),
                elapsedSeconds=round(float(info["elapsed_seconds"]), 3),
                **gradient_norm_fields(info),
            )
            if iteration % save_every == 0 and iteration < total:
                write_checkpoint(iteration)
            if may_interrupt(iteration):
                request = control.request
                if not (iteration % save_every == 0 and iteration < total):
                    write_checkpoint(iteration)
                raise Interrupted(request, iteration)

        def on_grpo_validation_report(self, info):
            emit("validation", iteration=int(info["iteration"]), validReward=float(info["valid_reward"]))

    backend, backend_error = training_backend(mx)
    emit(
        "started",
        startIteration=start_iteration,
        iterations=total,
        pid=os.getpid(),
        phaseSeconds=phases,
        **({"backend": backend} if backend else {}),
        **({"backendError": backend_error} if backend_error else {}),
    )
    final_iteration, stop_reason = total, None
    early_fields = {}
    reported_iteration = None
    pretrain_before = None
    if pretrain is not None:
        from orvlet_pretrain_mix import evaluate_sets

        pretrain_before = evaluate_sets(model, pretrain, args.batch_size)
    phase_started = time.monotonic()
    try:
        if method == "dpo":
            train_dpo(args, model, train_set, valid_set, Reporter(), beta, train_loop=train_with_gradient_norm, exact_state=exact, objective=preference_objective)
        elif method == "grpo":
            from orvlet_grpo import train_grpo

            try:
                result = train_grpo(args, model, tokenizer, train_set, valid_set, Reporter(), total, start_iteration, exact_state=exact)
            except Interrupted:
                raise
            except Exception:
                # Applied updates are never lost: save the adapter before reporting the error.
                updated = state.get("updatedIteration")
                if updated is not None:
                    emit("checkpoint", iteration=updated, file=save_adapter(model, output, updated))
                raise
            final_iteration, stop_reason = int(result["iteration"]), result.get("stopReason")
        elif method == "decision":
            from orvlet_decision import train_decision

            if start_iteration > 0:
                # Adapter-only continuation: the loop reloads the checkpoint weights and restarts Adam.
                exact.announce(
                    mode="optimizerRestart",
                    iteration=start_iteration,
                    reasons=["unsupportedMethod"],
                    detail="Decision training resumes from the adapter checkpoint with a fresh optimizer; exact optimizer state is not carried for this method.",
                )
            train_decision(args, model, train_set, valid_set, Reporter(), total, start_iteration, started)
        elif args.sequence_packing:
            from orvlet_sequence_packing import train_sft_with_packing

            train_sft_with_packing(args, model, train_set, valid_set, Reporter(), training_loop=train_with_gradient_norm, exact_state=exact)
        else:
            train_sft_with_gradient_norm(args, model, train_set, valid_set, Reporter(), exact_state=exact)
    except EarlyStopped as stopped:
        # Row 2811: the adapter keeps every update up to the stop (written by write_checkpoint below);
        # the best iteration is reported, not restored. Row 2735's best-restore below is only for a
        # run that finishes its budget on a worse last evaluation.
        final_iteration, stop_reason = stopped.iteration, STOP_REASON
        early_fields = {
            "bestIteration": stopped.best_iteration,
            "bestValidLoss": stopped.best_loss,
            "earlyStop": stopper.summary(),
        }
    except Interrupted as stop:
        emit("paused" if stop.kind == "pause" else "stopped", iteration=stop.iteration)
        return 0
    if stop_reason is None and early["best"] is not None and early.get("lastLoss") is not None:
        # Row 2735: report where held-out loss bottomed out; when the last evaluation is worse, finish on the best checkpoint.
        early_fields = {"bestIteration": early["bestIteration"], "bestValidLoss": early["best"]}
        if early["lastLoss"] > early["best"] and early["bestIteration"] != final_iteration:
            model.load_weights(early["file"], strict=False)
            stop_reason = "bestRestored"
            reported_iteration, final_iteration = final_iteration, early["bestIteration"]
    train_seconds = round(time.monotonic() - phase_started, 3)
    phase_started = time.monotonic()
    write_checkpoint(final_iteration)
    pretrain_fields = {}
    if pretrain is not None:
        from orvlet_pretrain_mix import build_report, summary_line

        report = build_report(pretrain, pretrain_before, evaluate_sets(model, pretrain, args.batch_size))
        pretrain_fields = {"pretrain": report, "summary": summary_line(report)}
    emit(
        "completed",
        **pretrain_fields,
        phaseSeconds={"train": train_seconds, "save": round(time.monotonic() - phase_started, 3)},
        iteration=final_iteration if reported_iteration is None else reported_iteration,
        finalTrainLoss=state["last"],
        peakMemoryBytes=int(mx.get_peak_memory()),
        elapsedSeconds=round(time.monotonic() - started, 3),
        **({"stopReason": stop_reason} if stop_reason else {}),
        **early_fields,
    )
    return 0


def fuse(job_path):
    """Fuses an adapter into its base model and saves a new model folder (mlx-lm's fuse steps)."""
    with open(job_path, "r", encoding="utf-8") as handle:
        job = json.load(handle)
    offline_environment()
    from pathlib import Path

    from mlx.utils import tree_unflatten
    from mlx_lm.utils import dequantize_model, load, save

    emit("started", pid=os.getpid())
    model, tokenizer, config = load(job["modelPath"], adapter_path=job["adapterDirectory"], return_config=True)
    fused = [(name, module.fuse(dequantize=bool(job.get("dequantize")))) for name, module in model.named_modules() if hasattr(module, "fuse")]
    if fused:
        model.update_modules(tree_unflatten(fused))
    if job.get("dequantize"):
        model = dequantize_model(model)
        config.pop("quantization", None)
        config.pop("quantization_config", None)
    save(Path(job["outputDirectory"]), job["modelPath"], model, tokenizer, config, donate_model=False)
    emit("completed", outputDirectory=job["outputDirectory"])
    return 0


def main(argv):
    if len(argv) >= 1 and argv[0] == "probe":
        probe()
        return 0
    if len(argv) == 2 and argv[0] == "train-multi":
        # Row 2812: compatible LoRA jobs on one base trained in one batch, each with its own adapter and cancel.
        import orvlet_multi_lora as multi

        try:
            offline_environment()
            emit("started", pid=os.getpid())
            return multi.run(argv[1], emit, multi.Control())
        except Exception as error:
            emit("error", message=("%s: %s" % (type(error).__name__, error))[:4000])
            return 1
    if len(argv) == 2 and argv[0] == "rl-train":
        # Row 2821: long-lived policy-gradient LoRA trainer fed rollouts on stdin by the asynchronous RL runner.
        import orvlet_rl as rl

        try:
            offline_environment()
            emit("started", pid=os.getpid())
            return rl.run(argv[1], emit)
        except Exception as error:
            emit("error", message=("%s: %s" % (type(error).__name__, error))[:4000])
            return 1
    if len(argv) == 2 and argv[0] == "distill-xtok":
        # Row 2820: cross-tokenizer distillation (universal logit alignment) against sequence distillation.
        import orvlet_distill_xtok as xtok

        offline_environment()
        emit("started", pid=os.getpid())
        try:
            xtok.run(argv[1], emit)
            return 0
        except ValueError as error:
            emit("error", message=str(error)[:4000])
            return 3
    if len(argv) == 2 and argv[0] == "direction":
        # Row 2806: behaviour-direction overlay (add or remove) with a before/after safety and capability suite.
        import orvlet_direction as direction

        offline_environment()
        emit("started", pid=os.getpid())
        direction.run(argv[1], emit)
        return 0
    if len(argv) == 2 and argv[0] in ("quant-recovery-sample", "quant-recovery"):
        # Row 2197: 4-bit recovery by offline distillation on a coreset, with a QAT baseline (orvlet_quant_recovery_row2197.py).
        import orvlet_quant_recovery_row2197 as recovery

        offline_environment()
        emit("started", pid=os.getpid())
        config = json.loads(open(argv[1], "r", encoding="utf-8").read())
        (recovery.sample if argv[0] == "quant-recovery-sample" else recovery.recover)(config)
        return 0
    if len(argv) == 2 and argv[0] == "quant-merge":
        # Row 2787: merge two MLX-quantized checkpoints group by group, without a 16-bit round trip on disk.
        import orvlet_quant_merge as quant_merge

        offline_environment()
        emit("started", pid=os.getpid())
        config = json.loads(open(argv[1], "r", encoding="utf-8").read())
        try:
            report = quant_merge.merge(config["models"], config["out"], config.get("method", "linear"), config.get("base"),
                                       config.get("weights"), dict(config.get("params") or {}), config.get("chunkRows", quant_merge.DEFAULT_CHUNK_ROWS))
        except quant_merge.QuantMergeRefused as error:
            emit("error", message=str(error))
            return 2
        emit("surgery-result", result={"kind": "quantizedMerge", "lines": [
            "Merged %d quantized groups into the new model (peak RSS %d MiB)." % (report["quantizedGroupsMerged"], report["peakRssMiBAtEnd"]),
            "Quantization %d-bit group %d; %d chunks; %d tensors." % (
                report["quantization"]["bits"], report["quantization"]["group_size"], report["chunksMerged"], report["tensorCount"]),
            "Full report: merge_report.json in the new model folder."], "quantizedMerge": {
                "bits": report["quantization"]["bits"], "groupSize": report["quantization"]["group_size"],
                "tensorCount": report["tensorCount"], "quantizedGroupsMerged": report["quantizedGroupsMerged"],
                "chunkRows": report["chunkRows"], "peakRssMiB": report["peakRssMiBAtEnd"]}})
        return 0
    if len(argv) == 2 and argv[0] in ("upcycle", "upcycle-train-router"):
        # Row 2790: dense-to-MoE upcycling and router-only training on local text.
        import orvlet_moe_upcycle as upcycle

        offline_environment()
        emit("started", pid=os.getpid())
        config = json.loads(open(argv[1], "r", encoding="utf-8").read())
        try:
            if argv[0] == "upcycle":
                summary = upcycle.upcycle(config["modelPath"], config["outDirectory"], config.get("experts", 4),
                                          config.get("topK", 1), config.get("routerInit", "normal"), config.get("seed", 2790),
                                          config.get("expertNoise", 0.002))
                lines = ["Turned the dense model into %d experts (top %d), router initialised %r." % (
                    summary["experts"], summary["topK"], summary["routerInit"]),
                    "%d router tensors, %d expert parameters, %d tensors total." % (
                        summary["routerLayers"], summary["expertParameters"], summary["tensors"])]
            else:
                summary = upcycle.train_router(config["modelPath"], config["outDirectory"], config["dataDirectory"],
                                               config.get("steps", 100), config.get("batchSize", 2), config.get("learningRate", 1e-3),
                                               config.get("maxLength", 128), config.get("seed", 2790))
                lines = ["Trained %d routers for %d steps; loss %.4f -> %.4f." % (
                    summary["routerLayers"], summary["steps"], summary["lossMeanFirstFive"], summary["lossMeanLastFive"]),
                    "Held-out loss %.4f -> %.4f." % (summary["heldOutBefore"], summary["heldOutAfter"])]
        except upcycle.UpcycleRefused as error:
            emit("error", message=str(error))
            return 2
        emit("surgery-result", result={"kind": "upcycle", "lines": lines, "upcycle": summary})
        return 0
    if len(argv) == 2 and argv[0] == "quant-export":
        # Row 2804: GPTQ (v1) or AWQ (GEMM) export. The written file is read back and scored (held-out loss and KL against the
        # source) and the gate accepts or refuses it here, before the card offers it.
        import orvlet_quant_export as quant_export

        offline_environment()
        emit("started", pid=os.getpid())
        config = json.loads(open(argv[1], "r", encoding="utf-8").read())
        try:
            summary = quant_export.export_checked(
                config["modelPath"], config["outDirectory"], config.get("method", "gptq"),
                config.get("bits", 4), config.get("groupSize", 128), config.get("calibrationPath"),
                config.get("calibrationRows", 8), config.get("maxLength", 128), config.get("heldOutPath"),
                emit=lambda event: emit(event.pop("event"), **event))
        except quant_export.ExportRefused as error:
            emit("error", message=str(error))
            return 2
        measurement, verdict = summary["measurement"], summary["acceptance"]
        lines = [
            "%s %d-bit group %d over %d linear layers." % (summary["method"].upper(), summary["bits"], summary["groupSize"], summary["layerCount"]),
            "Held-out loss %.4f vs source %.4f (ratio %.3f); mean KL %.4f (plain round-to-nearest %.4f) on %d held-out rows." % (
                measurement["exportLoss"], measurement["sourceLoss"], measurement["lossRatio"], measurement["meanKL"],
                measurement["rtnMeanKL"], measurement["heldOutRows"]),
            ("Accepted: the export passed the gate." if verdict["accepted"] else "Refused: " + "; ".join(verdict["reasons"]) + ". The export was not kept.")]
        emit("surgery-result", result={"kind": "quantExport", "lines": lines, "quantExport": summary})
        return 0
    if len(argv) == 2 and argv[0] == "judge":
        # Row 2819: local judge model with fixed rubrics, calibrated on human labels, scoring a model and its parent.
        import orvlet_judge as judge

        offline_environment()
        emit("started", pid=os.getpid())
        judge.run(argv[1], emit)
        return 0
    if len(argv) == 2 and argv[0] == "benchmark":
        # Row 2818: standard benchmark scoring (HellaSwag, MMLU, GSM8K schemas) for a model and its parent.
        import orvlet_benchmark as benchmark

        offline_environment()
        emit("started", pid=os.getpid())
        benchmark.run(argv[1], emit)
        return 0
    if len(argv) == 2 and argv[0] == "optimize-measure":
        # v830: one-click Optimize scores and times the original and each quantized variant on the same rows.
        import orvlet_optimize as optimize

        offline_environment()
        emit("started", pid=os.getpid())
        optimize.run(argv[1], emit)
        return 0
    if len(argv) == 2 and argv[0] == "preflight":
        # Row 2807: elicit-versus-train pre-flight arms (base, canon, verify-and-repair) on held-out prompts.
        import orvlet_preflight as preflight

        offline_environment()
        emit("started", pid=os.getpid())
        preflight.run(argv[1], emit)
        return 0
    if len(argv) == 2 and argv[0] == "soup":
        # Row 2824: exact weighted average of LoRA adapters of one base (rank concatenation).
        import orvlet_adapter_soup as soup

        offline_environment()
        emit("started", pid=os.getpid())
        soup.run(argv[1], emit)
        return 0
    if len(argv) == 2 and argv[0] == "merge-shared-basis":
        # Row 2004: merge adapters through shared update directions and score held-out retention.
        import orvlet_shared_basis_merge as merge

        offline_environment()
        emit("started", pid=os.getpid())
        merge.run(argv[1], emit)
        return 0
    if len(argv) == 3 and argv[0] == "facts":
        # Learned facts with leak checks and per-fact rollback (specs/learned-facts-row-1639.md).
        import orvlet_learned_facts as facts

        try:
            offline_environment()
            emit("started", pid=os.getpid())
            facts.run(argv[1], argv[2], emit)
            return 0
        except facts.Rejection as error:
            emit("error", code=error.code, message=error.message[:4000])
            return 3
        except Exception as error:
            emit("error", message=("%s: %s" % (type(error).__name__, error))[:4000])
            return 1
    if len(argv) == 2 and argv[0] in ("vlm-train", "vlm-evaluate", "vlm-grpo-train", "vlm-grpo-evaluate"):
        # Vision-language adapters (specs/train-vision-language-adapters-row1557.md) and GRPO for
        # vision-language models (specs/train-vlm-grpo-row-1635.md).
        import orvlet_vlm_training as vlm

        try:
            offline_environment()
            emit("started", pid=os.getpid())
            if argv[0] in ("vlm-grpo-train", "vlm-grpo-evaluate"):
                import orvlet_vlm_grpo as vlm_grpo

                if argv[0] == "vlm-grpo-train":
                    with open(argv[1], "r", encoding="utf-8") as handle:
                        job = json.load(handle)
                    vlm_grpo.train_vlm_grpo(job, emit, Control())
                else:
                    vlm_grpo.evaluate_vlm_grpo(argv[1], emit)
            elif argv[0] == "vlm-train":
                with open(argv[1], "r", encoding="utf-8") as handle:
                    job = json.load(handle)
                vlm.train_vlm(job, emit, Control())
            else:
                vlm.evaluate_vlm(argv[1], emit)
            return 0
        except vlm.Rejection as error:
            emit("error", message=str(error)[:4000], rejections=error.rejections[:50])
            return 3
        except Exception as error:
            emit("error", message=("%s: %s" % (type(error).__name__, error))[:4000])
            return 1
    if len(argv) == 2 and argv[0] == "mtp-train":
        # The selected Qwen3.5 checkpoint's own MTP head (specs/train-mtp-adapters.md, row 523).
        import orvlet_mtp_adapter as mtp

        try:
            offline_environment()
            with open(argv[1], "r", encoding="utf-8") as handle:
                job = json.load(handle)
            return mtp.run_mtp_training(job, emit, Control())
        except mtp.MTPCompatibilityError as error:
            emit("error", message=str(error)[:4000])
            return 3
        except Exception as error:  # reported to Orvlet, then a non-zero exit
            emit("error", message=("%s: %s" % (type(error).__name__, error))[:4000])
            return 1
    if len(argv) == 2 and argv[0] == "drafter-train":
        # Orvlet shortlist drafter for a Qwen3 target (row 1690,
        # specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md).
        import orvlet_shortlist_drafter as drafter

        try:
            offline_environment()
            with open(argv[1], "r", encoding="utf-8") as handle:
                job = json.load(handle)
            return drafter.run_drafter_training(job, emit, Control())
        except drafter.DrafterJobError as error:
            emit("error", message=str(error)[:4000])
            return 3
        except Exception as error:  # reported to Orvlet, then a non-zero exit
            emit("error", message=("%s: %s" % (type(error).__name__, error))[:4000])
            return 1
    if len(argv) == 2 and argv[0] == "prune":
        try:
            from orvlet_pruning_row1561 import run as run_pruning

            offline_environment()
            emit("started", pid=os.getpid())
            return run_pruning(argv[1], emit)
        except Exception as error:  # reported to Orvlet, then a non-zero exit
            emit("error", message=("%s: %s" % (type(error).__name__, error))[:4000])
            return 1
    if len(argv) == 2 and argv[0] == "depth-compress":
        # CKA layer clustering with LoRA recovery (row 2000,
        # specs/depth-compression-cka-lora-row-2000.md).
        try:
            import orvlet_depth_compression_row2000 as depth

            offline_environment()
            emit("started", pid=os.getpid())
            depth.run(argv[1], emit, None)
            return 0
        except Exception as error:  # reported to Orvlet, then a non-zero exit
            emit("error", message=("%s: %s" % (type(error).__name__, error))[:4000])
            return 1
    if len(argv) == 2 and argv[0] in ("distill", "distill-generate"):
        # Teacher-to-student distillation (specs/teacher-distillation-v153.md, rows 1552-1554).
        import orvlet_distillation_v153 as distillation

        try:
            offline_environment()
            emit("started", pid=os.getpid())
            control = Control()
            if argv[0] == "distill-generate":
                curriculum = distillation.generate_curriculum(argv[1], emit_raw, control)
                emit("completed", items=len(curriculum["items"]))
                return 0
            report = distillation.distill(argv[1], emit_raw, control)
            if report["status"] != "completed":
                return 1
            emit("completed")
            return 0
        except distillation.Rejection as error:
            emit("error", message=("%s: %s" % (error.code, error.message))[:4000])
            return 3
        except Exception as error:  # reported to Orvlet, then a non-zero exit
            emit("error", message=("%s: %s" % (type(error).__name__, error))[:4000])
            return 1
    if len(argv) == 2 and argv[0] in ("pretrain", "verify-pretrain"):
        # Row 1564: bounded small-model and tokenizer experiments (specs/small-model-pretraining-row1564.md).
        try:
            offline_environment()
            if argv[0] == "pretrain":
                from orvlet_pretrain_row1564 import main as run_pretraining

                report = run_pretraining(argv[1], emit_raw)
                if report["status"] != "completed":
                    first = report["rejections"][0] if report["rejections"] else {"code": "rejected", "message": "The experiment was rejected."}
                    emit("error", message=("%s: %s" % (first["code"], first["message"]))[:4000])
                    return 1
                emit("completed", outputDirectory=json.load(open(argv[1], encoding="utf-8"))["experimentDirectory"])
                return 0
            from orvlet_pretrain_row1564 import main_verify as run_verification

            result = run_verification(argv[1], emit_raw)
            if not result["ok"]:
                first = result["findings"][0]
                emit("error", message=("%s: %s" % (first["code"], first["message"]))[:4000])
                return 1
            emit("completed")
            return 0
        except Exception as error:  # reported to Orvlet, then a non-zero exit
            emit("error", message=("%s: %s" % (type(error).__name__, error))[:4000])
            return 1
    if len(argv) == 2 and argv[0] in ("train", "fuse", "evaluate", "evaluate-set", "palettize-coreml", "verify-bundle"):
        try:
            if argv[0] == "verify-bundle":
                # Row 2639: CPU load-and-answer check of an adapter before it is bundled.
                from orvlet_bundle_verify_row2639 import verify_bundle

                offline_environment()
                emit("started", pid=os.getpid())
                verify_bundle(argv[1], emit)
                emit("completed")
                return 0
            if argv[0] == "evaluate-set":
                # Row 1614: one adapter scored on one versioned evaluation set.
                from orvlet_set_evaluation_row1614 import evaluate_on_set

                offline_environment()
                emit("started", pid=os.getpid())
                evaluate_on_set(argv[1], emit)
                emit("completed")
                return 0
            if argv[0] == "evaluate":
                from orvlet_training_evaluation_v153_row1423 import evaluate_training_artifacts

                offline_environment()
                emit("started", pid=os.getpid())
                evaluate_training_artifacts(argv[1])
                emit("completed")
                return 0
            if argv[0] == "palettize-coreml":
                from orvlet_coreml_palettize import run as palettize_coreml

                offline_environment()
                return palettize_coreml(argv[1])
            return train(argv[1]) if argv[0] == "train" else fuse(argv[1])
        except Exception as error:  # reported to Orvlet, then a non-zero exit
            emit("error", message=("%s: %s" % (type(error).__name__, error))[:4000])
            return 1
    sys.stderr.write("usage: orvlet_train.py probe | train-multi <config.json> | distill-xtok <config.json> | direction <config.json> | quant-merge <config.json> | upcycle <config.json> | upcycle-train-router <config.json> | quant-export <config.json> | judge <config.json> | benchmark <config.json> | optimize-measure <config.json> | preflight <config.json> | soup <config.json> | train <job.json> | fuse <job.json> | merge-shared-basis <config.json> | evaluate <evaluation.json> | evaluate-set <config.json> | verify-bundle <config.json> | palettize-coreml <job.json> | vlm-train <job.json> | vlm-evaluate <evaluation.json> | vlm-grpo-train <job.json> | vlm-grpo-evaluate <evaluation.json> | facts <create-bank|learn|remove|ask> <request.json> | prune <job.json> | depth-compress <job.json> | mtp-train <job.json> | drafter-train <job.json> | pretrain <config.json> | verify-pretrain <config.json> | distill <config.json> | distill-generate <config.json>\n")
    return 2


if __name__ == "__main__":
    # Library output must never mix with the event stream.
    sys.stdout = sys.stderr
    sys.exit(main(sys.argv[1:]))
