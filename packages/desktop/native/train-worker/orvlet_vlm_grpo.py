# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""GRPO for vision-language models (specs/train-vlm-grpo-row-1635.md).

Reuses the text GRPO pieces in ``orvlet_grpo`` (exact-match reward, group-relative advantages,
the clipped objective with the nonnegative KL estimator) and the row 1557 vision-language pieces in
``orvlet_vlm_training`` (model inspection, licence and image checks, frozen-vision digest, adapter
bundle with manifest and digests). Admission is pure CPU code; MLX and mlx-vlm import lazily.
Nothing here reaches the network; the caller forces Hugging Face offline mode. Prompts, answers and
images never leave the job directory; events carry aggregates only.
"""

from __future__ import annotations

import hashlib
import json
import math
import time
from pathlib import Path

import orvlet_grpo as grpo
import orvlet_vlm_rewards as vlm_rewards
import orvlet_vlm_training as vlm

PROTOCOL = 1
MANIFEST_KIND = "orvlet-vlm-grpo-adapter"
# Model types with a real GRPO acceptance receipt on this route. Inference and SFT support are not
# GRPO qualification.
QUALIFIED_GRPO_ARCHITECTURES = ("smolvlm",)
# Pre-registered pass rule (fixed before any measured run, never tuned after looking at results).
THRESHOLDS = {
    # Held-out greedy exact-match reward must rise by at least this much over the base model.
    "heldOutRewardGain": 0.10,
    # The reloaded adapter must answer this share of held-out image questions in chat at least as
    # well as the base model did (no regression beyond the gain check above is allowed to hide).
    "chatAnswerRequired": True,
}

DEFAULT_HYPERPARAMETERS = {
    "rank": 8,
    "alpha": 16,
    "dropout": 0.0,
    "learningRate": 2e-5,
    "iterations": 30,
    "seed": 1635,
    "maxSequenceLength": 2048,
    "maxNewTokens": 12,
    "batchSize": 2,
    "groupSize": 4,
    "temperature": 1.0,
    "clipEpsilon": 0.2,
    "klCoefficient": 0.04,
    "epochs": 1,
    "targetModules": None,
}


def validate_grpo_hyperparameters(hp):
    problems = vlm.validate_hyperparameters(hp)
    if not isinstance(hp, dict):
        return problems

    def number(name, low, high, integer=False):
        value = hp.get(name)
        ok = isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and low <= value <= high
        if ok and integer and int(value) != value:
            ok = False
        if not ok:
            problems.append(vlm._reject(
                "invalid-hyperparameters",
                "%s must be %s between %s and %s." % (name, "an integer" if integer else "a number", low, high),
            ))

    number("maxNewTokens", 1, 64, True)
    number("batchSize", 1, 8, True)
    number("groupSize", 2, 8, True)
    number("temperature", 0.1, 2.0)
    number("clipEpsilon", 0.05, 0.4)
    number("klCoefficient", 0, 1)
    number("epochs", 1, 4, True)
    return problems


def inspect_grpo_model(model_path):
    info, rejections = vlm.inspect_model_directory(model_path)
    # Row 1557 qualifies architectures for SFT; GRPO keeps its own list. Re-judge the architecture.
    rejections = [r for r in rejections if r["code"] != "unsupported-architecture"]
    model_type = info.get("modelType")
    is_vision = not any(r["code"] == "not-vision-language" for r in rejections)
    if is_vision and info.get("config") is not None and model_type not in QUALIFIED_GRPO_ARCHITECTURES:
        rejections.append(vlm._reject(
            "unsupported-architecture",
            "Model type %r has no GRPO qualification (qualified: %s)." % (model_type, ", ".join(QUALIFIED_GRPO_ARCHITECTURES)),
        ))
    return info, rejections


MAX_IMAGES = 4


def admit_grpo_dataset(dataset_directory, reward_script=None):
    """``train.jsonl`` and ``eval.jsonl``: image questions with verifiable answers, disjoint ids.

    A record names one image (``image``) or one to four (``images``) and may carry a ``reward``
    (exact answer, regex, JSON check or the job's reward script; orvlet_vlm_rewards)."""
    from PIL import Image

    root = Path(dataset_directory)
    resolved_root = root.resolve()
    rejections = []
    summary = {"splits": {}, "licenses": {}, "sha256": None, "rewardKinds": {}, "imagesPerRecord": {}, "rewardScriptSha256": None}
    ids = set()
    digest = hashlib.sha256()
    if reward_script:
        try:
            script = vlm_rewards.check_script_path(root, reward_script)
            summary["rewardScriptSha256"] = vlm_rewards.script_sha256(script)
            digest.update(json.dumps({"rewardScript": reward_script, "sha256": summary["rewardScriptSha256"]}, sort_keys=True).encode("utf-8"))
        except ValueError as error:
            rejections.append(vlm._reject("invalid-dataset", str(error)))
            reward_script = None
    for split in ("train", "eval"):
        label = "%s.jsonl" % split
        records = vlm._read_records(root / label, rejections, label, ids)
        kept = 0
        for number, record in records:
            where = "%s line %d" % (label, number)
            known = {"id", "modality", "image", "images", "prompt", "answer", "license", "reward"}
            if not isinstance(record.get("id"), str) or not record["id"]:
                rejections.append(vlm._reject("invalid-dataset", "%s needs a string id." % where))
                continue
            if record["id"] in ids:
                rejections.append(vlm._reject("invalid-dataset", "%s repeats id %r (train and evaluation rows must be disjoint)." % (where, record["id"][:64])))
                continue
            ids.add(record["id"])
            if set(record) - known:
                rejections.append(vlm._reject("invalid-dataset", "%s has unknown fields: %s." % (where, ", ".join(sorted(set(record) - known))[:200])))
                continue
            if not isinstance(record.get("prompt"), str) or not record["prompt"].strip():
                rejections.append(vlm._reject("invalid-dataset", "%s needs a non-empty prompt." % where))
                continue
            if not isinstance(record.get("answer"), str) or not grpo.normalize_answer(record["answer"]):
                rejections.append(vlm._reject("invalid-dataset", "%s needs a verifiable non-empty answer." % where))
                continue
            modality = record.get("modality")
            if modality != "image-text":
                code = "unsupported-modality" if modality not in ("text",) else "modality-mismatch"
                rejections.append(vlm._reject(code, "%s declares %r; GRPO for vision-language models needs image-text records." % (where, str(modality)[:32])))
                continue
            spdx = vlm._check_license(record, where, rejections)
            if spdx:
                summary["licenses"][spdx] = summary["licenses"].get(spdx, 0) + 1
            if "image" in record and "images" in record:
                rejections.append(vlm._reject("invalid-dataset", "%s names both image and images; use one." % where))
                continue
            images = record.get("images") if "images" in record else [record.get("image")]
            if not isinstance(images, list) or not 1 <= len(images) <= MAX_IMAGES:
                rejections.append(vlm._reject("modality-mismatch", "%s needs one to %d images." % (where, MAX_IMAGES)))
                continue
            problem = None
            image_digests = []
            for image in images:
                if not isinstance(image, str) or not image:
                    problem = "%s is an image-text record without an image." % where
                    break
                target = (root / image).resolve()
                if resolved_root not in target.parents or target.suffix.lower() not in vlm.IMAGE_SUFFIXES:
                    problem = "%s image must be a relative image file inside the dataset folder." % where
                    break
                if not target.is_file():
                    problem = "%s image file does not exist." % where
                    break
                try:
                    with Image.open(target) as handle:
                        handle.load()
                        if handle.width < 8 or handle.height < 8:
                            raise ValueError("too small")
                except Exception:
                    problem = "%s image cannot be decoded." % where
                    break
                image_digests.append(vlm.sha256_file(target))
            if problem:
                rejections.append(vlm._reject("modality-mismatch", problem))
                continue
            reward_problem = vlm_rewards.check_reward(record, bool(reward_script))
            if reward_problem:
                rejections.append(vlm._reject("invalid-dataset", "%s %s" % (where, reward_problem)))
                continue
            kind = vlm_rewards.reward_spec(record)["type"]
            summary["rewardKinds"][kind] = summary["rewardKinds"].get(kind, 0) + 1
            count = str(len(images))
            summary["imagesPerRecord"][count] = summary["imagesPerRecord"].get(count, 0) + 1
            # A one-image record keeps its earlier digest form, so existing receipts stay comparable.
            entry = {"split": split, "record": record, "imageSha256": image_digests[0]} if "images" not in record else {"split": split, "record": record, "imageSha256s": image_digests}
            digest.update(json.dumps(entry, sort_keys=True).encode("utf-8"))
            kept += 1
        summary["splits"][split] = kept
    summary["sha256"] = digest.hexdigest()
    return summary, rejections


def admit(job):
    if not isinstance(job, dict):
        return {"admitted": False, "rejections": [vlm._reject("invalid-hyperparameters", "job must be an object.")]}
    model_path = job.get("modelPath")
    dataset_directory = job.get("datasetDirectory")
    if not isinstance(model_path, str) or not isinstance(dataset_directory, str):
        return {"admitted": False, "rejections": [vlm._reject("invalid-dataset", "modelPath and datasetDirectory are required.")]}
    rejections = []
    info, model_rejections = inspect_grpo_model(model_path)
    rejections.extend(model_rejections)
    hp = job.get("hyperparameters")
    rejections.extend(validate_grpo_hyperparameters(hp))
    reward_script = job.get("rewardScript")
    if reward_script is not None and not isinstance(reward_script, str):
        rejections.append(vlm._reject("invalid-dataset", "rewardScript must be a file name."))
        reward_script = None
    dataset, dataset_rejections = admit_grpo_dataset(dataset_directory, reward_script)
    rejections.extend(dataset_rejections)
    if isinstance(hp, dict) and isinstance(hp.get("batchSize"), int) and dataset["splits"].get("train", 0) and dataset["splits"]["train"] < hp["batchSize"]:
        rejections.append(vlm._reject("invalid-dataset", "train.jsonl needs at least one full batch of image questions."))
    return {"admitted": not rejections, "rejections": rejections, "modelType": info.get("modelType"), "dataset": dataset}


# ---------------------------------------------------------------------------------------------
# MLX runtime
# ---------------------------------------------------------------------------------------------

def install_smolvlm_image_processor_compat():
    """Narrow shim: transformers 5 resolves SmolVLM's image processor to a torchvision class first.

    Without torchvision the automatic lookup fails even though the pure-PIL ``SmolVLMImageProcessorPil``
    is importable. Only for that exact failure, the shim loads the PIL processor from the same folder
    with the same arguments; it never changes values and leaves every other model untouched.
    """
    from transformers.models.auto.image_processing_auto import AutoImageProcessor

    current = AutoImageProcessor.from_pretrained
    if getattr(current, "_orvlet_smolvlm_pil", False):
        return
    original = current.__func__ if hasattr(current, "__func__") else current

    def from_pretrained(cls, pretrained_model_name_or_path, *args, **kwargs):
        try:
            return original(cls, pretrained_model_name_or_path, *args, **kwargs)
        except ValueError as error:
            if "SmolVLMImageProcessorPil" not in str(error):
                raise
            from transformers.models.smolvlm.image_processing_pil_smolvlm import SmolVLMImageProcessorPil

            kwargs.pop("use_fast", None)
            return SmolVLMImageProcessorPil.from_pretrained(pretrained_model_name_or_path, *args, **kwargs)

    from_pretrained._orvlet_smolvlm_pil = True
    AutoImageProcessor.from_pretrained = classmethod(from_pretrained)
    # Without torch, ``transformers.AutoImageProcessor`` at the package top level is a placeholder that
    # refuses every use; mlx-vlm's own SmolVLM processor imports it from there. Point that name at the
    # real auto class (patched above) so mlx-vlm's processor builds instead of falling back.
    import transformers

    try:
        transformers.AutoImageProcessor.from_pretrained  # noqa: B018
    except ImportError:
        transformers.AutoImageProcessor = AutoImageProcessor


def _load_model(model_path):
    install_smolvlm_image_processor_compat()
    model, processor = vlm._load_model(model_path)
    image_processor = getattr(processor, "image_processor", None)
    if getattr(model.config, "model_type", None) == "smolvlm" and image_processor is not None:
        # The PIL image processor returns no row/column layout, so mlx-vlm's processor would expand the
        # prompt for one tile while the pixels hold every split tile (17 for a 512px image), and the
        # model would see only part of the image. One whole-image tile keeps text and pixels consistent.
        image_processor.do_image_splitting = False
    return model, processor


def _image_token_check(model, processor, prompt_ids, pixel_values):
    """Refuse a prompt whose image placeholder count does not match the pixel tiles it carries."""
    token = getattr(model.config, "image_token_index", None)
    if token is None:
        token = getattr(model.config, "image_token_id", None)
    per_tile = getattr(processor, "image_seq_len", None)
    if token is None or per_tile is None or pixel_values is None or len(pixel_values.shape) != 5:
        return
    tiles = int(pixel_values.shape[1])
    placeholders = sum(1 for value in prompt_ids if value == int(token))
    if placeholders != tiles * int(per_tile):
        raise RuntimeError("The prompt has %d image tokens for %d image tiles of %d tokens; the processor output is inconsistent."
                           % (placeholders, tiles, int(per_tile)))


def _load_items(root, split):
    from PIL import Image

    items = []
    with open(Path(root) / ("%s.jsonl" % split), "r", encoding="utf-8") as handle:
        for line in handle:
            if not line.strip():
                continue
            record = json.loads(line)
            loaded = []
            for name in record["images"] if "images" in record else [record["image"]]:
                with Image.open(Path(root) / name) as image:
                    loaded.append(image.convert("RGB").copy())
            items.append({"id": record["id"], "prompt": record["prompt"], "answer": record["answer"],
                          "images": loaded, "reward": record.get("reward") or {"type": "exact"}})
    return items


def _tokenizer(processor):
    return processor.tokenizer if hasattr(processor, "tokenizer") else processor


def _stop_ids(model, processor):
    tokenizer = _tokenizer(processor)
    ids = set()
    if tokenizer.eos_token_id is not None:
        ids.add(int(tokenizer.eos_token_id))
    configured = getattr(model.config, "eos_token_id", None)
    for value in configured if isinstance(configured, (list, tuple)) else [configured]:
        if isinstance(value, int):
            ids.add(value)
    for token in ("<end_of_utterance>", "<|im_end|>", "<|endoftext|>"):
        try:
            value = tokenizer.convert_tokens_to_ids(token)
        except Exception:
            value = None
        if isinstance(value, int) and value >= 0 and value != getattr(tokenizer, "unk_token_id", None):
            ids.add(value)
    if not ids:
        raise ValueError("GRPO requires a tokenizer with an end-of-sequence token.")
    return ids


def prepare_prompt(model, processor, item):
    """Chat-templated prompt ids with the image's pixel inputs, as the chat route renders them."""
    from mlx_vlm.prompt_utils import apply_chat_template
    from mlx_vlm.utils import prepare_inputs

    config = model.config
    prompt = apply_chat_template(processor, config, [{"role": "user", "content": item["prompt"]}], num_images=len(item["images"]))
    image_token_index = getattr(config, "image_token_index", None)
    if image_token_index is None:
        image_token_index = getattr(config, "image_token_id", None)
    inputs = prepare_inputs(processor, images=list(item["images"]), prompts=[prompt], image_token_index=image_token_index)
    prompt_ids = [int(token) for token in inputs["input_ids"][0].tolist()]
    extra = {k: v for k, v in inputs.items() if k not in ("input_ids", "pixel_values", "attention_mask")}
    _image_token_check(model, processor, prompt_ids, inputs.get("pixel_values"))
    return {"ids": prompt_ids, "pixelValues": inputs.get("pixel_values"), "extra": extra}


def sample_response(model, processor, prepared, max_new_tokens, temperature, stop_ids):
    """One sampled (or greedy at temperature 0) answer: its action token ids and decoded text."""
    import mlx.core as mx
    from mlx_vlm.generate.ar import generate_step

    ids = mx.array([prepared["ids"]])
    mask = mx.ones_like(ids)
    actions = []
    for token, _ in generate_step(ids, model, prepared["pixelValues"], mask, max_tokens=max_new_tokens,
                                  temperature=float(temperature), **prepared["extra"]):
        token_id = int(token.item()) if hasattr(token, "item") else int(token)
        actions.append(token_id)
        if token_id in stop_ids:
            break
    if not actions:
        raise ValueError("GRPO generation produced no response token.")
    text_ids = actions[:-1] if actions[-1] in stop_ids else actions
    return actions, _tokenizer(processor).decode(text_ids, skip_special_tokens=True).strip()


def action_log_probabilities(model, prepared, actions, temperature):
    """Teacher-forced log-probabilities of the sampled actions under the model (image included)."""
    import mlx.core as mx

    sequence = prepared["ids"] + list(actions)
    tokens = mx.array([sequence])
    inputs = tokens[:, :-1]
    # One unpadded sequence: no attention mask is needed (Idefics3-style models take `cache` third).
    output = model(inputs, prepared["pixelValues"], **prepared["extra"])
    logits = (output.logits if hasattr(output, "logits") else output).astype(mx.float32) / float(temperature)
    logits = logits[:, -inputs.shape[1]:, :]
    log_probabilities = grpo.log_softmax(logits)
    selected = mx.take_along_axis(log_probabilities, tokens[:, 1:, None], axis=-1).squeeze(-1)
    start = len(prepared["ids"]) - 1
    return selected[:, start:]


def _lora_modules(model):
    found = []
    for _, module in model.named_modules():
        try:
            weights = module["lora_b"]
        except (KeyError, TypeError):
            continue
        found.append((module, weights))
    if not found:
        raise ValueError("GRPO could not identify the LoRA layers for the frozen reference policy.")
    return found


def reference_log_probabilities(model, prepared, actions, temperature):
    """The frozen base policy: the same model with every LoRA update zeroed, then restored."""
    import mlx.core as mx

    modules = _lora_modules(model)
    for module, weights in modules:
        module["lora_b"] = mx.zeros_like(weights)
    try:
        scores = action_log_probabilities(model, prepared, actions, temperature)
        mx.eval(scores)
        return scores
    finally:
        for module, weights in modules:
            module["lora_b"] = weights


def held_out_reward(model, processor, items, max_new_tokens, stop_ids, scorer):
    """Greedy verifiable reward on held-out image questions, with raw rows for the report."""
    rows = []
    for item in items:
        prepared = prepare_prompt(model, processor, item)
        _, answer = sample_response(model, processor, prepared, max_new_tokens, 0.0, stop_ids)
        rows.append({"id": item["id"], "expected": item["answer"], "answer": answer,
                     "rewardType": item["reward"]["type"], "images": len(item["images"]),
                     "reward": scorer.score(item, answer)})
    total = sum(row["reward"] for row in rows)
    return {"examples": len(rows), "rewardSum": total, "meanReward": (total / len(rows)) if rows else None}, rows


def train_vlm_grpo(job, emit, control=None, started=None):
    started = started if started is not None else time.monotonic()
    emit("admission-started")
    result = admit(job)
    if not result["admitted"]:
        emit("rejected", rejections=result["rejections"], modelType=result.get("modelType"))
        raise vlm.Rejection(result["rejections"])
    emit("admitted", modelType=result["modelType"], dataset=result["dataset"])

    import numpy as np
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    from mlx.utils import tree_flatten, tree_map
    from mlx_vlm.trainer.utils import find_all_linear_names, get_peft_model

    vlm.install_mlx_compat()
    hp = dict(DEFAULT_HYPERPARAMETERS)
    hp.update(job["hyperparameters"])
    model_path = job["modelPath"]
    dataset_directory = job["datasetDirectory"]
    output = Path(job["adapterDirectory"])
    output.mkdir(parents=True, exist_ok=True)
    seed = int(hp["seed"])
    mx.random.seed(seed)

    identity = vlm.model_identity(model_path)
    scorer = vlm_rewards.RewardScorer(dataset_directory, job.get("rewardScript"))
    model, processor = _load_model(model_path)
    stop_ids = _stop_ids(model, processor)
    linear_names = set(find_all_linear_names(model.language_model))
    targets = hp.get("targetModules") or sorted(linear_names & set(vlm.LANGUAGE_LINEAR_NAMES))
    missing = sorted(set(targets) - linear_names)
    if missing or not targets:
        rejection = [vlm._reject("unsupported-target-module", "The loaded language model has no linear layers named: %s." % ", ".join(missing or ["(none)"]))]
        emit("rejected", rejections=rejection, modelType=result["modelType"])
        raise vlm.Rejection(rejection)
    digest_before, frozen_tensors = vlm.frozen_digest(model)
    model = get_peft_model(model, list(targets), rank=int(hp["rank"]), alpha=float(hp["alpha"]), dropout=float(hp["dropout"]), verbose=False)
    trainable = dict(tree_flatten(model.trainable_parameters()))
    if not trainable or any(not name.startswith("language_model.") or "lora_" not in name for name in trainable):
        raise RuntimeError("Trainable parameters outside the language-model LoRA matrices were found.")
    model.eval()

    train_items = _load_items(dataset_directory, "train")
    prepared = {item["id"]: prepare_prompt(model, processor, item) for item in train_items}
    max_length = int(hp["maxSequenceLength"])
    longest = max(len(p["ids"]) for p in prepared.values())
    if longest + int(hp["maxNewTokens"]) > max_length:
        raise ValueError("A training prompt has %d tokens; with maxNewTokens it exceeds maxSequenceLength %d." % (longest, max_length))
    emit("dataset", trainExamples=len(train_items), longestPromptTokens=longest,
         trainableParameters=sum(int(v.size) for v in trainable.values()), frozenTensors=frozen_tensors)

    temperature = float(hp["temperature"])
    clip_epsilon = float(hp["clipEpsilon"])
    kl_coefficient = float(hp["klCoefficient"])
    group_size = int(hp["groupSize"])
    batch_size = int(hp["batchSize"])
    max_new_tokens = int(hp["maxNewTokens"])

    def response_loss(current_model, prep, actions, old_logps, reference_logps, advantage):
        policy = action_log_probabilities(current_model, prep, actions, temperature)
        mask = mx.ones(policy.shape, dtype=mx.bool_)
        return grpo.grpo_objective(policy, old_logps, reference_logps, mask, [advantage], clip_epsilon, kl_coefficient)

    loss_and_grad = nn.value_and_grad(model, response_loss)
    optimizer = optim.Adam(learning_rate=float(hp["learningRate"]))
    total = int(hp["iterations"])
    rewards_log, losses = [], []
    updates = 0
    skipped = 0
    completed = 0
    interrupted = None
    for iteration in range(1, total + 1):
        order = np.random.default_rng(seed + iteration).permutation(len(train_items))[:batch_size]
        mx.random.seed((seed + iteration) & 0xFFFFFFFF)
        batch_rewards = []
        samples = []
        for index in order:
            item = train_items[int(index)]
            prep = prepared[item["id"]]
            group = []
            for _ in range(group_size):
                actions, answer = sample_response(model, processor, prep, max_new_tokens, temperature, stop_ids)
                group.append({"actions": actions, "reward": scorer.score(item, answer)})
            rewards = [sample["reward"] for sample in group]
            batch_rewards.extend(rewards)
            advantages = grpo.group_advantages(rewards)
            if advantages is None:
                continue
            for sample, advantage in zip(group, advantages):
                samples.append((prep, sample["actions"], advantage))
        mean_reward = sum(batch_rewards) / len(batch_rewards)
        rewards_log.append(mean_reward)
        completed = iteration
        if not samples:
            skipped += 1
            emit("progress", iteration=iteration, iterations=total, trainLoss=None, trainReward=mean_reward,
                 skippedBatches=skipped, gradientNorm=None, peakMemoryBytes=int(mx.get_peak_memory()),
                 elapsedSeconds=round(time.monotonic() - started, 3))
        else:
            frozen = []
            for prep, actions, advantage in samples:
                old = action_log_probabilities(model, prep, actions, temperature)
                mx.eval(old)
                reference = reference_log_probabilities(model, prep, actions, temperature)
                frozen.append((prep, actions, mx.stop_gradient(old), mx.stop_gradient(reference), advantage))
            norms = []
            loss_value = None
            for _ in range(int(hp["epochs"])):
                accumulated = None
                loss_total = 0.0
                for prep, actions, old, reference, advantage in frozen:
                    loss, gradients = loss_and_grad(model, prep, actions, old, reference, advantage)
                    mx.eval(loss, gradients)
                    loss_total += float(loss.item())
                    accumulated = gradients if accumulated is None else tree_map(lambda a, b: a + b, accumulated, gradients)
                count = float(len(frozen))
                accumulated = tree_map(lambda g: g / count, accumulated)
                loss_value = loss_total / count
                if not math.isfinite(loss_value):
                    raise ValueError("GRPO produced a non-finite loss; no update was applied.")
                values = [v for _, v in tree_flatten(accumulated)]
                norm = math.sqrt(sum(float(mx.sum(v.astype(mx.float32) * v.astype(mx.float32)).item()) for v in values))
                if not math.isfinite(norm):
                    raise ValueError("GRPO produced a non-finite gradient; no update was applied.")
                norms.append(norm)
                accumulated, _ = optim.clip_grad_norm(accumulated, 1.0)
                optimizer.update(model, accumulated)
                mx.eval(model.parameters(), optimizer.state)
                updates += 1
            losses.append(loss_value)
            emit("progress", iteration=iteration, iterations=total, trainLoss=loss_value, trainReward=mean_reward,
                 skippedBatches=skipped, gradientNorm=sum(norms) / len(norms), peakMemoryBytes=int(mx.get_peak_memory()),
                 elapsedSeconds=round(time.monotonic() - started, 3))
        if control is not None and control.request is not None:
            interrupted = control.request
            break

    scorer.close()
    if vlm.frozen_digest(model)[0] != digest_before:
        raise RuntimeError("The frozen vision encoder changed during training.")
    if updates == 0:
        raise ValueError(
            "Every GRPO group had identical rewards, so no update was applied. Add image questions the base model "
            "sometimes answers correctly, or raise the temperature or group size."
        )
    names = vlm.save_bundle_adapter(model, output)
    manifest = {
        "protocol": PROTOCOL,
        "kind": MANIFEST_KIND,
        "method": "grpo",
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
        "dataset": {"sha256": result["dataset"]["sha256"], "splits": result["dataset"]["splits"], "licenses": result["dataset"]["licenses"],
                    "rewardKinds": result["dataset"]["rewardKinds"], "imagesPerRecord": result["dataset"]["imagesPerRecord"],
                    "rewardScript": job.get("rewardScript"), "rewardScriptSha256": result["dataset"]["rewardScriptSha256"]},
        "hyperparameters": {k: hp[k] for k in sorted(hp)},
        "completedIterations": completed,
        "requestedIterations": total,
        "appliedUpdates": updates,
        "skippedBatches": skipped,
        "stopped": interrupted,
        "trainRewardFirst": rewards_log[0] if rewards_log else None,
        "trainRewardLast": rewards_log[-1] if rewards_log else None,
        "trainRewards": rewards_log,
        "bundle": vlm.bundle_digests(output),
        "packages": {name: vlm._version(name) for name in ("mlx", "mlx-vlm", "mlx-lm", "transformers")},
    }
    with open(output / vlm.MANIFEST_NAME, "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, indent=2, sort_keys=True)
    emit("completed", adapterDirectory=str(output), iterations=completed, appliedUpdates=updates, skippedBatches=skipped,
         trainRewardFirst=manifest["trainRewardFirst"], trainRewardLast=manifest["trainRewardLast"],
         frozenVisionDigest=digest_before, stopped=interrupted)
    return manifest


def evaluate_vlm_grpo(config_path, emit):
    """Fresh-process held-out report: base reward, then the reloaded adapter's reward and a chat answer."""
    spec = vlm._read_json(config_path)
    model_path = spec["modelPath"]
    bundle = Path(spec["adapterDirectory"])
    dataset_directory = spec["datasetDirectory"]
    emit("evaluation-started")
    manifest = vlm.verify_bundle(bundle)
    if manifest.get("kind") != MANIFEST_KIND:
        raise vlm.Rejection([vlm._reject("identity-mismatch", "The bundle is not a GRPO vision-language adapter.")])
    identity = vlm.model_identity(model_path)
    problems = []
    if identity["processorSha256"] != manifest["baseIdentity"]["processorSha256"]:
        problems.append("processor assets differ from the adapter's base model")
    if identity["weights"] != manifest["baseIdentity"]["weights"]:
        problems.append("base weights differ from the adapter's base model")
    if problems:
        emit("rejected", rejections=[vlm._reject("identity-mismatch", "; ".join(problems))])
        raise vlm.Rejection([vlm._reject("identity-mismatch", "; ".join(problems))])
    summary_dataset, dataset_rejections = admit_grpo_dataset(dataset_directory, spec.get("rewardScript"))
    if dataset_rejections:
        emit("rejected", rejections=dataset_rejections)
        raise vlm.Rejection(dataset_rejections)
    max_new_tokens = int(manifest["hyperparameters"].get("maxNewTokens", 8))

    import mlx.core as mx
    from mlx.utils import tree_flatten
    from mlx_vlm.trainer.utils import apply_lora_layers

    vlm.install_mlx_compat()
    eval_items = _load_items(dataset_directory, "eval")
    scorer = vlm_rewards.RewardScorer(dataset_directory, spec.get("rewardScript"))
    model, processor = _load_model(model_path)
    if vlm.frozen_digest(model)[0] != manifest["frozenVisionDigest"]:
        raise vlm.Rejection([vlm._reject("identity-mismatch", "The loaded vision encoder does not match the adapter's frozen digest.")])
    stop_ids = _stop_ids(model, processor)
    began = time.monotonic()
    base_summary, base_rows = held_out_reward(model, processor, eval_items, max_new_tokens, stop_ids, scorer)
    emit("measured", which="base", summary=base_summary, seconds=round(time.monotonic() - began, 3))

    del model
    model, processor = _load_model(model_path)
    model = apply_lora_layers(model, str(bundle))
    saved = mx.load(str(bundle / vlm.ADAPTER_NAME))
    loaded = dict(tree_flatten(model.parameters()))
    absent = [name for name in saved if name not in loaded]
    different = [name for name in saved if name in loaded and not bool(mx.array_equal(loaded[name], saved[name]).item())]
    if absent or different:
        raise RuntimeError("Reloaded adapter does not match its file: %d missing, %d different tensors." % (len(absent), len(different)))
    if vlm.frozen_digest(model)[0] != manifest["frozenVisionDigest"]:
        raise RuntimeError("The reloaded model's vision encoder differs from the frozen digest.")
    model.eval()
    began = time.monotonic()
    adapter_summary, adapter_rows = held_out_reward(model, processor, eval_items, max_new_tokens, stop_ids, scorer)
    emit("measured", which="adapter", summary=adapter_summary, seconds=round(time.monotonic() - began, 3))

    # One chat turn with the reloaded adapter: the first held-out image question, rendered with the
    # model's own chat template exactly as the chat route renders it, answered greedily.
    chat_item = eval_items[0]
    chat_prepared = prepare_prompt(model, processor, chat_item)
    _, chat_answer = sample_response(model, processor, chat_prepared, max_new_tokens, 0.0, stop_ids)
    chat = {"id": chat_item["id"], "question": chat_item["prompt"], "answer": chat_answer, "expected": chat_item["answer"],
            "images": len(chat_item["images"]), "rewardType": chat_item["reward"]["type"],
            "correct": scorer.score(chat_item, chat_answer) == 1.0}
    scorer.close()

    gain = (adapter_summary["meanReward"] or 0.0) - (base_summary["meanReward"] or 0.0)
    checks = {
        # Compared with a tolerance: 27/30 - 24/30 is 0.0999... in floating point but exactly the threshold.
        "heldOutRewardGain": gain >= THRESHOLDS["heldOutRewardGain"] - 1e-9,
        "chatAnswered": bool(chat_answer.strip()),
        "allIterationsCompleted": manifest["completedIterations"] == manifest["requestedIterations"] and not manifest.get("stopped"),
        "appliedUpdates": int(manifest.get("appliedUpdates", 0)) > 0,
    }
    report = {
        "protocol": PROTOCOL,
        "method": "grpo",
        "modelType": manifest["modelType"],
        "adapterSha256": manifest["bundle"][vlm.ADAPTER_NAME],
        "frozenVisionDigest": manifest["frozenVisionDigest"],
        "processorSha256": identity["processorSha256"],
        "evaluationDatasetSha256": summary_dataset["sha256"],
        "rewardKinds": summary_dataset["rewardKinds"],
        "imagesPerRecord": summary_dataset["imagesPerRecord"],
        "thresholds": {"heldOutRewardGain": THRESHOLDS["heldOutRewardGain"]},
        "base": base_summary,
        "adapter": adapter_summary,
        "deltas": {"heldOutRewardGain": gain},
        "checks": checks,
        "training": {
            "completedIterations": manifest["completedIterations"],
            "requestedIterations": manifest["requestedIterations"],
            "appliedUpdates": manifest.get("appliedUpdates"),
            "skippedBatches": manifest.get("skippedBatches"),
            "trainRewardFirst": manifest.get("trainRewardFirst"),
            "trainRewardLast": manifest.get("trainRewardLast"),
        },
        "chat": chat,
        "passed": all(checks.values()),
        "rows": {"base": base_rows, "adapter": adapter_rows},
        "reload": {"adapterTensorsCompared": len(saved), "visionDigestEqual": True},
    }
    if spec.get("reportPath"):
        with open(spec["reportPath"], "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2, sort_keys=True)
    emit("completed", passed=report["passed"], deltas=report["deltas"], checks=checks)
    return report
