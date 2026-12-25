# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Held-out objective measurements for row 1423's artifact-bound Fuse report.

This module returns measurements only. Main owns file hashes, report attestation and persistence.
All MLX and mlx-lm imports stay inside the evaluation call so pure input checks can run without an
MLX installation.
"""

import errno
import gc
import hashlib
import json
import math
import os
import stat
import tempfile
import types
import uuid
from pathlib import Path


def read_evaluation_rows(path, expected_sha256, max_examples):
    """Read a stable, bounded prefix and return its exact source hash and row count."""
    source = Path(path)
    if not isinstance(expected_sha256, str) or len(expected_sha256) != 64:
        raise ValueError("The held-out split digest is invalid.")
    if not isinstance(max_examples, int) or isinstance(max_examples, bool) or max_examples < 1:
        raise ValueError("The evaluation example limit is invalid.")

    try:
        descriptor = os.open(source, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise ValueError("The selected held-out split is not a regular file.") from error
        raise
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode):
            raise ValueError("The selected held-out split is not a regular file.")
        with os.fdopen(descriptor, "rb", closefd=False) as handle:
            content = handle.read()
        after = os.fstat(descriptor)
        if (
            before.st_dev != after.st_dev
            or before.st_ino != after.st_ino
            or before.st_size != after.st_size
            or before.st_mtime_ns != after.st_mtime_ns
            or before.st_ctime_ns != after.st_ctime_ns
        ):
            raise ValueError("The selected held-out split changed while it was being read.")
    finally:
        os.close(descriptor)
    digest = hashlib.sha256(content).hexdigest()
    if digest != expected_sha256:
        raise ValueError("The held-out split changed after Main inspected it.")
    try:
        lines = [line for line in content.decode("utf-8").splitlines() if line.strip()]
    except UnicodeDecodeError as error:
        raise ValueError("The held-out split is not UTF-8 JSONL.") from error
    if not lines:
        raise ValueError("The held-out split is empty.")
    selected = lines[:max_examples]
    for index, line in enumerate(selected, 1):
        try:
            row = json.loads(line)
        except json.JSONDecodeError as error:
            raise ValueError(f"Held-out row {index} is invalid JSON.") from error
        if not isinstance(row, dict):
            raise ValueError(f"Held-out row {index} must be a JSON object.")
    return digest, selected


def _write_validation_file(lines, parent):
    """Create a private, short-lived mlx-lm validation directory with only held-out rows."""
    directory = Path(tempfile.mkdtemp(prefix=".orvlet-evaluation-", dir=parent))
    path = directory / "valid.jsonl"
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write("\n".join(lines) + "\n")
    except Exception:
        path.unlink(missing_ok=True)
        directory.rmdir()
        raise
    return directory


def _load_model(model_path, adapter_directory=None):
    from mlx_lm.utils import load

    if adapter_directory:
        return load(model_path, adapter_path=adapter_directory)
    return load(model_path)


def _sft_value(model, dataset, max_sequence_length, max_examples):
    from mlx_lm.tuner.trainer import evaluate

    model.eval()
    value = evaluate(
        model=model,
        dataset=dataset,
        batch_size=1,
        num_batches=max_examples,
        max_seq_length=max_sequence_length,
    )
    return float(value)


def _grpo_value(model, tokenizer, rows, hyperparameters, max_examples):
    from orvlet_grpo import _evaluate
    model.eval()
    eos_token_id = tokenizer.eos_token_id
    if eos_token_id is None:
        raise ValueError("GRPO needs an end-of-sequence token.")
    import mlx.core as mx

    value = _evaluate(
        model,
        tokenizer,
        rows,
        int(hyperparameters["grpoGroupSize"]),
        int(hyperparameters["maxSequenceLength"]),
        float(hyperparameters["grpoTemperature"]),
        int(hyperparameters["seed"]) + 0x5F3759DF,
        eos_token_id,
        max_examples,
    )
    mx.clear_cache()
    if value is None:
        raise ValueError("GRPO returned no held-out rewards.")
    return float(value)


GREEDY_PROMPTS = 4
GREEDY_NEW_TOKENS = 32


def equivalence_prompt(row, tokenizer):
    """The prompt token IDs of one held-out row for the greedy output comparison."""
    messages = row.get("messages")
    if isinstance(messages, list) and messages:
        last_assistant = max(
            (index for index, message in enumerate(messages) if isinstance(message, dict) and message.get("role") == "assistant"),
            default=None,
        )
        prompt = messages if last_assistant is None else messages[:last_assistant]
        if not prompt:
            raise ValueError("A chat row has no message before its assistant turn.")
        return [int(token) for token in tokenizer.apply_chat_template(prompt, tokenize=True, add_generation_prompt=True)]
    if isinstance(row.get("prompt"), str) and row["prompt"].strip():
        return [
            int(token)
            for token in tokenizer.apply_chat_template(
                [{"role": "user", "content": row["prompt"]}], tokenize=True, add_generation_prompt=True
            )
        ]
    if isinstance(row.get("text"), str) and row["text"].strip():
        tokens = [int(token) for token in tokenizer.encode(row["text"])]
        keep = min(GREEDY_NEW_TOKENS, len(tokens) // 2)
        if keep < 1:
            raise ValueError("A text row is too short to split into a prompt.")
        return tokens[:keep]
    raise ValueError("A held-out row has no prompt for the output comparison.")


def greedy_outputs(model, tokenizer, prompts, max_new_tokens=GREEDY_NEW_TOKENS):
    """Argmax (temperature 0) continuations, stopped at end of sequence; token IDs only."""
    import mlx.core as mx
    from mlx_lm.generate import generate_step

    model.eval()
    eos = set(getattr(tokenizer, "eos_token_ids", None) or ([tokenizer.eos_token_id] if tokenizer.eos_token_id is not None else []))
    outputs = []
    for prompt in prompts:
        tokens = []
        for token, _ in generate_step(mx.array(prompt), model, max_tokens=max_new_tokens):
            value = int(token.item() if hasattr(token, "item") else token)
            if value in eos:
                break
            tokens.append(value)
        outputs.append(tokens)
    mx.clear_cache()
    return outputs


GGUF_FLOAT_TYPES = ("F16", "F32")


class GGUFReloadError(ValueError):
    """A reload refusal whose fixed message is safe to show in the report."""


def _gguf_field(reader, key):
    field = reader.fields.get(key)
    if field is None or not field.data:
        raise GGUFReloadError("The GGUF file lacks a required metadata field.")
    return field


def load_gguf_model(gguf_path, config_directory, gguf_py, statistics):
    """Rebuild the converted model from the 16-bit GGUF file's own tensors (specs/training-evaluation-v153-row1423.md).

    ``config_directory`` is the 16-bit Fuse output the converter read; only its configuration and
    tokenizer are used. Every model parameter must come from a GGUF tensor of the same size, found
    through llama.cpp's own tensor-name map, or the reload fails. ``statistics`` receives tensor and
    tokenizer comparisons against that converter input.
    """
    import sys

    import mlx.core as mx
    import numpy as np
    from mlx.utils import tree_flatten
    from mlx_lm.utils import load

    if gguf_py not in sys.path:
        # The converter imports this same bundled gguf-py package.
        sys.path.insert(0, gguf_py)
    import gguf

    reader = gguf.GGUFReader(gguf_path)
    architecture_field = _gguf_field(reader, "general.architecture")
    architecture = bytes(architecture_field.parts[architecture_field.data[0]]).decode("utf-8")
    block_field = _gguf_field(reader, f"{architecture}.block_count")
    blocks = int(block_field.parts[block_field.data[0]][0])
    architecture_id = next((key for key, value in gguf.MODEL_ARCH_NAMES.items() if value == architecture), None)
    if architecture_id is None:
        raise GGUFReloadError("llama.cpp's gguf package does not know this GGUF architecture.")
    names = gguf.get_tensor_name_map(architecture_id, blocks)
    tensors = {tensor.name: tensor for tensor in reader.tensors}

    model, tokenizer = load(config_directory, lazy=True)
    parameters = tree_flatten(model.parameters())
    weights, identical, max_difference = [], 0, 0.0
    for name, value in parameters:
        target = names.get_name(name, try_suffixes=(".weight", ".bias"))
        tensor = tensors.get(target) if target else None
        if tensor is None:
            raise GGUFReloadError("The GGUF file has no tensor for a model parameter.")
        if tensor.tensor_type.name not in GGUF_FLOAT_TYPES:
            raise GGUFReloadError("Only 16- and 32-bit GGUF tensors can be reloaded for this check.")
        data = np.asarray(tensor.data)
        if data.size != value.size:
            raise GGUFReloadError("A GGUF tensor has a different size than its model parameter.")
        data = data.reshape(value.shape)
        reference = np.array(value.astype(mx.float32))
        if np.array_equal(data, reference.astype(data.dtype)):
            identical += 1
        max_difference = max(max_difference, float(np.max(np.abs(data.astype(np.float32) - reference))) if data.size else 0.0)
        weights.append((name, mx.array(data).astype(value.dtype)))
    # GGUF-only tensors (for example generated RoPE frequencies) have no model parameter to compare.
    statistics["tensors"] = {
        "status": "measured",
        "compared": len(parameters),
        "identical": identical,
        "maxAbsDifference": max_difference,
    }
    try:
        token_field = _gguf_field(reader, "tokenizer.ggml.tokens")
        gguf_tokens = [bytes(token_field.parts[index]).decode("utf-8", "replace") for index in token_field.data]
        vocabulary = getattr(tokenizer, "_tokenizer", tokenizer).get_vocab()
        by_id = {index: token for token, index in vocabulary.items()}
        statistics["tokenizer"] = {
            "status": "measured",
            "ggufTokens": len(gguf_tokens),
            "vocabularyTokens": len(vocabulary),
            "matching": sum(1 for index, token in enumerate(gguf_tokens) if by_id.get(index) == token),
        }
    except Exception as error:
        statistics["tokenizer"] = {"status": "missing", "reason": f"{type(error).__name__}: the GGUF vocabulary could not be compared."}
    if identical != len(parameters):
        # A tensor the converter rearranged (for example Llama's query/key permutation) or rounded
        # cannot be put back into the MLX model unchanged, so no output is attributed to the GGUF.
        raise GGUFReloadError("The converter changed some tensors; the GGUF cannot be reloaded unchanged for this check.")
    model.load_weights(weights, strict=True)
    mx.eval(model.parameters())
    return model, tokenizer


def _model_value(model_path, adapter_directory, evaluation_directory, method, hyperparameters, max_examples, references=None, after_load=None, loader=None):
    model, tokenizer = loader() if loader is not None else _load_model(model_path, adapter_directory)
    try:
        if after_load is not None:
            after_load(model, tokenizer)
        max_sequence_length = int(hyperparameters["maxSequenceLength"])
        if method == "sft":
            from mlx_lm.lora import CONFIG_DEFAULTS
            from mlx_lm.tuner.datasets import CacheDataset, load_local_dataset

            args = dict(CONFIG_DEFAULTS)
            args["mask_prompt"] = bool(hyperparameters.get("maskPrompt", False))
            # mlx-lm batches tokenized rows; training wraps its splits the same way.
            dataset = CacheDataset(load_local_dataset(Path(evaluation_directory), tokenizer, types.SimpleNamespace(**args))[1])
            if not len(dataset):
                raise ValueError("The selected split could not be tokenized.")
            return _sft_value(model, dataset, max_sequence_length, max_examples)
        if method == "dpo":
            from mlx_lm.tuner.trainer import evaluate
            from orvlet_dpo import iterate_pairs, preference_loss

            np = __import__("numpy")
            np.random.seed(0)
            model.eval()
            value = evaluate(
                model=model,
                dataset=references,
                batch_size=1,
                num_batches=max_examples,
                max_seq_length=max_sequence_length,
                loss=lambda current, tokens, metadata: preference_loss(
                    current, tokens, metadata, float(hyperparameters["dpoBeta"]), str(hyperparameters.get("preferenceObjective", "dpo"))
                ),
                iterate_batches=iterate_pairs,
            )
            return float(value)
        if method == "grpo":
            from orvlet_grpo import prepare_dataset

            # The evaluation directory holds only valid.jsonl; prepare_dataset returns (train, valid, ...).
            _, rows, _, _ = prepare_dataset(evaluation_directory, tokenizer, max_sequence_length)
            chosen = rows[:max_examples]
            if not chosen:
                raise ValueError("The selected split could not be tokenized.")
            return _grpo_value(model, tokenizer, chosen, hyperparameters, len(chosen))
        raise ValueError("The training objective is unsupported.")
    finally:
        del model
        gc.collect()
        try:
            import mlx.core as mx

            mx.clear_cache()
        except Exception:
            pass


def evaluate_training_artifacts(config_path):
    """Measure base, adapter and the reloaded export (MLX Fuse output or 16-bit GGUF) on the same bounded holdout."""
    config = json.loads(Path(config_path).read_text(encoding="utf-8"))
    split_sha256, rows = read_evaluation_rows(
        config["splitPath"], config["splitSHA256"], config["maxExamples"]
    )
    method = config["hyperparameters"].get("method", "sft")
    result = {
        "version": 1,
        "splitSHA256": split_sha256,
        "evaluatedExamples": len(rows),
        "measurements": {
            "baseModel": {"status": "missing", "reason": "Evaluation did not complete."},
            "trainedAdapter": {"status": "missing", "reason": "Evaluation did not complete."},
            "reloadedFusedModel": {"status": "missing", "reason": "Evaluation did not complete."},
        },
    }
    result_path = Path(config["resultPath"])
    evaluation_directory = _write_validation_file(rows, result_path.parent)
    try:
        references = None
        if method == "dpo":
            base_model, tokenizer = _load_model(config["baseModelPath"])
            try:
                from orvlet_dpo import prepare_dataset

                _, references, _, _ = prepare_dataset(
                    evaluation_directory,
                    tokenizer,
                    base_model,
                    int(config["hyperparameters"]["maxSequenceLength"]),
                )
            finally:
                del base_model
                gc.collect()
                try:
                    import mlx.core as mx

                    mx.clear_cache()
                except Exception:
                    pass
        greedy = {}
        greedy_rows = [json.loads(line) for line in rows[:GREEDY_PROMPTS]]

        def recorder(key):
            def record(model, tokenizer):
                try:
                    prompts = [equivalence_prompt(row, tokenizer) for row in greedy_rows]
                    greedy[key] = greedy_outputs(model, tokenizer, prompts)
                except Exception as error:
                    greedy[key] = f"{type(error).__name__}: greedy outputs could not be produced."

            return record

        gguf = config.get("gguf")
        gguf_statistics = {}
        fused_loader = None
        if gguf:
            missing = {"status": "missing", "reason": "The GGUF file could not be reloaded."}
            gguf_statistics.update(tensors=missing, tokenizer=missing)

            def fused_loader():
                return load_gguf_model(gguf["path"], gguf["configDirectory"], gguf["ggufPy"], gguf_statistics)

        for key, model_path, adapter_path in (
            ("baseModel", config["baseModelPath"], None),
            ("trainedAdapter", config["baseModelPath"], config["adapterDirectory"]),
            ("reloadedFusedModel", config["fusedModelPath"], None),
        ):
            try:
                value = _model_value(
                    model_path,
                    adapter_path,
                    evaluation_directory,
                    method,
                    config["hyperparameters"],
                    len(rows),
                    references,
                    recorder(key) if key != "baseModel" else None,
                    fused_loader if key == "reloadedFusedModel" else None,
                )
                if not math.isfinite(value):
                    raise ValueError("The objective produced a non-finite value.")
                result["measurements"][key] = {"status": "measured", "value": value}
            except GGUFReloadError as error:
                result["measurements"][key] = {"status": "missing", "reason": str(error)}
                greedy.setdefault(key, str(error))
            except Exception as error:
                result["measurements"][key] = {
                    "status": "missing",
                    "reason": f"{type(error).__name__}: held-out measurement failed.",
                }
        adapter_outputs, fused_outputs = greedy.get("trainedAdapter"), greedy.get("reloadedFusedModel")
        if isinstance(adapter_outputs, list) and isinstance(fused_outputs, list):
            result["greedyOutputs"] = {
                "status": "measured",
                "maxNewTokens": GREEDY_NEW_TOKENS,
                "trainedAdapter": adapter_outputs,
                "reloadedFusedModel": fused_outputs,
            }
        else:
            reason = next(
                (value for value in (adapter_outputs, fused_outputs) if isinstance(value, str)),
                "The model could not be loaded for the output comparison.",
            )
            result["greedyOutputs"] = {"status": "missing", "reason": reason}
        if gguf:
            result["gguf"] = gguf_statistics
    finally:
        for path in evaluation_directory.iterdir():
            if path.is_file() and not path.is_symlink():
                path.unlink()
        evaluation_directory.rmdir()

    temporary = result_path.with_name(f".{result_path.name}.{uuid.uuid4().hex}.partial")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(result, separators=(",", ":")) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, result_path)
    except Exception:
        temporary.unlink(missing_ok=True)
        raise
    return result
