# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Core ML weight palettization of a local sentence encoder (specs/coreml-palettization-row-1185.md).

Runs inside the Python add-on. It needs coremltools, torch, numpy and safetensors; nothing here reaches
the network. The job JSON (written by Orvlet's Main) names a read-only BERT-family sentence encoder
folder (``config.json``, ``model.safetensors``, tokenizer and Sentence Transformers files), a staging
output folder, the mode (``ptq`` k-means on the converted ML Program, or ``trainingAware`` differentiable
k-means with distillation to the fp32 encoder), the bit width, the group size and a text file of
sentences. Every fifth sentence is held out before anything is calibrated or trained; the held-out
quality is measured on the reloaded, palettized artifact against the fp32 encoder and against an
unpalettized fp16 Core ML baseline. Compute-plan device counts are Core ML's anticipated placement.

The output folder keeps the engine's Core ML sentence-encoder contract (row 1122): int32
``input_ids``/``attention_mask``/``token_type_ids`` shaped ``[1, max_seq_length]`` and a float
``last_hidden_state`` ``[1, max_seq_length, hidden_size]`` in ``model.mlmodelc``, next to the original
configuration, tokenizer and pooling files and no safetensors.
"""

import json
import math
import os
import shutil
import sys
import time

SUPPORTED_BITS = (2, 3, 4, 6, 8)
SUPPORTED_GROUP_SIZES = (0, 16, 32, 64)
SUPPORTED_MODES = ("ptq", "trainingAware")
MAX_SENTENCES = 4000
MIN_SENTENCES = 10
HOLDOUT_EVERY = 5
COPIED_FILES = (
    "config.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "vocab.txt",
    "special_tokens_map.json",
    "sentence_bert_config.json",
    "modules.json",
    "config_sentence_transformers.json",
    "README.md",
    "LICENSE",
    "LICENSE.md",
    "LICENSE.txt",
)


def emit(event, **fields):
    fields["event"] = event
    sys.__stdout__.write(json.dumps(fields, separators=(",", ":")) + "\n")
    sys.__stdout__.flush()


def note(text):
    sys.stderr.write(text + "\n")
    sys.stderr.flush()


def validate_job(job):
    """Checks the job before any heavy import; raises ValueError with a readable message."""
    for key in ("sourceDirectory", "outputDirectory", "textPath"):
        value = job.get(key)
        if not isinstance(value, str) or not value.startswith("/"):
            raise ValueError("The job needs an absolute %s." % key)
    if job.get("mode") not in SUPPORTED_MODES:
        raise ValueError("The palettization mode must be ptq or trainingAware.")
    bits = job.get("bits")
    if not isinstance(bits, int) or isinstance(bits, bool) or bits not in SUPPORTED_BITS:
        raise ValueError("Bits must be one of %s." % ", ".join(str(b) for b in SUPPORTED_BITS))
    group = job.get("groupSize", 0)
    if not isinstance(group, int) or isinstance(group, bool) or group not in SUPPORTED_GROUP_SIZES:
        raise ValueError("Group size must be 0 (per tensor) or one of 16, 32, 64.")
    steps = job.get("steps", 40)
    if not isinstance(steps, int) or isinstance(steps, bool) or not 1 <= steps <= 5000:
        raise ValueError("Steps must be from 1 to 5000.")
    if os.path.exists(job["outputDirectory"]):
        raise ValueError("The output folder already exists.")
    if os.path.realpath(job["outputDirectory"]).startswith(os.path.realpath(job["sourceDirectory"]) + os.sep):
        raise ValueError("The output folder must be outside the source model.")
    return {
        "mode": job["mode"],
        "bits": bits,
        "groupSize": group,
        "steps": steps,
        "learningRate": float(job.get("learningRate", 2e-5)),
        "batchSize": int(job.get("batchSize", 16)),
        "seed": int(job.get("seed", 1185)),
    }


def read_sentences(path):
    """One sentence per line; blank lines and lines over 1000 characters are skipped."""
    sentences = []
    with open(path, "r", encoding="utf-8") as handle:
        for line in handle:
            text = line.strip()
            if text and len(text) <= 1000:
                sentences.append(text)
            if len(sentences) >= MAX_SENTENCES:
                break
    if len(sentences) < MIN_SENTENCES:
        raise ValueError("The text file needs at least %d non-empty sentences (one per line)." % MIN_SENTENCES)
    return sentences


def split_sentences(sentences):
    """Deterministic split: every fifth sentence (0, 5, 10, ...) is held out, never calibrated or trained on."""
    holdout = [s for i, s in enumerate(sentences) if i % HOLDOUT_EVERY == 0]
    train = [s for i, s in enumerate(sentences) if i % HOLDOUT_EVERY != 0]
    return train, holdout


def spearman(a, b):
    """Spearman rank correlation of two equal-length sequences (average ranks for ties)."""
    import numpy as np

    def ranks(values):
        order = np.argsort(values, kind="stable")
        rank = np.empty(len(values), dtype=np.float64)
        sorted_values = np.asarray(values)[order]
        i = 0
        while i < len(values):
            j = i
            while j + 1 < len(values) and sorted_values[j + 1] == sorted_values[i]:
                j += 1
            rank[order[i : j + 1]] = (i + j) / 2.0 + 1.0
            i = j + 1
        return rank

    ra, rb = ranks(a), ranks(b)
    ra = ra - ra.mean()
    rb = rb - rb.mean()
    denominator = math.sqrt(float((ra * ra).sum()) * float((rb * rb).sum()))
    return float((ra * rb).sum()) / denominator if denominator > 0 else 0.0


def pairwise_cosines(vectors):
    import numpy as np

    matrix = np.asarray(vectors, dtype=np.float64)
    sims = matrix @ matrix.T
    return [float(sims[i, j]) for i in range(len(matrix)) for j in range(i + 1, len(matrix))]


def quality(reference, candidate):
    """Held-out quality of candidate embeddings against the fp32 reference (both L2-normalized)."""
    import numpy as np

    ref = np.asarray(reference, dtype=np.float64)
    cand = np.asarray(candidate, dtype=np.float64)
    cosines = (ref * cand).sum(axis=1)
    return {
        "sentences": int(len(ref)),
        "meanCosineToFp32": float(cosines.mean()),
        "minCosineToFp32": float(cosines.min()),
        "pairwiseSpearman": spearman(pairwise_cosines(ref), pairwise_cosines(cand)) if len(ref) >= 3 else None,
    }


def folder_bytes(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
    return total


def load_geometry(source):
    with open(os.path.join(source, "config.json"), "r", encoding="utf-8") as handle:
        config = json.load(handle)
    with open(os.path.join(source, "sentence_bert_config.json"), "r", encoding="utf-8") as handle:
        sentence = json.load(handle)
    if config.get("model_type") != "bert" or config.get("hidden_act") != "gelu" or config.get("position_embedding_type", "absolute") != "absolute":
        raise ValueError("Core ML palettization supports BERT-family sentence encoders with GELU and absolute positions.")
    maximum = sentence.get("max_seq_length")
    if not isinstance(maximum, int) or not 4 <= maximum <= 512:
        raise ValueError("sentence_bert_config.json must declare max_seq_length between 4 and 512.")
    return config, maximum


def build_encoder(torch, config, weights):
    """A BERT encoder over the checkpoint's own tensors as nn modules (so palettizers can find them)."""
    H, NH, L, EPS = config["hidden_size"], config["num_attention_heads"], config["num_hidden_layers"], config["layer_norm_eps"]
    intermediate = config["intermediate_size"]
    nn = torch.nn

    class Layer(nn.Module):
        def __init__(self):
            super().__init__()
            self.query = nn.Linear(H, H)
            self.key = nn.Linear(H, H)
            self.value = nn.Linear(H, H)
            self.attention_output = nn.Linear(H, H)
            self.attention_norm = nn.LayerNorm(H, eps=EPS)
            self.intermediate = nn.Linear(H, intermediate)
            self.output = nn.Linear(intermediate, H)
            self.output_norm = nn.LayerNorm(H, eps=EPS)

        def forward(self, x, bias, shape):
            batch, seq = shape
            D = H // NH

            def heads(t):
                return t.view(batch, seq, NH, D).transpose(1, 2)

            q, k, v = heads(self.query(x)), heads(self.key(x)), heads(self.value(x))
            a = torch.softmax(q @ k.transpose(-1, -2) / math.sqrt(D) + bias, dim=-1) @ v
            a = a.transpose(1, 2).reshape(batch, seq, H)
            x = self.attention_norm(self.attention_output(a) + x)
            f = torch.nn.functional.gelu(self.intermediate(x))
            return self.output_norm(self.output(f) + x)

    class Encoder(nn.Module):
        def __init__(self):
            super().__init__()
            self.word_embeddings = nn.Embedding(config["vocab_size"], H)
            self.position_embeddings = nn.Embedding(config["max_position_embeddings"], H)
            self.token_type_embeddings = nn.Embedding(config.get("type_vocab_size", 2), H)
            self.embedding_norm = nn.LayerNorm(H, eps=EPS)
            self.layers = nn.ModuleList([Layer() for _ in range(L)])
            # Set to (batch, length) while tracing so the ML Program gets constant shapes; None while training.
            self.trace_shape = None

        def forward(self, input_ids, attention_mask, token_type_ids):
            ids, tt = input_ids.long(), token_type_ids.long()
            shape = self.trace_shape or (int(ids.shape[0]), int(ids.shape[1]))
            pos = torch.arange(shape[1]).unsqueeze(0)
            x = self.word_embeddings(ids) + self.position_embeddings(pos) + self.token_type_embeddings(tt)
            x = self.embedding_norm(x)
            bias = (1.0 - attention_mask.float()).view(shape[0], 1, 1, shape[1]) * -1e4
            for layer in self.layers:
                x = layer(x, bias, shape)
            return x

    encoder = Encoder()
    mapping = {
        "word_embeddings.weight": "embeddings.word_embeddings.weight",
        "position_embeddings.weight": "embeddings.position_embeddings.weight",
        "token_type_embeddings.weight": "embeddings.token_type_embeddings.weight",
        "embedding_norm.weight": "embeddings.LayerNorm.weight",
        "embedding_norm.bias": "embeddings.LayerNorm.bias",
    }
    for i in range(L):
        p = "encoder.layer.%d." % i
        for ours, theirs in (
            ("query", "attention.self.query"),
            ("key", "attention.self.key"),
            ("value", "attention.self.value"),
            ("attention_output", "attention.output.dense"),
            ("attention_norm", "attention.output.LayerNorm"),
            ("intermediate", "intermediate.dense"),
            ("output", "output.dense"),
            ("output_norm", "output.LayerNorm"),
        ):
            for suffix in ("weight", "bias"):
                mapping["layers.%d.%s.%s" % (i, ours, suffix)] = p + theirs + "." + suffix
    state = {}
    for ours, theirs in mapping.items():
        if theirs not in weights:
            raise ValueError("The checkpoint lacks %s; only standard BERT sentence encoders are supported." % theirs)
        state[ours] = weights[theirs].float()
    missing, unexpected = encoder.load_state_dict(state, strict=False)
    if missing or unexpected:
        raise ValueError("The checkpoint does not match the BERT encoder layout.")
    return encoder.eval()


class Tokens:
    """Padded int32 batches from the checkpoint's own tokenizer.json (no network)."""

    def __init__(self, source, maximum):
        from tokenizers import Tokenizer

        self.tokenizer = Tokenizer.from_file(os.path.join(source, "tokenizer.json"))
        self.tokenizer.no_padding()
        self.tokenizer.no_truncation()
        with open(os.path.join(source, "config.json"), "r", encoding="utf-8") as handle:
            self.pad = int(json.load(handle).get("pad_token_id", 0))
        self.maximum = maximum

    def encode(self, texts, length=None):
        import numpy as np

        encoded = [self.tokenizer.encode(text).ids[: self.maximum] for text in texts]
        width = length or min(self.maximum, max(len(ids) for ids in encoded))
        ids = np.full((len(texts), width), self.pad, dtype=np.int32)
        mask = np.zeros((len(texts), width), dtype=np.int32)
        for row, tokens in enumerate(encoded):
            ids[row, : len(tokens)] = tokens
            mask[row, : len(tokens)] = 1
        return ids, mask, np.zeros((len(texts), width), dtype=np.int32)


def pooled(hidden, mask):
    """Mean over real tokens then L2 (Sentence Transformers mean pooling + Normalize)."""
    import numpy as np

    hidden = np.asarray(hidden, dtype=np.float64)
    mask = np.asarray(mask, dtype=np.float64)[..., None]
    vector = (hidden * mask).sum(axis=-2) / np.maximum(mask.sum(axis=-2), 1.0)
    norm = np.linalg.norm(vector, axis=-1, keepdims=True)
    return vector / np.maximum(norm, 1e-12)


def torch_embeddings(torch, encoder, tokens, texts, batch=32):
    vectors = []
    with torch.no_grad():
        for start in range(0, len(texts), batch):
            ids, mask, types = tokens.encode(texts[start : start + batch])
            hidden = encoder(torch.from_numpy(ids), torch.from_numpy(mask), torch.from_numpy(types)).numpy()
            vectors.extend(pooled(hidden, mask).tolist())
    return vectors


def coreml_embeddings(model, tokens, texts):
    """Predictions through the reloaded Core ML artifact, one fixed-shape window per sentence."""
    import numpy as np

    vectors = []
    for text in texts:
        ids, mask, types = tokens.encode([text], length=tokens.maximum)
        output = model.predict({"input_ids": ids, "attention_mask": mask, "token_type_ids": types})
        hidden = np.asarray(output["last_hidden_state"], dtype=np.float64)[0]
        vectors.append(pooled(hidden, mask[0]).tolist())
    return vectors


def convert(ct, np, torch, encoder, maximum, description, pass_pipeline=None):
    example = (
        torch.zeros(1, maximum, dtype=torch.int32),
        torch.ones(1, maximum, dtype=torch.int32),
        torch.zeros(1, maximum, dtype=torch.int32),
    )
    encoder.trace_shape = (1, maximum)
    try:
        with torch.no_grad():
            traced = torch.jit.trace(encoder.eval(), example)
    finally:
        encoder.trace_shape = None
    inputs = [ct.TensorType(name=name, shape=(1, maximum), dtype=np.int32) for name in ("input_ids", "attention_mask", "token_type_ids")]
    kwargs = {"pass_pipeline": pass_pipeline} if pass_pipeline is not None else {}
    model = ct.convert(
        traced,
        inputs=inputs,
        outputs=[ct.TensorType(name="last_hidden_state", dtype=np.float32)],
        convert_to="mlprogram",
        compute_precision=ct.precision.FLOAT16,
        minimum_deployment_target=ct.target.macOS15,
        compute_units=ct.ComputeUnit.CPU_AND_NE,
        **kwargs,
    )
    model.short_description = description
    return model


def palettize_ptq(ct, model, bits, group):
    """k-means lookup tables on the converted ML Program's weights (post-training, no data).

    Grouped tables need the output-channel count to divide by the group; a weight that does not
    (for example a 30,522-row embedding table) gets one table per tensor instead of being skipped.
    """
    from coremltools.optimize.coreml import OpPalettizerConfig, OptimizationConfig, palettize_weights

    per_tensor = OpPalettizerConfig(mode="kmeans", nbits=bits, granularity="per_tensor")
    if not group:
        return palettize_weights(model, config=OptimizationConfig(global_config=per_tensor)), {}
    grouped = OpPalettizerConfig(mode="kmeans", nbits=bits, granularity="per_grouped_channel", group_size=group, channel_axis=0)
    fallback = {}
    for function in model._mil_program.functions.values():
        for operation in function.operations:
            if operation.op_type != "const" or operation.outputs[0].val is None:
                continue
            shape = tuple(operation.outputs[0].shape)
            size = 1
            for dimension in shape:
                size *= int(dimension)
            if size >= 2048 and (len(shape) < 2 or int(shape[0]) % group != 0):
                fallback[operation.name] = per_tensor
    config = OptimizationConfig(global_config=grouped, op_name_configs=fallback)
    return palettize_weights(model, config=config), {name: "per_tensor" for name in fallback}


def compute_plan_counts(ct, compiled_path):
    """Anticipated device placement per operation from Core ML's compute plan (CPU and Neural Engine)."""
    from coremltools.models.compute_plan import MLComputePlan

    plan = MLComputePlan.load_from_path(path=compiled_path, compute_units=ct.ComputeUnit.CPU_AND_NE)
    program = plan.model_structure.program
    if program is None:
        raise ValueError("The compiled model is not an ML Program.")
    counts = {"neuralEngine": 0, "cpu": 0, "gpu": 0, "unreported": 0}
    total = 0
    for operation in program.functions["main"].block.operations:
        total += 1
        usage = plan.get_compute_device_usage_for_mlprogram_operation(operation)
        if usage is None or usage.preferred_compute_device is None:
            counts["unreported"] += 1
            continue
        name = type(usage.preferred_compute_device).__name__
        if "NeuralEngine" in name:
            counts["neuralEngine"] += 1
        elif "GPU" in name:
            counts["gpu"] += 1
        else:
            counts["cpu"] += 1
    counts["operations"] = total
    counts["placement"] = "anticipated"
    return counts


def lut_operations(model):
    """How many constexpr lookup-table weights the ML Program carries, and their bit widths."""
    program = model._mil_program  # the converted program; coremltools keeps it on the MLModel
    kinds = {}
    for function in program.functions.values():
        for operation in function.operations:
            if operation.op_type.startswith("constexpr_lut"):
                kinds[operation.op_type] = kinds.get(operation.op_type, 0) + 1
    return kinds


def train_dkm(torch, encoder, teacher_vectors, tokens, train_texts, settings, bits, group, progress):
    """Differentiable k-means palettization with distillation to the fp32 encoder's sentence vectors."""
    import numpy as np
    from coremltools.optimize.torch.palettization import DKMPalettizer, DKMPalettizerConfig

    module_config = {"n_bits": bits, "cluster_dim": 1}
    per_tensor = dict(module_config)
    if group:
        module_config.update({"granularity": "per_grouped_channel", "group_size": group})
    # A weight whose output-channel count does not divide by the group gets one table per tensor
    # (the same rule as the post-training path) instead of being skipped by coremltools.
    by_name = {}
    for name, module in encoder.named_modules():
        if group and isinstance(module, (torch.nn.Linear, torch.nn.Embedding)) and module.weight.shape[0] % group != 0:
            by_name[name] = per_tensor
    config = DKMPalettizerConfig.from_dict({"module_type_configs": {"Linear": module_config, "Embedding": module_config}, "module_name_configs": by_name})
    palettizer = DKMPalettizer(encoder, config)
    model = palettizer.prepare(inplace=True)
    model.train()
    optimizer = torch.optim.Adam(model.parameters(), lr=settings["learningRate"])
    generator = np.random.default_rng(settings["seed"])
    order = np.arange(len(train_texts))
    teacher = np.asarray(teacher_vectors, dtype=np.float32)
    last = None
    for step in range(1, settings["steps"] + 1):
        if step % max(1, len(order) // settings["batchSize"]) == 1 or settings["batchSize"] >= len(order):
            generator.shuffle(order)
        offset = ((step - 1) * settings["batchSize"]) % len(order)
        picked = order[offset : offset + settings["batchSize"]]
        if len(picked) == 0:
            picked = order[: settings["batchSize"]]
        ids, mask, types = tokens.encode([train_texts[i] for i in picked])
        hidden = model(torch.from_numpy(ids), torch.from_numpy(mask), torch.from_numpy(types))
        weights = torch.from_numpy(mask).float().unsqueeze(-1)
        student = (hidden * weights).sum(1) / weights.sum(1).clamp_min(1.0)
        student = torch.nn.functional.normalize(student, dim=-1)
        target = torch.from_numpy(teacher[picked])
        loss = (1.0 - (student * target).sum(-1)).mean()
        optimizer.zero_grad()
        loss.backward()
        optimizer.step()
        palettizer.step()
        last = float(loss)
        if step == 1 or step % 10 == 0 or step == settings["steps"]:
            progress(step, settings["steps"], last)
    finalized = palettizer.finalize(inplace=True)
    return finalized.eval(), last, sorted(by_name)


def run(job_path):
    with open(job_path, "r", encoding="utf-8") as handle:
        job = json.load(handle)
    settings = validate_job(job)
    source, output = job["sourceDirectory"], job["outputDirectory"]
    sentences = read_sentences(job["textPath"])
    train_texts, holdout_texts = split_sentences(sentences)
    started = time.monotonic()
    emit("started", pid=os.getpid())

    import numpy as np
    import torch
    import coremltools as ct
    from safetensors.torch import load_file

    torch.manual_seed(settings["seed"])
    config, maximum = load_geometry(source)
    weights = {k[5:] if k.startswith("bert.") else k: v for k, v in load_file(os.path.join(source, "model.safetensors")).items()}
    encoder = build_encoder(torch, config, weights)
    tokens = Tokens(source, maximum)
    note("fp32 reference vectors for %d training and %d held-out sentences" % (len(train_texts), len(holdout_texts)))
    teacher_train = torch_embeddings(torch, encoder, tokens, train_texts)
    teacher_holdout = torch_embeddings(torch, encoder, tokens, holdout_texts)

    staging = output + ".partial"
    shutil.rmtree(staging, ignore_errors=True)
    os.makedirs(staging)
    work = os.path.join(os.path.dirname(output), os.path.basename(output) + ".work")
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    report = {
        "object": "orvlet.coreml-palettization",
        "mode": settings["mode"],
        "bits": settings["bits"],
        "groupSize": settings["groupSize"],
        "granularity": "per_grouped_channel" if settings["groupSize"] else "per_tensor",
        "sequenceLength": maximum,
        "hiddenSize": config["hidden_size"],
        "sentences": {"total": len(sentences), "train": len(train_texts), "holdout": len(holdout_texts), "holdoutRule": "every %dth sentence" % HOLDOUT_EVERY},
        "versions": {"coremltools": ct.__version__, "torch": torch.__version__, "numpy": np.__version__, "python": "%d.%d.%d" % sys.version_info[:3]},
        "labels": {"computePlan": "anticipated: Core ML's planned device per operation, not a measured counter", "quality": "measured on the reloaded artifact against the fp32 encoder"},
    }
    try:
        description = "%s Core ML sentence encoder, fixed %d tokens, fp16 ML Program" % (os.path.basename(source), maximum)
        # Unpalettized fp16 baseline: the same conversion without any lookup table.
        note("converting the fp16 baseline")
        baseline = convert(ct, np, torch, encoder, maximum, description)
        baseline_path = os.path.join(work, "baseline.mlpackage")
        baseline.save(baseline_path)
        baseline_reloaded = ct.models.MLModel(baseline_path, compute_units=ct.ComputeUnit.CPU_AND_NE)
        report["fp16Baseline"] = {
            "packageBytes": folder_bytes(baseline_path),
            "holdoutQuality": quality(teacher_holdout, coreml_embeddings(baseline_reloaded, tokens, holdout_texts)),
        }
        del baseline_reloaded

        ptq_model, per_tensor_fallback = palettize_ptq(ct, baseline, settings["bits"], settings["groupSize"])
        ptq_path = os.path.join(work, "ptq.mlpackage")
        ptq_model.save(ptq_path)
        ptq_reloaded = ct.models.MLModel(ptq_path, compute_units=ct.ComputeUnit.CPU_AND_NE)
        report["ptq"] = {
            "packageBytes": folder_bytes(ptq_path),
            "lookupTableOperations": lut_operations(ptq_model),
            "perTensorFallback": sorted(per_tensor_fallback),
            "holdoutQuality": quality(teacher_holdout, coreml_embeddings(ptq_reloaded, tokens, holdout_texts)),
        }
        del ptq_reloaded
        final_path, final_model = ptq_path, ptq_model

        if settings["mode"] == "trainingAware":
            note("training-aware palettization (DKM) for %d steps" % settings["steps"])

            def progress(step, total, loss):
                note("dkm step %d/%d distillation loss %.5f" % (step, total, loss))

            trained, last_loss, dkm_fallback = train_dkm(torch, encoder, teacher_train, tokens, train_texts, settings, settings["bits"], settings["groupSize"], progress)
            dkm_model = convert(ct, np, torch, trained, maximum, description, pass_pipeline=ct.PassPipeline.DEFAULT_PALETTIZATION)
            dkm_path = os.path.join(work, "training-aware.mlpackage")
            dkm_model.save(dkm_path)
            dkm_reloaded = ct.models.MLModel(dkm_path, compute_units=ct.ComputeUnit.CPU_AND_NE)
            report["trainingAware"] = {
                "steps": settings["steps"],
                "batchSize": settings["batchSize"],
                "learningRate": settings["learningRate"],
                "finalDistillationLoss": last_loss,
                "perTensorFallback": dkm_fallback,
                "packageBytes": folder_bytes(dkm_path),
                "lookupTableOperations": lut_operations(dkm_model),
                "holdoutQuality": quality(teacher_holdout, coreml_embeddings(dkm_reloaded, tokens, holdout_texts)),
            }
            del dkm_reloaded
            final_path, final_model = dkm_path, dkm_model

        if not lut_operations(final_model):
            raise ValueError("No weight was palettized; the output would not be smaller.")
        note("compiling the final artifact")
        compiled = ct.models.utils.compile_model(final_path)
        installed = os.path.join(staging, "model.mlmodelc")
        shutil.copytree(compiled, installed)
        shutil.rmtree(compiled, ignore_errors=True)
        report["computePlan"] = compute_plan_counts(ct, installed)
        for name in COPIED_FILES:
            path = os.path.join(source, name)
            if os.path.isfile(path):
                shutil.copy2(path, os.path.join(staging, name))
        pooling = os.path.join(source, "1_Pooling")
        if os.path.isdir(pooling):
            shutil.copytree(pooling, os.path.join(staging, "1_Pooling"))
        report["output"] = {"compiledBytes": folder_bytes(installed), "sourceSafetensorsBytes": os.path.getsize(os.path.join(source, "model.safetensors"))}
        report["elapsedSeconds"] = round(time.monotonic() - started, 3)
        with open(os.path.join(staging, "palettization.json"), "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2)
        with open(os.path.join(staging, "holdout-reference.json"), "w", encoding="utf-8") as handle:
            json.dump({"items": [{"text": t, "vector": v} for t, v in zip(holdout_texts, teacher_holdout)]}, handle)
        os.rename(staging, output)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    finally:
        shutil.rmtree(work, ignore_errors=True)
    final = report.get("trainingAware") or report["ptq"]
    q = final["holdoutQuality"]
    summary = "%s %d-bit%s: held-out mean cosine to fp32 %.4f (min %.4f), pairwise Spearman %s; fp16 baseline %.4f. Compiled %.1f MB from %.1f MB safetensors. Neural Engine planned for %d of %d operations." % (
        "Training-aware palettization" if settings["mode"] == "trainingAware" else "k-means palettization",
        settings["bits"],
        (" (group %d)" % settings["groupSize"]) if settings["groupSize"] else " (per tensor)",
        q["meanCosineToFp32"],
        q["minCosineToFp32"],
        "%.4f" % q["pairwiseSpearman"] if q["pairwiseSpearman"] is not None else "n/a",
        report["fp16Baseline"]["holdoutQuality"]["meanCosineToFp32"],
        report["output"]["compiledBytes"] / 1e6,
        report["output"]["sourceSafetensorsBytes"] / 1e6,
        report["computePlan"]["neuralEngine"],
        report["computePlan"]["operations"],
    )
    emit("completed", outputDirectory=output, summary=summary[:4000], elapsedSeconds=report["elapsedSeconds"])
    return 0
