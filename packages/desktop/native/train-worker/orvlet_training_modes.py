# Copyright (c) Orvlet contributors. Apache-2.0.
"""The adapter type and optimizer a job selected, applied to the model the same way for every method.

Ledger row 1555 (specs/train-training-modes-row1555.md). The strict public request carries
``fineTuneType`` (``lora``, ``dora`` or ``full``) and ``optimizer``; this module is the worker's
single owner of what they do to the loaded model:

* ``validate_selection`` refuses combinations the worker has no loop for, before any model is loaded.
* ``configure_trainable`` freezes the model, then either wraps the last ``num_layers`` blocks' linear
  layers in LoRA or DoRA layers, or unfreezes those blocks' own weights (full fine-tuning). It checks
  the real module layout first, so an unsupported layout fails before a single optimizer update.
* It returns, and reports through ``args.report_mode``, what is actually trainable, so Orvlet can
  show the selected mode reaching the parameters it affects instead of echoing the request.

Pure Python over ``mlx`` and ``mlx-lm`` public APIs; nothing here touches the network.
"""

FINE_TUNE_TYPES = ("lora", "dora", "full")
OPTIMIZERS = ("adam", "adamw", "sgd", "adafactor", "muon")
METHODS = ("sft", "dpo", "grpo", "decision")

# The adapter types each method's loop can train. GRPO computes its frozen reference policy by
# zeroing LoRA weights, which is not the base model for DoRA (the magnitude vector stays) and
# does not exist for full fine-tuning; DPO scores its reference before any trainable layer exists.
METHOD_FINE_TUNE_TYPES = {
    "sft": ("lora", "dora", "full"),
    "dpo": ("lora", "dora", "full"),
    "grpo": ("lora",),
    # Row 1431: the decision loop wraps LoRA layers itself (orvlet_decision.train_decision).
    "decision": ("lora",),
}


_reporter = None


def set_mode_reporter(callback):
    """Registers where ``configure_trainable`` reports; kept out of ``args``, which is saved as JSON."""
    global _reporter
    _reporter = callback


def validate_selection(method, fine_tune_type, optimizer, sequence_packing=False, num_layers=None):
    """Raises ``ValueError`` with the reason when this worker cannot train the selection."""
    if num_layers is not None and (int(num_layers) == 0 or int(num_layers) < -1):
        # ``layers[-0:]`` is the whole list, so 0 would silently train every block of a full fine-tune.
        raise ValueError("Train at least one layer (numLayers is %d; use -1 for all layers)." % int(num_layers))
    if method not in METHODS:
        raise ValueError("Unknown training method.")
    if fine_tune_type not in FINE_TUNE_TYPES:
        raise ValueError("Unknown adapter type %r; choose lora, dora or full." % (fine_tune_type,))
    if optimizer not in OPTIMIZERS:
        raise ValueError("Unknown optimizer %r; choose one of %s." % (optimizer, ", ".join(OPTIMIZERS)))
    if fine_tune_type not in METHOD_FINE_TUNE_TYPES[method]:
        labels = {"lora": "LoRA", "dora": "DoRA", "full": "full fine-tuning"}
        names = {"sft": "SFT", "dpo": "DPO", "grpo": "GRPO", "decision": "Decision training"}
        raise ValueError(
            "%s trains %s only; %s is not supported for this method."
            % (names[method], " and ".join(labels[t] for t in METHOD_FINE_TUNE_TYPES[method]), labels[fine_tune_type])
        )
    if method == "decision" and optimizer != "adam":
        raise ValueError("Decision training runs Adam; choose Adam for this method.")
    if method == "decision" and sequence_packing:
        raise ValueError("Decision training scores one prompt at a time; turn sequence packing off.")
    if sequence_packing and fine_tune_type == "full":
        raise ValueError("Sequence packing trains LoRA or DoRA only; turn packing off for full fine-tuning.")


def _module_kinds():
    import mlx.nn as nn
    from mlx_lm.models.switch_layers import QuantizedSwitchLinear, SwitchLinear

    quantized = tuple(
        kind for kind in (getattr(nn, "QuantizedLinear", None), getattr(nn, "QuantizedEmbedding", None), QuantizedSwitchLinear)
        if kind is not None
    )
    return quantized, (SwitchLinear, QuantizedSwitchLinear)


def inspect_layers(layers):
    """What the blocks to be trained contain: quantized weights and mixture-of-experts switch layers."""
    quantized_kinds, switch_kinds = _module_kinds()
    found = {"quantized": [], "switch": []}
    for index, layer in enumerate(layers):
        for name, module in layer.named_modules():
            if isinstance(module, quantized_kinds) and len(found["quantized"]) < 3:
                found["quantized"].append("layer %d %s" % (index, name))
            if isinstance(module, switch_kinds) and len(found["switch"]) < 3:
                found["switch"].append("layer %d %s" % (index, name))
    return found


def selected_layers(model, num_layers):
    layers = list(model.layers)
    if num_layers == 0 or num_layers < -1:
        raise ValueError("Train at least one layer (numLayers is %d; use -1 for all layers)." % num_layers)
    if num_layers > len(layers):
        raise ValueError(
            "Requested to train %d layers but the model only has %d layers." % (num_layers, len(layers))
        )
    return layers if num_layers == -1 else layers[-num_layers:]


def resume_file_type(path):
    """The adapter type a saved trainable-weights file holds: ``lora``, ``dora`` or ``full``."""
    import mlx.core as mx

    names = list(mx.load(path).keys())
    if not names:
        return "empty"
    if any(".lora_a" in name or ".lora_b" in name for name in names):
        return "dora" if any(name.endswith(".m") for name in names) else "lora"
    return "full"


def check_resume_file(path, fine_tune_type):
    """Refuses a resume file of another adapter type, which ``strict=False`` loading would drop silently."""
    held = resume_file_type(path)
    if held == "empty":
        raise ValueError("The checkpoint to resume holds no tensors; it is empty or corrupt.")
    if held != fine_tune_type:
        labels = {"lora": "LoRA adapter", "dora": "DoRA adapter (with magnitude vectors)", "full": "full fine-tune"}
        raise ValueError(
            "The checkpoint to resume holds a %s but this job trains %s; resume with the job's own adapter type."
            % (labels[held], labels[fine_tune_type])
        )


def check_full_resume_keys(path, model):
    """A full-fine-tune checkpoint must name this model's trainable weights; ``strict=False`` would load nothing."""
    import mlx.core as mx
    from mlx.utils import tree_flatten

    expected = {name: value.shape for name, value in tree_flatten(model.trainable_parameters())}
    held = {name: value.shape for name, value in mx.load(path).items()}
    unknown = [name for name in held if name not in expected]
    wrong_shape = [name for name in held if name in expected and tuple(held[name]) != tuple(expected[name])]
    if not held or unknown or wrong_shape:
        bad = (unknown or wrong_shape)[:3]
        raise ValueError(
            "The full fine-tune checkpoint does not match this model and trained layers (%s); resume with the "
            "job's own model and layer count." % (", ".join(bad) if bad else "no tensors")
        )
    if len(held) != len(expected):
        raise ValueError(
            "The full fine-tune checkpoint holds %d of the %d trainable tensors; resume with the job's own layer "
            "count." % (len(held), len(expected))
        )


def count_trainable(model):
    from mlx.utils import tree_flatten

    trainable = tree_flatten(model.trainable_parameters())
    every = tree_flatten(model.parameters())
    adapter_modules = sum(1 for _, module in model.named_modules() if hasattr(module, "lora_a"))
    dora_modules = sum(1 for _, module in model.named_modules() if hasattr(module, "lora_a") and hasattr(module, "m"))
    return {
        "trainableParameters": int(sum(value.size for _, value in trainable)),
        "trainableTensors": len(trainable),
        "trainableBytes": int(sum(value.nbytes for _, value in trainable)),
        "totalParameters": int(sum(value.size for _, value in every)),
        "adapterModules": adapter_modules,
        "magnitudeModules": dora_modules,
    }


def configure_trainable(args, model, method="sft"):
    """Applies ``args.fine_tune_type`` to ``model`` and returns what became trainable."""
    from mlx_lm.tuner.utils import linear_to_lora_layers

    fine_tune_type = getattr(args, "fine_tune_type", "lora")
    optimizer = str(getattr(args, "optimizer", "adam")).lower()
    validate_selection(
        method, fine_tune_type, optimizer, bool(getattr(args, "sequence_packing", False)), int(args.num_layers)
    )
    resume = getattr(args, "resume_adapter_file", None)
    if resume:
        check_resume_file(resume, fine_tune_type)
    layers = selected_layers(model, int(args.num_layers))
    layout = inspect_layers(layers)
    if fine_tune_type == "full" and layout["quantized"]:
        raise ValueError(
            "Full fine-tuning needs unquantized weights, but the layers to train are quantized (%s). Train LoRA "
            "or DoRA over the quantized model, or choose a 16-bit or 32-bit model." % ", ".join(layout["quantized"])
        )
    if fine_tune_type == "dora" and layout["switch"]:
        raise ValueError(
            "DoRA is not supported for mixture-of-experts switch layers (%s). Train LoRA instead."
            % ", ".join(layout["switch"])
        )

    model.freeze()
    upcast = False
    if fine_tune_type == "full":
        for layer in layers:
            layer.unfreeze()
        args.lora_parameters = None
    else:
        linear_to_lora_layers(model, args.num_layers, args.lora_parameters, use_dora=fine_tune_type == "dora")

    from orvlet_dt_lora import plan_from_args

    dt_plan = plan_from_args(args) if fine_tune_type == "lora" else None
    if dt_plan is not None and dt_plan["rank"] != int(args.lora_parameters["rank"]):
        raise ValueError("DT-LoRA rank does not match the LoRA rank the model was configured with.")

    if resume:
        if fine_tune_type == "full":
            check_full_resume_keys(resume, model)
        model.load_weights(resume, strict=False)
    if fine_tune_type == "full":
        upcast = _upcast_float16(model, layers)

    qat = getattr(args, "qat", None)
    qat_summary = None
    if qat:
        # Row 2802: fake-quantized forward (straight-through) on the layers being trained.
        from orvlet_qat import apply_qat

        qat_summary = apply_qat(model, layers, int(qat["bits"]), int(qat["groupSize"]))

    summary = count_trainable(model)
    summary.update(
        {
            "fineTuneType": fine_tune_type,
            "optimizer": optimizer,
            "trainedLayers": len(layers),
            "quantizedBase": bool(_has_quantized(model)),
            "float32MasterWeights": upcast,
            **({"dtLora": dt_plan} if dt_plan is not None else {}),
            **({"qat": qat_summary} if qat_summary else {}),
        }
    )
    if summary["trainableParameters"] <= 0:
        raise ValueError("The selected %s mode left no trainable parameters." % fine_tune_type)
    if _reporter is not None:
        _reporter(summary)
    return summary


_float16_names = set()


def _upcast_float16(model, layers):
    """Trains float16 weights as float32 and remembers which, so a saved file keeps the base's dtype.

    Adam, AdamW and Adafactor divide by ``sqrt(second moment) + eps``; in float16 the second moment of
    small gradients underflows to zero and ``eps`` (1e-8) rounds to zero, so the update is 0/0 = NaN on
    the second step. Measured on a real float16 model in the row 1555 receipt. bfloat16 does not
    underflow this way and is left as the model's own dtype.
    """
    import mlx.core as mx
    from mlx.utils import tree_flatten

    _float16_names.clear()
    changed = False
    for name, value in tree_flatten(model.trainable_parameters()):
        if value.dtype == mx.float16:
            _float16_names.add(name)
    if not _float16_names:
        return False
    for layer in layers:
        layer.set_dtype(mx.float32, predicate=lambda dtype: dtype == mx.float16)
        changed = True
    return changed


def restore_saved_dtypes(weights):
    """Casts the weights ``_upcast_float16`` widened back to float16 for saving; others are unchanged."""
    import mlx.core as mx

    if not _float16_names:
        return weights
    return {name: (value.astype(mx.float16) if name in _float16_names else value) for name, value in weights.items()}


def _has_quantized(model):
    quantized_kinds, _ = _module_kinds()
    return any(isinstance(module, quantized_kinds) for _, module in model.named_modules())
