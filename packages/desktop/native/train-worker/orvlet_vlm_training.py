# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Vision-language LoRA adapter training and independent evaluation (specs/train-vision-language-adapters-row1557.md).

``admit`` is pure CPU/stdlib+PIL code: it decides, before any model weights load, whether a job is a
supported image/text training request. ``train_vlm`` and ``evaluate_vlm`` import MLX lazily.
Nothing here reaches the network; callers force Hugging Face offline mode.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import shutil
import time
from pathlib import Path

PROTOCOL = 1
MANIFEST_NAME = "orvlet_vlm_adapter.json"
ADAPTER_NAME = "adapters.safetensors"
ADAPTER_CONFIG_NAME = "adapter_config.json"

# Model types with an acceptance receipt for adapter training. Inference support is not trainability.
QUALIFIED_ARCHITECTURES = ("qwen3_vl",)
ALLOWED_LICENSES = (
    "CC0-1.0",
    "CC-BY-4.0",
    "CC-BY-SA-4.0",
    "MIT",
    "Apache-2.0",
    "BSD-3-Clause",
    "orvlet-generated-fixture",
)
LANGUAGE_LINEAR_NAMES = ("q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj")
ASSET_FILES = (
    "config.json",
    "generation_config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "vocab.json",
    "merges.txt",
    "added_tokens.json",
    "special_tokens_map.json",
    "preprocessor_config.json",
    "processor_config.json",
    "video_preprocessor_config.json",
    "chat_template.jinja",
    "chat_template.json",
    "model.safetensors.index.json",
)
THRESHOLDS = {
    "imageAccuracyGain": 0.25,
    "counterfactualGap": 0.25,
    "textAccuracyDropMax": 0.10,
    "textNllRiseMax": 0.50,
}
IMAGE_SUFFIXES = (".png", ".jpg", ".jpeg", ".webp", ".bmp")


class Rejection(Exception):
    def __init__(self, rejections):
        super().__init__("; ".join("%s: %s" % (r["code"], r["message"]) for r in rejections))
        self.rejections = rejections


def _reject(code, message):
    return {"code": code, "message": str(message)[:500]}


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def _read_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


# ---------------------------------------------------------------------------------------------
# Admission
# ---------------------------------------------------------------------------------------------

def inspect_model_directory(model_path):
    """Return ``(info, rejections)`` for a model folder without loading weights."""
    rejections = []
    info = {"modelType": None, "files": {}}
    root = Path(model_path)
    config_path = root / "config.json"
    if not root.is_dir():
        return info, [_reject("missing-processor-assets", "Model folder does not exist: config.json is absent.")]
    config = None
    if config_path.is_file():
        try:
            config = _read_json(config_path)
        except (OSError, ValueError):
            rejections.append(_reject("missing-processor-assets", "config.json is not valid JSON."))
    missing = []
    if config is None and not rejections:
        missing.append("config.json")
    if not any((root / name).is_file() for name in ("tokenizer.json", "tokenizer.model", "vocab.json")):
        missing.append("tokenizer.json")
    if not (root / "tokenizer_config.json").is_file():
        missing.append("tokenizer_config.json")
    if not any((root / name).is_file() for name in ("preprocessor_config.json", "processor_config.json")):
        missing.append("preprocessor_config.json")
    has_template = any((root / name).is_file() for name in ("chat_template.jinja", "chat_template.json"))
    if not has_template and (root / "tokenizer_config.json").is_file():
        try:
            has_template = bool(_read_json(root / "tokenizer_config.json").get("chat_template"))
        except (OSError, ValueError):
            has_template = False
    if not has_template:
        missing.append("chat_template")
    if missing:
        rejections.append(_reject("missing-processor-assets", "Missing processor assets: %s." % ", ".join(missing)))
    if isinstance(config, dict):
        info["modelType"] = config.get("model_type") if isinstance(config.get("model_type"), str) else None
        info["config"] = config
        has_vision = isinstance(config.get("vision_config"), dict)
        image_token = config.get("image_token_id", config.get("image_token_index"))
        if not has_vision or not isinstance(image_token, int):
            rejections.append(
                _reject("not-vision-language", "The model has no vision encoder or image token; inference-only or text-only models are not trainable here.")
            )
        elif info["modelType"] not in QUALIFIED_ARCHITECTURES:
            rejections.append(
                _reject(
                    "unsupported-architecture",
                    "Model type %r has no adapter-training qualification (qualified: %s)." % (info["modelType"], ", ".join(QUALIFIED_ARCHITECTURES)),
                )
            )
    return info, rejections


def validate_hyperparameters(hp):
    problems = []
    if not isinstance(hp, dict):
        return [_reject("invalid-hyperparameters", "hyperparameters must be an object.")]

    def number(name, low, high, integer=False):
        value = hp.get(name)
        ok = isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and low <= value <= high
        if ok and integer and int(value) != value:
            ok = False
        if not ok:
            problems.append(_reject("invalid-hyperparameters", "%s must be %s between %s and %s." % (name, "an integer" if integer else "a number", low, high)))

    number("rank", 1, 64, True)
    number("alpha", 0.1, 256)
    number("dropout", 0, 0.5)
    number("learningRate", 1e-7, 1e-2)
    number("iterations", 1, 5000, True)
    number("seed", 0, 2**31 - 1, True)
    number("maxSequenceLength", 64, 4096, True)
    targets = hp.get("targetModules")
    if targets is not None:
        if not isinstance(targets, list) or not targets or not all(isinstance(t, str) for t in targets):
            problems.append(_reject("invalid-hyperparameters", "targetModules must be a non-empty list of names or null."))
        else:
            bad = sorted({t for t in targets if t not in LANGUAGE_LINEAR_NAMES})
            if bad:
                problems.append(
                    _reject(
                        "unsupported-target-module",
                        "Unsupported LoRA targets: %s. Only language-model projections (%s) can be trained; the vision encoder and projector stay frozen."
                        % (", ".join(bad), ", ".join(LANGUAGE_LINEAR_NAMES)),
                    )
                )
    return problems


def _read_records(path, rejections, label, ids):
    if not Path(path).is_file():
        rejections.append(_reject("invalid-dataset", "%s is missing." % label))
        return []
    records = []
    with open(path, "r", encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            if not line.strip():
                continue
            try:
                value = json.loads(line)
            except ValueError:
                rejections.append(_reject("invalid-dataset", "%s line %d is not valid JSON." % (label, number)))
                continue
            if not isinstance(value, dict):
                rejections.append(_reject("invalid-dataset", "%s line %d is not an object." % (label, number)))
                continue
            records.append((number, value))
    if not records:
        rejections.append(_reject("invalid-dataset", "%s has no records." % label))
    return records


def _check_license(record, where, rejections):
    license_value = record.get("license")
    spdx = license_value.get("spdx") if isinstance(license_value, dict) else None
    source = license_value.get("source") if isinstance(license_value, dict) else None
    if not isinstance(spdx, str) or not spdx or not isinstance(source, str) or not source.strip():
        rejections.append(_reject("unlicensed-data", "%s has no license.spdx and license.source." % where))
        return None
    if spdx not in ALLOWED_LICENSES:
        rejections.append(_reject("unlicensed-data", "%s uses license %r, which is not in the allowed set." % (where, spdx[:64])))
        return None
    return spdx


def admit_dataset(dataset_directory):
    """Validate the three splits. Returns ``(summary, rejections)``; images are decoded, not loaded into MLX."""
    from PIL import Image

    root = Path(dataset_directory)
    rejections = []
    summary = {"splits": {}, "licenses": {}, "sha256": None}
    ids = set()
    digest = hashlib.sha256()
    resolved_root = root.resolve()
    # The train split may mix image/text records with text-only replay records (to keep text behavior);
    # at least one image/text record is required. Evaluation splits are pure.
    for split, expected in (("train", ("image-text", "text")), ("eval-image", ("image-text",)), ("eval-text", ("text",))):
        label = "%s.jsonl" % split
        records = _read_records(root / label, rejections, label, ids)
        rows = []
        for number, record in records:
            where = "%s line %d" % (label, number)
            known = {"id", "modality", "image", "prompt", "response", "license"}
            if not isinstance(record.get("id"), str) or not record["id"]:
                rejections.append(_reject("invalid-dataset", "%s needs a string id." % where))
                continue
            if record["id"] in ids:
                rejections.append(_reject("invalid-dataset", "%s repeats id %r (train and evaluation rows must be disjoint)." % (where, record["id"][:64])))
                continue
            ids.add(record["id"])
            if set(record) - known:
                rejections.append(_reject("invalid-dataset", "%s has unknown fields: %s." % (where, ", ".join(sorted(set(record) - known))[:200])))
                continue
            for field in ("prompt", "response"):
                if not isinstance(record.get(field), str) or not record[field].strip():
                    rejections.append(_reject("invalid-dataset", "%s needs a non-empty %s." % (where, field)))
            modality = record.get("modality")
            if modality not in expected:
                if modality in ("video-text", "video"):
                    rejections.append(_reject("unsupported-modality", "%s declares %s; video/text training is not qualified on this route." % (where, modality)))
                elif modality in ("image-text", "text"):
                    rejections.append(_reject("modality-mismatch", "%s declares %s but %s requires %s." % (where, modality, label, " or ".join(expected))))
                else:
                    rejections.append(_reject("unsupported-modality", "%s has unsupported modality %r." % (where, str(modality)[:32])))
                continue
            spdx = _check_license(record, where, rejections)
            if spdx:
                summary["licenses"][spdx] = summary["licenses"].get(spdx, 0) + 1
            image_sha = None
            if modality == "image-text":
                image = record.get("image")
                if not isinstance(image, str) or not image:
                    rejections.append(_reject("modality-mismatch", "%s is an image-text record without an image." % where))
                    continue
                target = (root / image).resolve()
                if resolved_root not in target.parents or target.suffix.lower() not in IMAGE_SUFFIXES:
                    rejections.append(_reject("modality-mismatch", "%s image must be a relative image file inside the dataset folder." % where))
                    continue
                if not target.is_file():
                    rejections.append(_reject("modality-mismatch", "%s image file does not exist." % where))
                    continue
                try:
                    with Image.open(target) as handle:
                        handle.load()
                        if handle.width < 8 or handle.height < 8:
                            raise ValueError("too small")
                except Exception:
                    rejections.append(_reject("modality-mismatch", "%s image cannot be decoded." % where))
                    continue
                image_sha = sha256_file(target)
            elif record.get("image") is not None:
                rejections.append(_reject("modality-mismatch", "%s is a text record that carries an image." % where))
                continue
            if modality == "image-text":
                summary["imageTextTrain" if split == "train" else "imageTextEval"] = summary.get("imageTextTrain" if split == "train" else "imageTextEval", 0) + 1
            rows.append(record)
            digest.update(json.dumps({"split": split, "record": record, "imageSha256": image_sha}, sort_keys=True).encode("utf-8"))
        summary["splits"][split] = len(rows)
    if summary["splits"].get("train") and not summary.get("imageTextTrain"):
        rejections.append(_reject("modality-mismatch", "train.jsonl has no image-text record; text-only data cannot train a vision-language adapter."))
    summary["sha256"] = digest.hexdigest()
    return summary, rejections


def admit(job):
    """Pure admission. Returns ``{"admitted": bool, "rejections": [...], ...identity}``."""
    rejections = []
    if not isinstance(job, dict):
        return {"admitted": False, "rejections": [_reject("invalid-hyperparameters", "job must be an object.")]}
    model_path = job.get("modelPath")
    dataset_directory = job.get("datasetDirectory")
    if not isinstance(model_path, str) or not isinstance(dataset_directory, str):
        return {"admitted": False, "rejections": [_reject("invalid-dataset", "modelPath and datasetDirectory are required.")]}
    info, model_rejections = inspect_model_directory(model_path)
    rejections.extend(model_rejections)
    rejections.extend(validate_hyperparameters(job.get("hyperparameters")))
    dataset, dataset_rejections = admit_dataset(dataset_directory)
    rejections.extend(dataset_rejections)
    result = {
        "admitted": not rejections,
        "rejections": rejections,
        "modelType": info.get("modelType"),
        "dataset": dataset,
    }
    return result


# ---------------------------------------------------------------------------------------------
# MLX runtime
# ---------------------------------------------------------------------------------------------

def install_mlx_compat():
    """Narrow shim: mlx-vlm 0.6.13's Qwen3-VL vision tower passes an mx.array repeat count to mx.repeat."""
    import mlx.core as mx

    if getattr(mx.repeat, "_orvlet_int_repeats", False):
        return
    original = mx.repeat

    def repeat(array, repeats, axis=None, **kwargs):
        if isinstance(repeats, mx.array):
            repeats = int(repeats.item())
        return original(array, repeats, axis, **kwargs)

    repeat._orvlet_int_repeats = True
    repeat._orvlet_original = original
    mx.repeat = repeat


def model_identity(model_path):
    """Per-asset digests of the processor/tokenizer/config files and the weights."""
    root = Path(model_path)
    assets = {}
    for name in ASSET_FILES:
        if (root / name).is_file():
            assets[name] = sha256_file(root / name)
    weights = {}
    for path in sorted(root.glob("*.safetensors")):
        weights[path.name] = {"sha256": sha256_file(path), "bytes": path.stat().st_size}
    processor_files = [n for n in ("preprocessor_config.json", "processor_config.json", "video_preprocessor_config.json", "chat_template.jinja", "chat_template.json", "tokenizer.json", "tokenizer_config.json") if n in assets]
    processor_sha = sha256_bytes(json.dumps({n: assets[n] for n in processor_files}, sort_keys=True).encode("utf-8"))
    return {"assets": assets, "weights": weights, "processorSha256": processor_sha, "processorFiles": processor_files}


def frozen_digest(model):
    """SHA-256 over every tensor outside the language model (vision tower, projector/merger)."""
    import mlx.core as mx
    import numpy as np
    from mlx.utils import tree_flatten

    digest = hashlib.sha256()
    count = 0
    for name, array in sorted(tree_flatten(model.parameters()), key=lambda item: item[0]):
        if name.startswith("language_model."):
            continue
        value = array
        if value.dtype in (mx.bfloat16, mx.float16):
            value = value.astype(mx.float32)
        digest.update(name.encode("utf-8"))
        digest.update(str(array.dtype).encode("utf-8"))
        digest.update(np.ascontiguousarray(np.array(value)).tobytes())
        count += 1
    return digest.hexdigest(), count


def _load_model(model_path):
    from mlx_vlm import load

    return load(model_path)


def _dataset_items(root, split):
    from PIL import Image

    items = []
    with open(Path(root) / ("%s.jsonl" % split), "r", encoding="utf-8") as handle:
        for line in handle:
            if not line.strip():
                continue
            record = json.loads(line)
            item = {
                "id": record["id"],
                "prompt": record["prompt"],
                "response": record["response"],
                "images": [],
            }
            if record.get("image"):
                with Image.open(Path(root) / record["image"]) as handle_image:
                    item["images"] = [handle_image.convert("RGB").copy()]
            items.append(item)
    return items


def _messages(item, with_response):
    messages = [{"role": "user", "content": item["prompt"]}]
    if with_response:
        messages.append({"role": "assistant", "content": item["response"]})
    return messages


def _training_dataset(items, config, processor):
    from mlx_vlm.trainer.datasets import VisionDataset

    rows = [{"images": item["images"], "messages": _messages(item, True)} for item in items]
    return VisionDataset(rows, config, processor, train_on_completions=True)


def normalize_answer(text):
    cleaned = "".join(ch for ch in text.strip().lower() if ch.isalnum() or ch.isspace())
    return " ".join(cleaned.split())


def save_bundle_adapter(model, directory):
    import mlx.core as mx
    from mlx.utils import tree_flatten

    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    weights = dict(tree_flatten(model.trainable_parameters()))
    partial = directory / (".partial-" + ADAPTER_NAME)
    mx.save_safetensors(str(partial), weights)
    os.replace(partial, directory / ADAPTER_NAME)
    config = getattr(model.config, "lora", None)
    if not isinstance(config, dict):
        raise RuntimeError("The model has no LoRA configuration to save.")
    with open(directory / ADAPTER_CONFIG_NAME, "w", encoding="utf-8") as handle:
        json.dump(config, handle, indent=2, sort_keys=True)
    return sorted(weights)


def bundle_digests(directory):
    directory = Path(directory)
    return {
        ADAPTER_NAME: sha256_file(directory / ADAPTER_NAME),
        ADAPTER_CONFIG_NAME: sha256_file(directory / ADAPTER_CONFIG_NAME),
    }


def export_bundle(source, destination):
    """Copy the bundle and verify every digest against the manifest."""
    source = Path(source)
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    for name in (ADAPTER_NAME, ADAPTER_CONFIG_NAME, MANIFEST_NAME):
        shutil.copyfile(source / name, destination / name)
    verify_bundle(destination)
    return bundle_digests(destination)


def verify_bundle(directory):
    directory = Path(directory)
    manifest = _read_json(directory / MANIFEST_NAME)
    actual = bundle_digests(directory)
    for name, expected in manifest.get("bundle", {}).items():
        if actual.get(name) != expected:
            raise ValueError("Adapter bundle file %s does not match its manifest digest." % name)
    if set(actual) != set(manifest.get("bundle", {})):
        raise ValueError("Adapter bundle manifest does not list exactly the bundle files.")
    return manifest


def train_vlm(job, emit, control=None, started=None):
    started = started if started is not None else time.monotonic()
    emit("admission-started")
    result = admit(job)
    if not result["admitted"]:
        emit("rejected", rejections=result["rejections"], modelType=result.get("modelType"))
        raise Rejection(result["rejections"])
    emit("admitted", modelType=result["modelType"], dataset=result["dataset"])

    import numpy as np
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    from mlx.utils import tree_flatten
    from mlx_vlm.trainer.sft_trainer import vision_language_loss_fn
    from mlx_vlm.trainer.utils import find_all_linear_names, get_peft_model

    install_mlx_compat()
    hp = job["hyperparameters"]
    model_path = job["modelPath"]
    dataset_directory = job["datasetDirectory"]
    output = Path(job["adapterDirectory"])
    output.mkdir(parents=True, exist_ok=True)
    mx.random.seed(int(hp["seed"]))
    rng = np.random.RandomState(int(hp["seed"]))

    identity = model_identity(model_path)
    model, processor = _load_model(model_path)
    config = dict(model.config.__dict__)
    linear_names = set(find_all_linear_names(model.language_model))
    targets = hp.get("targetModules") or sorted(linear_names & set(LANGUAGE_LINEAR_NAMES))
    missing = sorted(set(targets) - linear_names)
    if missing or not targets:
        rejection = [_reject("unsupported-target-module", "The loaded language model has no linear layers named: %s." % ", ".join(missing or ["(none)"]))]
        emit("rejected", rejections=rejection, modelType=result["modelType"])
        raise Rejection(rejection)
    digest_before, frozen_tensors = frozen_digest(model)
    model = get_peft_model(model, list(targets), rank=int(hp["rank"]), alpha=float(hp["alpha"]), dropout=float(hp["dropout"]), verbose=False)
    trainable = dict(tree_flatten(model.trainable_parameters()))
    if not trainable or any(not name.startswith("language_model.") or "lora_" not in name for name in trainable):
        raise RuntimeError("Trainable parameters outside the language-model LoRA matrices were found.")
    if digest_before != frozen_digest(model)[0]:
        raise RuntimeError("Installing adapters changed the frozen vision weights.")

    items = _dataset_items(dataset_directory, "train")
    replay_mode = job.get("replayResponses", "reference")
    if replay_mode not in ("reference", "base-model"):
        raise ValueError("replayResponses must be 'reference' or 'base-model'.")
    replay_responses = None
    if replay_mode == "base-model":
        # Text replay rows keep the base model's own greedy answers, so replay anchors existing
        # behavior instead of injecting reference facts that leak into held-out text prompts.
        # Generation happens before the model is changed; adapters are still disabled here only
        # because LoRA B matrices start at zero, so the output equals the base model's.
        replay_responses = {}
        for item in items:
            if not item["images"]:
                replay_responses[item["id"]] = _generate(model, processor, item, None, 16)
                item["response"] = replay_responses[item["id"]] or item["response"]
    dataset = _training_dataset(items, config, processor)
    batches = [dataset[i] for i in range(len(dataset))]
    max_length = int(hp["maxSequenceLength"])
    for index, batch in enumerate(batches):
        if batch["input_ids"].shape[-1] > max_length:
            raise ValueError("Training record %s has %d tokens, above maxSequenceLength %d." % (items[index]["id"], batch["input_ids"].shape[-1], max_length))
    emit("dataset", trainExamples=len(batches), longestExampleTokens=max(int(b["input_ids"].shape[-1]) for b in batches),
         trainableParameters=sum(int(v.size) for v in trainable.values()), frozenTensors=frozen_tensors)

    loss_and_grad = nn.value_and_grad(model, lambda m, b: vision_language_loss_fn(m, b, train_on_completions=True))
    optimizer = optim.Adam(learning_rate=float(hp["learningRate"]))
    total = int(hp["iterations"])
    order = []
    losses = []
    interrupted = None
    completed = 0
    for iteration in range(1, total + 1):
        if not order:
            order = list(rng.permutation(len(batches)))
        batch = batches[order.pop()]
        loss, grads = loss_and_grad(model, batch)
        grads, _ = optim.clip_grad_norm(grads, 1.0)
        optimizer.update(model, grads)
        mx.eval(model.parameters(), optimizer.state, loss)
        value = float(loss.item())
        losses.append(value)
        completed = iteration
        emit("progress", iteration=iteration, iterations=total, trainLoss=value if math.isfinite(value) else None,
             peakMemoryBytes=int(mx.get_peak_memory()), elapsedSeconds=round(time.monotonic() - started, 3))
        if control is not None and control.request is not None:
            interrupted = control.request
            break
    if not all(math.isfinite(v) for v in losses):
        raise RuntimeError("Training produced a non-finite loss.")

    digest_after, _ = frozen_digest(model)
    if digest_after != digest_before:
        raise RuntimeError("The frozen vision encoder changed during training.")
    names = save_bundle_adapter(model, output)
    manifest = {
        "protocol": PROTOCOL,
        "kind": "orvlet-vlm-lora-adapter",
        "modelPathName": Path(model_path).name,
        "modelType": result["modelType"],
        "baseIdentity": identity,
        "frozenVisionDigest": digest_before,
        "frozenTensorCount": frozen_tensors,
        "targets": list(targets),
        "rank": int(hp["rank"]),
        "alpha": float(hp["alpha"]),
        "dropout": float(hp["dropout"]),
        "trainableTensors": len(names),
        "dataset": {"sha256": result["dataset"]["sha256"], "splits": result["dataset"]["splits"], "licenses": result["dataset"]["licenses"]},
        "hyperparameters": {k: hp[k] for k in sorted(hp)},
        "completedIterations": completed,
        "requestedIterations": total,
        "stopped": interrupted,
        "replayResponses": replay_mode,
        "replayResponsesSha256": sha256_bytes(json.dumps(replay_responses, sort_keys=True).encode("utf-8")) if replay_responses is not None else None,
        "firstLoss": losses[0] if losses else None,
        "lastLoss": losses[-1] if losses else None,
        "bundle": bundle_digests(output),
        "packages": {name: _version(name) for name in ("mlx", "mlx-vlm", "mlx-lm", "transformers")},
    }
    with open(output / MANIFEST_NAME, "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, indent=2, sort_keys=True)
    exported = None
    if job.get("exportDirectory"):
        exported = export_bundle(output, job["exportDirectory"])
    emit("completed", adapterDirectory=str(output), exportDirectory=job.get("exportDirectory"), iterations=completed,
         firstLoss=manifest["firstLoss"], lastLoss=manifest["lastLoss"], frozenVisionDigest=digest_before,
         exported=exported, stopped=interrupted)
    return manifest


def _version(name):
    try:
        from importlib.metadata import version

        return version(name)
    except Exception:
        return None


def _generate(model, processor, item, image, max_new_tokens):
    from mlx_vlm import generate
    from mlx_vlm.prompt_utils import apply_chat_template

    prompt = apply_chat_template(processor, model.config, _messages(item, False), num_images=1 if image is not None else 0)
    result = generate(model, processor, prompt, [image] if image is not None else None, max_tokens=max_new_tokens, temperature=0.0, verbose=False)
    return (result.text if hasattr(result, "text") else str(result)).strip()


def _nll(model, processor, item, config):
    import mlx.core as mx
    from mlx_vlm.trainer.sft_trainer import vision_language_loss_fn

    dataset = _training_dataset([item], config, processor)
    value = vision_language_loss_fn(model, dataset[0], train_on_completions=True)
    mx.eval(value)
    return float(value.item())


def measure(model, processor, root, max_new_tokens):
    config = dict(model.config.__dict__)
    image_items = _dataset_items(root, "eval-image")
    text_items = _dataset_items(root, "eval-text")
    rows = []
    for index, item in enumerate(image_items):
        image = item["images"][0]
        control_item = next((image_items[(index + step) % len(image_items)] for step in range(1, len(image_items))
                             if normalize_answer(image_items[(index + step) % len(image_items)]["response"]) != normalize_answer(item["response"])), None)
        answer = _generate(model, processor, item, image, max_new_tokens)
        control = _generate(model, processor, item, control_item["images"][0], max_new_tokens) if control_item else None
        rows.append({
            "id": item["id"], "expected": item["response"], "answer": answer,
            "correct": normalize_answer(answer) == normalize_answer(item["response"]),
            "controlImageId": control_item["id"] if control_item else None, "controlAnswer": control,
            "controlMatchesExpected": (normalize_answer(control) == normalize_answer(item["response"])) if control is not None else None,
        })
    text_rows = []
    for item in text_items:
        answer = _generate(model, processor, item, None, max_new_tokens)
        text_rows.append({"id": item["id"], "expected": item["response"], "answer": answer,
                          "correct": normalize_answer(answer) == normalize_answer(item["response"]),
                          "nll": _nll(model, processor, item, config)})
    n = len(rows)
    controls = [r for r in rows if r["controlMatchesExpected"] is not None]
    summary = {
        "imageExamples": n,
        "imageCorrect": sum(1 for r in rows if r["correct"]),
        "imageAccuracy": (sum(1 for r in rows if r["correct"]) / n) if n else None,
        "controlExamples": len(controls),
        "controlCorrect": sum(1 for r in controls if r["controlMatchesExpected"]),
        "controlAccuracy": (sum(1 for r in controls if r["controlMatchesExpected"]) / len(controls)) if controls else None,
        "textExamples": len(text_rows),
        "textCorrect": sum(1 for r in text_rows if r["correct"]),
        "textAccuracy": (sum(1 for r in text_rows if r["correct"]) / len(text_rows)) if text_rows else None,
        "textMeanNll": (sum(r["nll"] for r in text_rows) / len(text_rows)) if text_rows else None,
    }
    return summary, rows, text_rows


def evaluate_vlm(config_path, emit):
    spec = _read_json(config_path)
    model_path = spec["modelPath"]
    bundle = Path(spec["adapterDirectory"])
    dataset_directory = spec["datasetDirectory"]
    max_new_tokens = int(spec.get("maxNewTokens", 8))
    emit("evaluation-started")
    manifest = verify_bundle(bundle)
    identity = model_identity(model_path)
    problems = []
    if identity["processorSha256"] != manifest["baseIdentity"]["processorSha256"]:
        problems.append("processor assets differ from the adapter's base model")
    if identity["weights"] != manifest["baseIdentity"]["weights"]:
        problems.append("base weights differ from the adapter's base model")
    if problems:
        emit("rejected", rejections=[_reject("identity-mismatch", "; ".join(problems))])
        raise Rejection([_reject("identity-mismatch", "; ".join(problems))])
    # Held-out rows must not overlap the training manifest's dataset digest inputs.
    summary_dataset, dataset_rejections = admit_dataset(dataset_directory)
    if dataset_rejections:
        emit("rejected", rejections=dataset_rejections)
        raise Rejection(dataset_rejections)

    import mlx.core as mx
    from mlx.utils import tree_flatten
    from mlx_vlm.trainer.utils import apply_lora_layers

    install_mlx_compat()
    model, processor = _load_model(model_path)
    base_digest, _ = frozen_digest(model)
    if base_digest != manifest["frozenVisionDigest"]:
        raise Rejection([_reject("identity-mismatch", "The loaded vision encoder does not match the adapter's frozen digest.")])
    started = time.monotonic()
    base_summary, base_rows, base_text = measure(model, processor, dataset_directory, max_new_tokens)
    emit("measured", which="base", summary=base_summary, seconds=round(time.monotonic() - started, 3))

    del model
    model, processor = _load_model(model_path)
    model = apply_lora_layers(model, str(bundle))
    saved = mx.load(str(bundle / ADAPTER_NAME))
    loaded = dict(tree_flatten(model.parameters()))
    absent = [name for name in saved if name not in loaded]
    different = [name for name in saved if name in loaded and not bool(mx.array_equal(loaded[name], saved[name]).item())]
    if absent or different:
        raise RuntimeError("Reloaded adapter does not match its file: %d missing, %d different tensors." % (len(absent), len(different)))
    adapted_digest, _ = frozen_digest(model)
    if adapted_digest != manifest["frozenVisionDigest"]:
        raise RuntimeError("The reloaded model's vision encoder differs from the frozen digest.")
    started = time.monotonic()
    adapter_summary, adapter_rows, adapter_text = measure(model, processor, dataset_directory, max_new_tokens)
    emit("measured", which="adapter", summary=adapter_summary, seconds=round(time.monotonic() - started, 3))

    gain = (adapter_summary["imageAccuracy"] or 0) - (base_summary["imageAccuracy"] or 0)
    gap = (adapter_summary["imageAccuracy"] or 0) - (adapter_summary["controlAccuracy"] or 0)
    text_drop = (base_summary["textAccuracy"] or 0) - (adapter_summary["textAccuracy"] or 0)
    nll_rise = (adapter_summary["textMeanNll"] or 0) - (base_summary["textMeanNll"] or 0)
    checks = {
        "imageAccuracyGain": gain >= THRESHOLDS["imageAccuracyGain"],
        "counterfactualGap": gap >= THRESHOLDS["counterfactualGap"],
        "textAccuracyDrop": text_drop <= THRESHOLDS["textAccuracyDropMax"],
        "textNllRise": nll_rise <= THRESHOLDS["textNllRiseMax"],
    }
    report = {
        "protocol": PROTOCOL,
        "modelType": manifest["modelType"],
        "adapterSha256": manifest["bundle"][ADAPTER_NAME],
        "frozenVisionDigest": manifest["frozenVisionDigest"],
        "processorSha256": identity["processorSha256"],
        "evaluationDatasetSha256": summary_dataset["sha256"],
        "thresholds": THRESHOLDS,
        "base": base_summary,
        "adapter": adapter_summary,
        "deltas": {"imageAccuracyGain": gain, "counterfactualGap": gap, "textAccuracyDrop": text_drop, "textNllRise": nll_rise},
        "checks": checks,
        "training": {"completedIterations": manifest["completedIterations"], "requestedIterations": manifest["requestedIterations"]},
        "passed": all(checks.values()) and manifest["completedIterations"] == manifest["requestedIterations"],
        "rows": {"baseImage": base_rows, "adapterImage": adapter_rows, "baseText": base_text, "adapterText": adapter_text},
        "reload": {"adapterTensorsCompared": len(saved), "visionDigestEqual": True},
    }
    if spec.get("reportPath"):
        with open(spec["reportPath"], "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2, sort_keys=True)
    emit("completed", passed=report["passed"], deltas=report["deltas"], checks=checks)
    return report
