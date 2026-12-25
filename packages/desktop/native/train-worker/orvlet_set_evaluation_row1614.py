# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Score one base model + adapter on one versioned evaluation set (row 1614, local retrain wiring).

Returns measurements only: the token-weighted mean held-out loss (what mlx-lm's own `evaluate`
reports) and each example's mean token loss, which Main stores as the monitoring record's numeric
sample. Main owns the evaluation set hash, the record and persistence; this module re-checks that
it scores exactly the bytes Main hashed. MLX imports stay inside the call.
"""

import gc
import json
import shutil
import types
from pathlib import Path

from orvlet_training_evaluation_v153_row1423 import _load_model, _write_validation_file, read_evaluation_rows

MAX_EXAMPLES = 500


def _per_example_losses(model, dataset, max_sequence_length):
    import mlx.core as mx
    from mlx_lm.tuner.trainer import default_loss, iterate_batches

    model.eval()
    losses = []
    total = 0.0
    tokens = 0
    # iterate_batches visits rows sorted by tokenized length (stable); `order[k]` is the row of the set that `losses[k]` scores.
    visit = sorted(range(len(dataset)), key=lambda index: dataset.itemlen(index))
    order = []
    # Batch size 1 and no looping: every tokenized row is scored exactly once.
    for position, (batch, lengths) in enumerate(iterate_batches(dataset=dataset, batch_size=1, max_seq_length=max_sequence_length)):
        loss, count = default_loss(model, batch, lengths)
        mx.eval(loss, count)
        value = float(loss.item())
        n = int(count.item())
        if n <= 0:
            continue
        losses.append(value)
        order.append(visit[position])
        total += value * n
        tokens += n
    if tokens == 0:
        raise ValueError("The evaluation set produced no scored tokens.")
    return losses, total / tokens, tokens, order


def evaluate_on_set(config_path, emit):
    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    max_examples = int(config["maxExamples"])
    if max_examples < 1 or max_examples > MAX_EXAMPLES:
        raise ValueError("The evaluation example limit is out of range.")
    digest, lines = read_evaluation_rows(config["evaluationSetPath"], config["expectedSHA256"], max_examples)
    directory = _write_validation_file(lines, config["workDirectory"])
    model = None
    try:
        model, tokenizer = _load_model(config["modelPath"], config.get("adapterDirectory"))
        from mlx_lm.lora import CONFIG_DEFAULTS
        from mlx_lm.tuner.datasets import CacheDataset, load_local_dataset

        args = dict(CONFIG_DEFAULTS)
        args["mask_prompt"] = bool(config.get("maskPrompt", False))
        dataset = CacheDataset(load_local_dataset(directory, tokenizer, types.SimpleNamespace(**args))[1])
        if not len(dataset):
            raise ValueError("The evaluation set could not be tokenized.")
        losses, mean, tokens, order = _per_example_losses(model, dataset, int(config["maxSequenceLength"]))
        emit(
            "set-evaluation",
            result={
                "version": 1,
                "evaluationSetSHA256": digest,
                "examples": len(losses),
                "tokens": tokens,
                "meanTokenLoss": mean,
                "perExampleLoss": losses,
                "perExampleRow": order,
            },
        )
    finally:
        shutil.rmtree(directory, ignore_errors=True)
        del model
        gc.collect()
        try:
            import mlx.core as mx

            mx.clear_cache()
        except Exception:
            pass
