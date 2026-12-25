# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Direct candidate-distribution training for the native System One prompt contract.

The worker imports this module only for the explicit ``decision`` training method. It reads the
prepared train and validation splits, never the protected test split. Model calls and MLX imports
are deferred until training or scoring so prompt, dataset and objective checks run on CPU.
"""

from __future__ import annotations

import json
import math
import re
import unicodedata
from pathlib import Path


PROMPT_REVISION = "orvlet-systemone-labels-v1"
PROMPT_START = "Decide each question using the supplied state. Reply with only the letter of the best option.\n<state>\n"
STATE_QUESTION = "\n</state>\n<question>\n"
QUESTION_OPTIONS = "\n</question>\n<options>\n"
PROMPT_END = "\n</options>\nAnswer: "
OPTION_LINE = re.compile(r"^([A-Z]): ([^\n]{1,256}) — ([^\n]{1,2048})$", re.ASCII)
LABELS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"


def parse_prompt(prompt: str) -> tuple[str, ...]:
    """Validate the exact native prompt revision and return its ordered one-letter labels."""
    if not isinstance(prompt, str) or not prompt.startswith(PROMPT_START) or not prompt.endswith(PROMPT_END):
        raise ValueError("Decision prompt does not use the supported System One prompt revision.")
    if prompt.count(STATE_QUESTION) != 1 or prompt.count(QUESTION_OPTIONS) != 1:
        raise ValueError("Decision prompt contains ambiguous state, question or option boundaries.")
    state, remainder = prompt[len(PROMPT_START):].split(STATE_QUESTION, 1)
    question, options_text = remainder.split(QUESTION_OPTIONS, 1)
    options_text = options_text[:-len(PROMPT_END)]
    if not state.strip() or not question.strip():
        raise ValueError("Decision prompt state and instructions must be non-empty.")
    lines = options_text.split("\n")
    if not 2 <= len(lines) <= 26:
        raise ValueError("Decision prompts need between two and twenty-six candidates.")
    labels: list[str] = []
    keys: set[str] = set()
    for index, line in enumerate(lines):
        match = OPTION_LINE.fullmatch(line)
        if not match:
            raise ValueError("Each decision candidate must be one bounded 'A: label — description' line.")
        label, key, description = match.groups()
        if label != LABELS[index] or key.strip() != key or description.strip() != description:
            raise ValueError("Candidate labels must be contiguous A–Z and candidate text must be trimmed.")
        if key in keys or not key or not description:
            raise ValueError("Decision candidates need distinct non-empty labels and descriptions.")
        keys.add(key)
        labels.append(label)
    return tuple(labels)


def parse_record(value: object, split: str, line_number: int) -> tuple[str, str, tuple[str, ...]]:
    if not isinstance(value, dict) or set(value) != {"prompt", "completion"}:
        raise ValueError(f"{split} line {line_number}: expected only prompt and completion fields.")
    prompt = value.get("prompt")
    answer = value.get("completion")
    if not isinstance(prompt, str) or not isinstance(answer, str):
        raise ValueError(f"{split} line {line_number}: prompt and completion must be strings.")
    labels = parse_prompt(prompt)
    if answer not in labels:
        raise ValueError(f"{split} line {line_number}: answer must be one candidate letter with no extra text.")
    return prompt, answer, labels


def normalize_input(prompt: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", prompt).casefold().split())


def load_train_and_validation(directory: str | Path) -> tuple[list[dict], list[dict]]:
    """Load train/valid only and refuse normalized prompt leakage between those splits."""
    root = Path(directory)
    result: list[list[dict]] = []
    owners: dict[str, str] = {}
    for split in ("train", "valid"):
        path = root / f"{split}.jsonl"
        if not path.is_file():
            raise ValueError(f"Decision training requires a prepared {split} split.")
        rows: list[dict] = []
        for line_number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            try:
                def unique_object(pairs):
                    result = {}
                    for key, item in pairs:
                        if key in result:
                            raise ValueError("duplicate field")
                        result[key] = item
                    return result

                value = json.loads(line, object_pairs_hook=unique_object)
            except json.JSONDecodeError as error:
                raise ValueError(f"{split} line {line_number}: invalid JSON.") from error
            except ValueError as error:
                raise ValueError(f"{split} line {line_number}: duplicate JSON object fields.") from error
            prompt, answer, labels = parse_record(value, split, line_number)
            key = normalize_input(prompt)
            previous = owners.get(key)
            if previous is not None and previous != split:
                raise ValueError(f"{split} line {line_number}: a normalized prompt also occurs in {previous}.")
            owners[key] = split
            rows.append({"prompt": prompt, "answer": answer, "labels": labels})
        if not rows:
            raise ValueError(f"Decision training requires at least one {split} example.")
        result.append(rows)
    return result[0], result[1]


def candidate_token_ids(tokenizer, labels: tuple[str, ...]) -> tuple[int, ...]:
    """Require the one-token candidate labels that native System One scores."""
    ids = []
    for label in labels:
        encoded = tokenizer.encode(label, add_special_tokens=False)
        if len(encoded) != 1 or tokenizer.decode(encoded, skip_special_tokens=False) != label:
            raise ValueError("The selected model tokenizer does not encode every candidate label as one exact token.")
        ids.append(int(encoded[0]))
    if len(set(ids)) != len(ids):
        raise ValueError("The selected model tokenizer maps distinct candidate labels to the same token.")
    return tuple(ids)


def decision_loss_from_logits(candidate_logits, target_index: int, brier_coefficient: float) -> float:
    """Stable reference arithmetic for log loss plus the multiclass Brier score divided by C."""
    if not isinstance(candidate_logits, (list, tuple)) or not 2 <= len(candidate_logits) <= 26:
        raise ValueError("Candidate logits must contain two to twenty-six values.")
    if not isinstance(target_index, int) or isinstance(target_index, bool) or not 0 <= target_index < len(candidate_logits):
        raise ValueError("Decision target index is outside the candidate set.")
    if not math.isfinite(brier_coefficient) or not 0 <= brier_coefficient <= 2:
        raise ValueError("Brier coefficient must be finite and between zero and two.")
    if not all(math.isfinite(float(value)) for value in candidate_logits):
        raise ValueError("Candidate logits must be finite.")
    maximum = max(float(value) for value in candidate_logits)
    weights = [math.exp(float(value) - maximum) for value in candidate_logits]
    total = sum(weights)
    probabilities = [value / total for value in weights]
    log_loss = -math.log(max(probabilities[target_index], 1e-300))
    brier = sum((probability - (index == target_index)) ** 2 for index, probability in enumerate(probabilities)) / len(probabilities)
    return log_loss + brier_coefficient * brier


def decision_loss_tensor(candidate_logits, target_index: int, brier_coefficient: float, mx):
    """Differentiable MLX form of the same per-example proper-scoring objective."""
    candidate_logits = candidate_logits.astype(mx.float32)
    log_probabilities = candidate_logits - mx.logsumexp(candidate_logits, axis=-1)
    probabilities = mx.exp(log_probabilities)
    target = mx.array(target_index)
    nll = -log_probabilities[target]
    one_hot = (mx.arange(candidate_logits.shape[-1]) == target).astype(mx.float32)
    brier = mx.square(probabilities - one_hot).mean()
    return nll + brier_coefficient * brier


def decision_metrics(probability_rows: list[list[float]], targets: list[int], bins: int = 10) -> dict[str, float | int]:
    """Measure multiclass accuracy, log loss, Brier score and top-label ECE."""
    if not probability_rows or len(probability_rows) != len(targets) or not 1 <= bins <= 100:
        raise ValueError("Decision metrics require matching non-empty rows and a bounded bin count.")
    accuracy = 0
    losses = 0.0
    brier = 0.0
    bucket_count = [0] * bins
    bucket_confidence = [0.0] * bins
    bucket_accuracy = [0.0] * bins
    for probabilities, target in zip(probability_rows, targets):
        if not 2 <= len(probabilities) <= 26 or not 0 <= target < len(probabilities):
            raise ValueError("Decision metric row has an invalid candidate set or target.")
        if not all(math.isfinite(p) and p >= 0 for p in probabilities):
            raise ValueError("Decision probabilities must be finite and nonnegative.")
        if not math.isclose(sum(probabilities), 1.0, rel_tol=0, abs_tol=1e-8):
            raise ValueError("Decision probabilities must sum to one.")
        prediction = max(range(len(probabilities)), key=probabilities.__getitem__)
        correct = prediction == target
        accuracy += int(correct)
        losses -= math.log(max(probabilities[target], 1e-15))
        brier += sum((p - (index == target)) ** 2 for index, p in enumerate(probabilities)) / len(probabilities)
        confidence = probabilities[prediction]
        bucket = min(bins - 1, int(confidence * bins))
        bucket_count[bucket] += 1
        bucket_confidence[bucket] += confidence
        bucket_accuracy[bucket] += int(correct)
    count = len(targets)
    ece = sum(
        bucket_count[index] / count * abs(bucket_accuracy[index] / bucket_count[index] - bucket_confidence[index] / bucket_count[index])
        for index in range(bins) if bucket_count[index]
    )
    return {"examples": count, "accuracy": accuracy / count, "logLoss": losses / count,
            "brier": brier / count, "expectedCalibrationError": ece}


def _encoded_rows(rows: list[dict], tokenizer, max_sequence_length: int) -> list[dict]:
    encoded = []
    for index, row in enumerate(rows, 1):
        prompt_ids = list(tokenizer.encode(row["prompt"], add_special_tokens=True))
        if not prompt_ids or len(prompt_ids) >= max_sequence_length:
            raise ValueError(f"Decision example {index}: prompt leaves no next-token position within the sequence limit.")
        labels = row["labels"]
        ids = candidate_token_ids(tokenizer, labels)
        encoded.append({"tokens": prompt_ids, "candidateIds": ids, "target": labels.index(row["answer"]), "labels": labels})
    return encoded


def prepare_dataset(directory: str | Path, tokenizer, max_sequence_length: int):
    """Tokenize only the prepared train/valid splits for the worker dataset event."""
    train_rows, valid_rows = load_train_and_validation(directory)
    train_set = _encoded_rows(train_rows, tokenizer, max_sequence_length)
    valid_set = _encoded_rows(valid_rows, tokenizer, max_sequence_length)
    return train_set, valid_set, [len(row["tokens"]) for row in train_set], [len(row["tokens"]) for row in valid_set]


def _candidate_probabilities(model, rows: list[dict], mx) -> tuple[list[list[float]], list[int]]:
    probabilities: list[list[float]] = []
    targets: list[int] = []
    for row in rows:
        logits = model(mx.array([row["tokens"]])).astype(mx.float32)[0, -1]
        candidate_logits = [float(logits[token].item()) for token in row["candidateIds"]]
        maximum = max(candidate_logits)
        weights = [math.exp(value - maximum) for value in candidate_logits]
        total = sum(weights)
        probabilities.append([value / total for value in weights])
        targets.append(row["target"])
    return probabilities, targets


def train_decision(args, model, train_set, valid_set, callback, total_iterations, start_iteration=0, started_at=None):
    """Train LoRA weights against the permitted next-token candidate distribution."""
    import time
    from pathlib import Path

    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    import numpy as np
    from mlx.utils import tree_flatten
    from mlx_lm.tuner.utils import linear_to_lora_layers

    coefficient = float(args.decision_brier_coefficient)
    if not math.isfinite(coefficient) or not 0 <= coefficient <= 2:
        raise ValueError("Brier coefficient must be finite and between zero and two.")
    if len(train_set) < args.batch_size or len(valid_set) < args.batch_size:
        raise ValueError("Decision train and validation splits must each contain one full batch.")
    mx.random.seed(args.seed)
    model.freeze()
    if args.num_layers > len(model.layers):
        raise ValueError("Requested LoRA layers exceed the base model's layer count.")
    linear_to_lora_layers(model, args.num_layers, args.lora_parameters, use_dora=False)
    if args.resume_adapter_file:
        model.load_weights(args.resume_adapter_file, strict=False)
    directory = Path(args.adapter_path)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "adapter_config.json").write_text(json.dumps(vars(args), indent=2), encoding="utf-8")
    model.train()
    optimizer = optim.Adam(learning_rate=args.learning_rate)
    started = started_at or time.monotonic()
    trained_tokens = 0
    completed_updates = 0
    batch: list[dict] = []

    def loss_fn(current_model):
        losses = []
        for row in batch:
            logits = current_model(mx.array([row["tokens"]])).astype(mx.float32)[0, -1]
            candidate_logits = mx.take(logits, mx.array(row["candidateIds"]), axis=-1)
            losses.append(decision_loss_tensor(candidate_logits, row["target"], coefficient, mx))
        return mx.stack(losses).mean()

    value_and_grad = nn.value_and_grad(model, loss_fn)
    for local_iteration in range(1, args.iters + 1):
        iteration = start_iteration + local_iteration
        order = np.random.default_rng(args.seed + iteration).permutation(len(train_set))[:args.batch_size]
        batch = [train_set[int(index)] for index in order]
        loss, gradients = value_and_grad(model)
        gradient_values = [value for _, value in tree_flatten(gradients)]
        if not gradient_values:
            raise ValueError("Decision objective produced no trainable LoRA gradients.")
        mx.eval(loss, *gradient_values)
        loss_value = float(loss.item())
        if not math.isfinite(loss_value) or any(not bool(mx.all(mx.isfinite(value)).item()) for value in gradient_values):
            raise ValueError("Decision objective produced a non-finite loss or gradient; no update was applied.")
        optimizer.update(model, gradients)
        mx.eval(model.parameters(), optimizer.state)
        trained_tokens += sum(len(row["tokens"]) for row in batch)
        completed_updates += 1
        elapsed = max(1e-9, time.monotonic() - started)
        callback.on_train_loss_report({
            "iteration": local_iteration, "train_loss": loss_value, "learning_rate": args.learning_rate,
            "iterations_per_second": local_iteration / elapsed, "tokens_per_second": trained_tokens / elapsed,
            "trained_tokens": trained_tokens, "peak_memory": mx.get_peak_memory() / 1e9,
        })
        if iteration % max(1, args.steps_per_eval) == 0 or local_iteration == args.iters:
            model.eval()
            validation_limit = len(valid_set) if args.val_batches < 0 else min(len(valid_set), args.val_batches * args.batch_size)
            probabilities, targets = _candidate_probabilities(model, valid_set[:validation_limit], mx)
            metrics = decision_metrics(probabilities, targets)
            callback.on_val_loss_report({"iteration": local_iteration, "val_loss": metrics["logLoss"] + coefficient * metrics["brier"]})
            model.train()
    if completed_updates == 0:
        raise ValueError("Decision training completed without applying an optimizer update.")
    return {"trainExamples": len(train_set), "validExamples": len(valid_set), "iterations": completed_updates}
