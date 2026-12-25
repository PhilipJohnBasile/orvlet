# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""GPTQ and AWQ-style export of a local checkpoint (specs/quantized-export-row2804.md).

GPTQ follows Frantar et al. 2023 ("GPTQ: Accurate Post-Training Quantization for Generative Pre-trained
Transformers"): per-layer damped Hessians from calibration activations, blockwise error propagation, symmetric group
quantization. AWQ follows Lin et al. 2023: an activation-magnitude scale search over the per-input-channel grid, then
group round-to-nearest in the scaled space. Both write GPTQ v1 packing (int32 words along the output dimension, one
row per input feature, zeros in [0, 2^bits-1]) plus `quantization_config`, and both can be loaded back by
`load_export` for the perplexity/KL gate before a user accepts the export.

  python3 orvlet_quant_export.py <config.json>
  config: {"modelPath","outDirectory","method":"gptq"|"awq","bits":4,"groupSize":128,"calibrationPath","calibrationRows":8,"maxLength":128}
"""

import json
import shutil
import sys
from pathlib import Path

import numpy as np

SUPPORTED_METHODS = ("gptq", "awq")
BITS = (4, 8)
GROUP_SIZES = (32, 64, 128)
BLOCKSIZE = 128
DAMP = 0.01


class ExportRefused(ValueError):
    """The checkpoint cannot be exported; nothing was written."""


def _pack(words, bits):
    """Pack integer values (..., n) little-endian into int32 words along the last axis (HF GPTQ layout)."""
    per_word = 32 // bits
    values = np.asarray(words, dtype=np.int64)
    if values.shape[-1] % per_word:
        raise ExportRefused("The output dimension %d is not a multiple of %d." % (values.shape[-1], per_word))
    reshaped = values.reshape(*values.shape[:-1], values.shape[-1] // per_word, per_word)
    packed = np.zeros(reshaped.shape[:-1], dtype=np.uint32)
    for index in range(per_word):
        packed |= (reshaped[..., index].astype(np.uint32) & ((1 << bits) - 1)) << (index * bits)
    return packed.view(np.int32)


def _unpack(packed, bits, columns):
    """Inverse of `_pack`: (..., words) int32 -> (..., columns) integer values."""
    per_word = 32 // bits
    words = np.asarray(packed, dtype=np.uint32)
    values = np.empty((*words.shape[:-1], words.shape[-1] * per_word), dtype=np.int64)
    for index in range(per_word):
        values[..., index::per_word] = (words >> (index * bits)) & ((1 << bits) - 1)
    return values[..., :columns]


AWQ_ORDER = (0, 2, 4, 6, 1, 3, 5, 7)


def _pack_awq(values):
    """AutoAWQ GEMM packing: (rows, cols) 4-bit values -> (rows, cols/8) int32, nibbles in AWQ's interleaved order."""
    values = np.asarray(values, dtype=np.int64)
    if values.shape[-1] % 8:
        raise ExportRefused("The output dimension %d is not a multiple of 8." % values.shape[-1])
    packed = np.zeros((values.shape[0], values.shape[1] // 8), dtype=np.uint32)
    for slot, source in enumerate(AWQ_ORDER):
        packed |= (values[:, source::8].astype(np.uint32) & 0xF) << (4 * slot)
    return packed.view(np.int32)


def _unpack_awq(packed):
    words = np.asarray(packed, dtype=np.uint32)
    values = np.empty((words.shape[0], words.shape[1] * 8), dtype=np.int64)
    for slot, source in enumerate(AWQ_ORDER):
        values[:, source::8] = (words >> (4 * slot)) & 0xF
    return values


def group_scales(weight, bits, group_size):
    """Asymmetric (min/max) per-group scales and integer zero points along the input axis, as AutoGPTQ/AutoAWQ store them.

    The range always includes 0 and the zero point is at least 1 (GPTQ v1 stores zero-1 in an unsigned field)."""
    out_features, in_features = weight.shape
    if in_features % group_size:
        raise ExportRefused("Input dimension %d is not a multiple of group size %d." % (in_features, group_size))
    groups = weight.reshape(out_features, in_features // group_size, group_size)
    qmax = (1 << bits) - 1
    low = np.minimum(groups.min(axis=-1), 0.0)
    high = np.maximum(groups.max(axis=-1), 0.0)
    scale = np.maximum((high - low) / qmax, 1e-8)
    zero = np.clip(np.round(-low / scale), 1, qmax)
    return scale.astype(np.float32), zero.astype(np.int64)


def quantize_grouped(weight, scale, zero, bits, group_size):
    """Round-to-nearest in the group's scaled space; returns dequantized float32 and integer codes."""
    out_features, in_features = weight.shape
    groups = weight.reshape(out_features, in_features // group_size, group_size)
    qmax = (1 << bits) - 1
    codes = np.clip(np.round(groups / scale[..., None]) + zero[..., None], 0, qmax).astype(np.int64)
    dequantized = (codes - zero[..., None]) * scale[..., None]
    return dequantized.reshape(out_features, in_features).astype(np.float32), codes.reshape(out_features, in_features)


def gptq_quantize(weight, hessian, bits, group_size, damp=DAMP, blocksize=BLOCKSIZE):
    """GPTQ: quantize one weight matrix with Hessian-guided blockwise error compensation."""
    weight = np.array(weight, dtype=np.float64)
    out_features, in_features = weight.shape
    if hessian.shape != (in_features, in_features):
        raise ExportRefused("The Hessian is %s but the weight expects (%d, %d)." % (hessian.shape, in_features, in_features))
    scale, zero = group_scales(weight.astype(np.float32), bits, group_size)
    H = hessian.astype(np.float64).copy()
    dead = np.diag(H) == 0
    H[dead, dead] = 1.0
    # The error feedback must run through the Cholesky factor of the inverse Hessian (Frantar et al.'s
    # implementation), not slices of the full inverse: on rank-deficient calibration Hessians the full-inverse
    # rows amplify the quantised columns' errors until the dequantized weight is several times the source.
    Hinv = None
    damp_factor = damp
    for _attempt in range(4):
        damped = H.copy()
        damped[np.diag_indices(in_features)] += damp_factor * max(float(np.mean(np.diag(H))), 1e-12)
        try:
            factor = np.linalg.cholesky(damped)
            inverse = np.linalg.inv(factor.T) @ np.linalg.inv(factor)
            inverse = (inverse + inverse.T) / 2
            Hinv = np.linalg.cholesky(inverse).T
            break
        except np.linalg.LinAlgError:
            damp_factor *= 10
    if Hinv is None:
        raise ExportRefused("The calibration Hessian is singular even after damping.")
    quantized = np.zeros_like(weight)
    codes = np.zeros((out_features, in_features), dtype=np.int64)
    qmax = (1 << bits) - 1
    for block_start in range(0, in_features, blocksize):
        block_end = min(in_features, block_start + blocksize)
        block = weight[:, block_start:block_end].copy()
        block_hinv = Hinv[block_start:block_end, block_start:block_end]
        errors = np.zeros((out_features, block_end - block_start), dtype=np.float64)
        for offset in range(block_end - block_start):
            column = block_start + offset
            group = column // group_size
            w = block[:, offset]
            d = block_hinv[offset, offset]
            if not np.isfinite(d) or abs(d) < 1e-12:
                d = 1e-12
            q = np.clip(np.round(w / scale[:, group]) + zero[:, group], 0, qmax)
            dequantized = (q - zero[:, group]) * scale[:, group]
            codes[:, column] = q.astype(np.int64)
            quantized[:, column] = dequantized
            errors[:, offset] = (w - dequantized) / d
            if offset + 1 < block_end - block_start:
                block[:, offset + 1:] -= np.outer(errors[:, offset], block_hinv[offset, offset + 1:])
        if block_end < in_features:
            weight[:, block_end:] -= errors @ Hinv[block_start:block_end, block_end:]
    return quantized.astype(np.float32), codes.astype(np.int64), scale, zero


def awq_quantize(weight, activations, bits, group_size, grid=(0.7, 0.8, 0.88, 0.94, 1.0)):
    """Activation-aware group quantization: the shrink factor per group that minimises the activation-weighted error.

    AWQ's published pipeline also folds a per-input-channel scale into the preceding layer. A standalone export cannot
    fold across every producer (a normalisation or an attention output), so this exporter keeps the decoded weight equal
    to the source and applies the activation magnitudes as the error weight of each group's scale search instead.
    """
    weight = np.array(weight, dtype=np.float32)
    out_features, in_features = weight.shape
    channel_weight = np.mean(np.abs(activations), axis=0).astype(np.float64) + 1e-8
    channel_weight = channel_weight / channel_weight.mean()
    base_scale, base_zero = group_scales(weight, bits, group_size)
    qmax = (1 << bits) - 1
    groups = weight.reshape(out_features, in_features // group_size, group_size)
    low = np.minimum(groups.min(axis=-1), 0.0)
    high = np.maximum(groups.max(axis=-1), 0.0)
    channel_groups = channel_weight.reshape(1, in_features // group_size, group_size)
    best_error = np.full((out_features, in_features // group_size), np.inf)
    best_scale = np.array(base_scale, dtype=np.float32, copy=True)
    zero = np.array(base_zero, dtype=np.int64, copy=True)
    shrink_choice = np.ones((out_features, in_features // group_size), dtype=np.float32)
    for shrink in grid:
        # Shrinking the clipping range [low, high] re-derives both the scale and the zero point.
        candidate = np.maximum((high - low) * shrink / qmax, 1e-8).astype(np.float32)
        candidate_zero = np.clip(np.round(-low * shrink / candidate), 1, qmax).astype(np.int64)
        codes = np.clip(np.round(groups / candidate[..., None]) + candidate_zero[..., None], 0, qmax)
        error = (((codes - candidate_zero[..., None]) * candidate[..., None] - groups) ** 2 * channel_groups).sum(axis=-1)
        better = error < best_error
        best_error = np.where(better, error, best_error)
        best_scale = np.where(better, candidate, best_scale)
        zero = np.where(better, candidate_zero, zero)
        shrink_choice = np.where(better, shrink, shrink_choice)
    dequantized, codes = quantize_grouped(weight, best_scale, zero, bits, group_size)
    return dequantized, codes, best_scale, zero, float(np.mean(shrink_choice))


AWQ_ALPHAS = (0.0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0)
AWQ_SEARCH_ROWS = 512


def _rtn_dequantized(weight, bits, group_size):
    scale, zero = group_scales(weight, bits, group_size)
    dequantized, _codes = quantize_grouped(weight, scale, zero, bits, group_size)
    return dequantized


def awq_channel_scales(activation, weights, bits, group_size):
    """AWQ's per-input-channel scale search (Lin et al. 2023): s = mean|x|^alpha, alpha searched on a grid so that scaling the
    weights' input columns by s, rounding, and dividing by s again gives the smallest output error on the calibration
    activations of every layer that shares this input. Returns (scales, alpha, error at alpha, error at no scaling)."""
    x = np.asarray(activation, dtype=np.float32)
    if x.shape[0] > AWQ_SEARCH_ROWS:
        x = x[np.linspace(0, x.shape[0] - 1, AWQ_SEARCH_ROWS).astype(int)]
    magnitude = np.abs(x).mean(axis=0) + 1e-8
    reference = [x @ w.T for w in weights]
    best = (None, 0.0, np.inf)
    baseline = np.inf
    for alpha in AWQ_ALPHAS:
        scales = magnitude ** alpha
        scales = scales / np.sqrt(scales.max() * scales.min())
        error = 0.0
        for w, ref in zip(weights, reference):
            quantized = _rtn_dequantized((w * scales[None, :]).astype(np.float32), bits, group_size) / scales[None, :]
            error += float(np.mean((x @ quantized.T - ref) ** 2))
        if alpha == 0.0:
            baseline = error
        if error < best[2]:
            best = (scales.astype(np.float32), alpha, error)
    return best[0], best[1], best[2], baseline


def awq_scale_plan(modules_weights, activations, parameters, bits, group_size):
    """Scale the input channels of each layer group and fold 1/s into the layer before it, as AWQ does:
    q/k/v fold into input_layernorm, gate/up into post_attention_layernorm, down_proj into up_proj's output rows.
    (o_proj is left unscaled: folding into v_proj needs equal head counts.)
    Returns (scaled weights, scaled activations, replaced non-linear tensors, per-group report)."""
    weights = {name: np.array(value, dtype=np.float32, copy=True) for name, value in modules_weights.items()}
    acts = dict(activations)
    replaced, report = {}, []

    def fold(group_names, norm_key, activation_name):
        if norm_key not in parameters or any(n not in weights for n in group_names):
            return None
        scales, alpha, error, baseline = awq_channel_scales(acts[activation_name], [weights[n] for n in group_names], bits, group_size)
        for n in group_names:
            weights[n] = (weights[n] * scales[None, :]).astype(np.float32)
            acts[n] = (acts[n] / scales[None, :]).astype(np.float32)
        norm = np.asarray(parameters[norm_key], dtype=np.float32)
        replaced[norm_key] = (norm / scales).astype(np.float32)
        report.append({"group": group_names[0].rsplit(".", 1)[0] + "+" + ",".join(n.rsplit(".", 1)[1] for n in group_names), "alpha": alpha,
                       "errorAtAlpha": error, "errorUnscaled": baseline})
        return scales

    layer_prefixes = sorted({name.rsplit(".self_attn.", 1)[0] for name in weights if ".self_attn." in name} |
                            {name.rsplit(".mlp.", 1)[0] for name in weights if ".mlp." in name})
    for prefix in layer_prefixes:
        q, k, v = (prefix + ".self_attn." + part for part in ("q_proj", "k_proj", "v_proj"))
        gate, up, down = (prefix + ".mlp." + part for part in ("gate_proj", "up_proj", "down_proj"))
        if all(n in weights and n in acts for n in (q, k, v)):
            fold([q, k, v], prefix + ".input_layernorm.weight", q)
        if all(n in weights and n in acts for n in (gate, up, down)):
            # down_proj first: its 1/s is folded into up_proj's output rows, which must be final before up_proj is searched.
            x = np.asarray(acts[down], dtype=np.float32)
            scales, alpha, error, baseline = awq_channel_scales(x, [weights[down]], bits, group_size)
            weights[down] = (weights[down] * scales[None, :]).astype(np.float32)
            acts[down] = (x / scales[None, :]).astype(np.float32)
            weights[up] = (weights[up] / scales[:, None]).astype(np.float32)
            report.append({"group": down, "alpha": alpha, "errorAtAlpha": error, "errorUnscaled": baseline})
            fold([gate, up], prefix + ".post_attention_layernorm.weight", gate)
    return weights, acts, replaced, report


def _linear_modules(model):
    import mlx.nn as nn

    found = {}
    for name, module in model.named_modules():
        if isinstance(module, nn.Linear) and len(module.weight.shape) == 2:
            found[name] = module
    return found


def collect_activations(model, tokenizer, texts, max_length):
    """Forward the calibration texts once per layer into {module name: (n, in)} float32 activations."""
    import mlx.core as mx

    modules = _linear_modules(model)
    records = {name: [] for name in modules}

    class Recorder:
        pass

    originals = {}
    for name, module in modules.items():
        original = type(module).__call__
        if getattr(module, "_row2804_hook", False):
            continue
        holder = {"inputs": []}
        records[name] = holder["inputs"]

        def record(self, x, _original=original, _inputs=holder["inputs"], *args, **kwargs):
            _inputs.append(np.array(x.astype(mx.float32)).reshape(-1, x.shape[-1]))
            return _original(self, x, *args, **kwargs)

        module.__class__ = type("Export" + type(module).__name__, (type(module),), {"__call__": record})
        module._row2804_hook = True
        originals[name] = holder
    for text in texts:
        ids = tokenizer.encode(text)[:max_length]
        if len(ids) < 8:
            continue
        model(mx.array([ids]))
    activations = {}
    for name, holder in originals.items():
        if holder["inputs"]:
            activations[name] = np.concatenate(holder["inputs"], axis=0).astype(np.float32)
        holder["inputs"].clear()
    for name, module in modules.items():
        cls = type(module)
        if cls.__name__.startswith("Export") and getattr(module, "_row2804_hook", False):
            module.__class__ = cls.__bases__[0]
            del module._row2804_hook
    return activations


def export(model_path, out_directory, method="gptq", bits=4, group_size=128, calibration_path=None,
           calibration_rows=8, max_length=128, emit=None):
    """Quantize every eligible Linear of a local MLX checkpoint and write GPTQ/AWQ safetensors plus its config."""
    import mlx.core as mx
    from mlx.utils import tree_flatten
    from mlx_lm.utils import load

    if method not in SUPPORTED_METHODS:
        raise ExportRefused("method must be one of %s." % ", ".join(SUPPORTED_METHODS))
    if bits not in BITS:
        raise ExportRefused("GPTQ/AWQ export supports 4 or 8 bits in this build.")
    if method == "awq" and bits != 4:
        raise ExportRefused("The AWQ format stores 4-bit weights only; use GPTQ for 8-bit.")
    if group_size not in GROUP_SIZES:
        raise ExportRefused("Group size must be one of %s." % ", ".join(str(value) for value in GROUP_SIZES))
    if not calibration_path or not Path(calibration_path).is_file():
        raise ExportRefused("Export needs a calibration JSONL path.")
    out = Path(out_directory)
    if out.exists():
        raise ExportRefused("%s already exists; exports never overwrite." % out)
    model, tokenizer, config = load(model_path, return_config=True)
    if config.get("quantization"):
        raise ExportRefused("Export reads unquantized weights; dequantize the checkpoint first.")
    texts = []
    for line in Path(calibration_path).read_text(encoding="utf-8").splitlines()[: int(calibration_rows)]:
        value = json.loads(line)
        text = value.get("text") or value.get("completion") or ""
        if text:
            texts.append(text)
    if len(texts) < 4:
        raise ExportRefused("Export needs at least 4 calibration rows with text.")
    activations = collect_activations(model, tokenizer, texts, max_length)
    weights = dict(tree_flatten(model.parameters()))
    quantized_names = set()
    exported = {}
    layers = []
    linear_weights = {name: np.array(module.weight.astype(mx.float32)) for name, module in _linear_modules(model).items()}
    scaled_weights, scaled_activations, replaced_tensors, scale_report = linear_weights, activations, {}, []
    if method == "awq":
        eligible = {n: w for n, w in linear_weights.items() if w.shape[1] % group_size == 0 and n in activations and activations[n].shape[1] == w.shape[1]}
        scaled_weights, scaled_activations, replaced_tensors, scale_report = awq_scale_plan(
            eligible, {n: activations[n] for n in eligible}, {k: np.array(v.astype(mx.float32)) for k, v in weights.items() if k.endswith("layernorm.weight")},
            bits, group_size)
    for name, module in _linear_modules(model).items():
        weight = scaled_weights.get(name, linear_weights[name]) if method == "awq" else linear_weights[name]
        if weight.shape[1] % group_size:
            continue
        activation = (scaled_activations.get(name) if method == "awq" else activations.get(name))
        if activation is None or activation.shape[1] != weight.shape[1]:
            continue
        hessian = activation.T.astype(np.float64) @ activation.astype(np.float64)
        hessian /= max(1, activation.shape[0])
        if method == "gptq":
            dequantized, codes, scale, zero = gptq_quantize(weight, hessian, bits, group_size)
            awq_shrink = None
        else:
            dequantized, codes, scale, zero, awq_shrink = awq_quantize(weight, activation, bits, group_size)
        if method == "awq":
            # AutoAWQ GEMM layout: qweight (in, out/8) and qzeros (groups, out/8) packed along the output axis in AWQ's
            # interleaved nibble order, scales (groups, out) fp16; no g_idx.
            exported[name + ".qweight"] = _pack_awq(codes.T)
            exported[name + ".scales"] = scale.T.astype(np.float16)
            exported[name + ".qzeros"] = _pack_awq(zero.T)
        else:
            # GPTQ layout, checkpoint format gptq_v2 (asymmetric groups need it: v1 stores zero-1 and GPTQModel refuses sym=False v1):
            # qweight (in*bits/32, out) packed along the input axis, scales (groups, out), qzeros (groups, out*bits/32), g_idx (in,).
            exported[name + ".qweight"] = np.ascontiguousarray(_pack(codes, bits).T)
            exported[name + ".scales"] = scale.T.astype(np.float16)
            exported[name + ".qzeros"] = _pack(zero.T, bits)  # gptq_v2 stores the zero point itself
            exported[name + ".g_idx"] = (np.arange(weight.shape[1]) // group_size).astype(np.int32)
        layers.append({"name": name, "shape": list(weight.shape), "activationRows": int(activation.shape[0]),
                       "relativeError": float(np.linalg.norm(dequantized - weight) / np.linalg.norm(weight)),
                       **({"awqMeanShrink": awq_shrink} if awq_shrink is not None else {})})
        quantized_names.add(name + ".weight")
        if emit is not None:
            emit({"event": "layer", "name": name, "relativeError": layers[-1]["relativeError"]})
    # Everything the quantizer did not replace (embeddings, norms, lm_head if untied) is copied unchanged.
    for name, value in weights.items():
        if name in quantized_names or name.endswith((".scales", ".biases", ".qweight", ".qzeros", ".g_idx")):
            continue
        exported[name] = replaced_tensors[name] if name in replaced_tensors else value
    if not layers:
        raise ExportRefused("No linear layer had calibration activations; nothing was exported.")
    out.mkdir(parents=True)
    mx.save_safetensors(str(out / "model.safetensors"), {name: mx.array(value) for name, value in exported.items()},
                        metadata={"format": "pt"})
    quantized_config = dict(config)
    quantized_config["quantization_config"] = (
        {"quant_method": "awq", "bits": bits, "group_size": group_size, "zero_point": True, "version": "gemm"}
        if method == "awq"
        else {"quant_method": "gptq", "checkpoint_format": "gptq_v2", "bits": bits, "group_size": group_size, "desc_act": False, "sym": False}
    )
    (out / "config.json").write_text(json.dumps(quantized_config, indent=2), encoding="utf-8")
    for name in ("tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "vocab.json", "merges.txt", "added_tokens.json", "generation_config.json"):
        source = Path(model_path) / name
        if source.is_file():
            shutil.copy2(source, out / name)
    return {
        "model": str(model_path), "outDirectory": str(out), "method": method, "bits": bits, "groupSize": group_size,
        "layers": layers, "layerCount": len(layers), "calibrationRows": len(texts),
        "fileBytes": (out / "model.safetensors").stat().st_size,
        "meanRelativeError": float(np.mean([layer["relativeError"] for layer in layers])),
        "awqScaleGroups": len(scale_report), "awqFoldedNorms": len(replaced_tensors),
        "awqMeanAlpha": float(np.mean([g["alpha"] for g in scale_report])) if scale_report else None,
    }


def load_export(folder):
    """Reconstruct float32 linear weights from an export's GPTQ v1 packing (independent of the exporter)."""
    import mlx.core as mx

    def to_numpy(value, dtype=None):
        # NumPy cannot ingest MLX bfloat16; widening to float32 first is exact.
        if value.dtype == mx.bfloat16:
            value = value.astype(mx.float32)
        return np.array(value, dtype=dtype) if dtype is not None else np.array(value)

    config = json.loads((Path(folder) / "config.json").read_text(encoding="utf-8"))
    quantization = config.get("quantization_config") or {}
    bits, group_size = int(quantization.get("bits", 4)), int(quantization.get("group_size", 128))
    packed = mx.load(str(Path(folder) / "model.safetensors"))
    result = {}
    awq = quantization.get("quant_method") == "awq"
    for name, value in packed.items():
        if not name.endswith(".qweight"):
            continue
        prefix = name[: -len(".qweight")]
        qweight = to_numpy(value, np.int32)
        scale = to_numpy(packed[prefix + ".scales"], np.float32)
        if awq:
            zero = _unpack_awq(to_numpy(packed[prefix + ".qzeros"], np.int32))
            codes = _unpack_awq(qweight)  # (in, out)
        else:
            zero = _unpack(to_numpy(packed[prefix + ".qzeros"], np.int32), bits, None)  # gptq_v2: the zero point itself
            codes = _unpack(qweight.T, bits, None).T  # qweight is (in/per_word, out); codes become (in, out)
        zero_rows = np.repeat(zero, group_size, axis=0)[: codes.shape[0]]
        scale_rows = np.repeat(scale, group_size, axis=0)[: codes.shape[0]]
        result[prefix + ".weight"] = ((codes - zero_rows) * scale_rows).T.astype(np.float32)
    for name, value in packed.items():
        if name.endswith((".qweight", ".scales", ".qzeros", ".g_idx")):
            continue
        result[name] = to_numpy(value)
    return result, config, bits, group_size


def materialize(folder, out_directory):
    """Write a plain MLX checkpoint from an export, so mlx-lm can load and score the dequantized model."""
    import mlx.core as mx

    weights, config, _bits, _group = load_export(folder)
    out = Path(out_directory)
    if out.exists():
        raise ExportRefused("%s already exists; materialising never overwrites." % out)
    out.mkdir(parents=True)
    mx.save_safetensors(str(out / "model.safetensors"), {name: mx.array(value) for name, value in weights.items()},
                        metadata={"format": "pt"})
    plain = {key: value for key, value in config.items() if key != "quantization_config"}
    (out / "config.json").write_text(json.dumps(plain, indent=2), encoding="utf-8")
    for name in ("tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "vocab.json", "merges.txt", "added_tokens.json", "generation_config.json"):
        source = Path(folder) / name
        if source.is_file():
            shutil.copy2(source, out / name)
    return str(out)


# --- Acceptance gate (row 2804): measured before the user keeps an export -------------------------------------------------

MAX_LOSS_RATIO = 1.05
MIN_KL_ALLOWANCE = 0.05
RTN_KL_ALLOWANCE = 1.25
HELD_OUT_ROWS = 4


def _held_out_losses_and_logits(model, tokenizer, texts, max_length):
    import mlx.core as mx

    rows, total, count = [], 0.0, 0
    for text in texts:
        ids = tokenizer.encode(text)[:max_length] + [tokenizer.eos_token_id]
        tokens = mx.array([ids])
        logits = model(tokens[:, :-1]).astype(mx.float32)
        nll = mx.logsumexp(logits, axis=-1) - mx.take_along_axis(logits, tokens[:, 1:, None], axis=-1).squeeze(-1)
        mx.eval(logits, nll)
        total += float(nll.sum().item())
        count += len(ids) - 1
        rows.append(logits[0])
        mx.clear_cache()
    return total / max(1, count), rows


def _mean_kl(source_rows, other_rows):
    import mlx.core as mx

    total, count = 0.0, 0
    for p_logits, q_logits in zip(source_rows, other_rows):
        logp = p_logits - mx.logsumexp(p_logits, axis=-1, keepdims=True)
        logq = q_logits - mx.logsumexp(q_logits, axis=-1, keepdims=True)
        kl = mx.sum(mx.exp(logp) * (logp - logq), axis=-1)
        total += float(kl.sum().item())
        count += kl.shape[0]
    return total / max(1, count)


def _rtn_weights(sources, bits, group_size):
    """Plain round-to-nearest dequantized weights of every layer the export would quantize, from the SOURCE weights
    (`sources`: {module name: float32 weight}); the baseline a calibrated export must not lose to."""
    weights = {}
    for name, weight in sources.items():
        if weight.shape[1] % group_size:
            continue
        scale, zero = group_scales(weight, bits, group_size)
        dequantized, _codes = quantize_grouped(weight, scale, zero, bits, group_size)
        weights[name + ".weight"] = dequantized
    return weights


def measure(model_path, export_folder, held_out_texts, bits, group_size, max_length=128):
    """Held-out loss and mean token KL(source || export) of the written file (read back through load_export, in the
    source's compute dtype), plus the same for plain round-to-nearest at the same bits and group size."""
    import mlx.core as mx
    from mlx_lm.utils import load

    model, tokenizer = load(model_path)
    source_dtype = next(iter(_linear_modules(model).values())).weight.dtype
    source_loss, source_rows = _held_out_losses_and_logits(model, tokenizer, held_out_texts, max_length)
    from mlx.utils import tree_flatten

    parameters = dict(tree_flatten(model.parameters()))
    linear_keys = {name + ".weight" for name in _linear_modules(model)}
    source_linear = {name: np.array(parameters[name + ".weight"].astype(mx.float32)) for name in _linear_modules(model)}

    def with_weights(values):
        """Score the model with `values` replacing its tensors: the linear weights, and any other tensor an export changed
        (AWQ folds 1/s into layer norms), every other tensor as in the source."""
        update = []
        for key, original in parameters.items():
            if key in values and (key in linear_keys or not np.array_equal(np.array(original.astype(mx.float32)), np.asarray(values[key], dtype=np.float32))):
                update.append((key, mx.array(values[key]).astype(source_dtype if key in linear_keys else original.dtype)))
            else:
                update.append((key, original))
        model.load_weights(update, strict=False)
        return _held_out_losses_and_logits(model, tokenizer, held_out_texts, max_length)

    exported, _config, _bits, _group = load_export(export_folder)
    export_loss, export_rows = with_weights(exported)
    export_kl = _mean_kl(source_rows, export_rows)
    rtn_loss, rtn_rows = with_weights(_rtn_weights(source_linear, bits, group_size))
    rtn_kl = _mean_kl(source_rows, rtn_rows)
    return {"heldOutRows": len(held_out_texts), "sourceLoss": source_loss, "exportLoss": export_loss,
            "lossRatio": export_loss / source_loss, "meanKL": export_kl, "rtnLoss": rtn_loss, "rtnMeanKL": rtn_kl}


def _max_loss_ratio():
    """The loss-ratio limit. ORVLET_QUANT_EXPORT_TEST_MAX_LOSS_RATIO may only TIGHTEN it (acceptance tests of the refusal path):
    a value that is not a finite number, is at or below 1.0, or is above the default is ignored."""
    import math
    import os

    raw = os.environ.get("ORVLET_QUANT_EXPORT_TEST_MAX_LOSS_RATIO")
    try:
        value = float(raw) if raw else MAX_LOSS_RATIO
    except ValueError:
        return MAX_LOSS_RATIO
    if not math.isfinite(value) or value <= 1.0 or value > MAX_LOSS_RATIO:
        return MAX_LOSS_RATIO
    return value


def gate(measurement):
    """Accept when the export's held-out loss is within 5% of the source and its KL is no worse than 1.25x plain
    round-to-nearest at the same bits and group (and never required to be below 0.05 nats)."""
    allowed = max(MIN_KL_ALLOWANCE, RTN_KL_ALLOWANCE * measurement["rtnMeanKL"])
    reasons = []
    limit = _max_loss_ratio()
    if measurement["lossRatio"] > limit:
        reasons.append("held-out loss is %.1f%% above the source (limit %.1f%%)" % ((measurement["lossRatio"] - 1) * 100, (limit - 1) * 100))
    if measurement["meanKL"] > allowed:
        reasons.append("mean KL %.3f is above the allowed %.3f (1.25x plain round-to-nearest %.3f, at least %.2f)" % (
            measurement["meanKL"], allowed, measurement["rtnMeanKL"], MIN_KL_ALLOWANCE))
    return {"accepted": not reasons, "allowedKL": allowed, "maxLossRatio": limit, "reasons": reasons}


def export_checked(model_path, out_directory, method="gptq", bits=4, group_size=128, calibration_path=None,
                   calibration_rows=8, max_length=128, held_out_path=None, emit=None):
    """Export, measure the written file and accept or refuse it. A refused export is deleted; the numbers are returned
    either way so the card can show them. Held-out rows come from `held_out_path`, or the rows after the calibration rows."""
    if not calibration_path or not Path(calibration_path).is_file():
        raise ExportRefused("Export needs a calibration JSONL path.")

    def texts_of(path):
        found = []
        for line in Path(path).read_text(encoding="utf-8").splitlines():
            value = json.loads(line)
            text = value.get("text") or value.get("completion") or ""
            if text:
                found.append(text)
        return found

    calibration = texts_of(calibration_path)
    held_out = texts_of(held_out_path) if held_out_path else calibration[int(calibration_rows):]
    if len(held_out) < HELD_OUT_ROWS:
        raise ExportRefused("Measuring the export needs at least %d held-out rows that were not used for calibration: "
                            "add rows after the first %d, or give a held-out file." % (HELD_OUT_ROWS, int(calibration_rows)))
    summary = export(model_path, out_directory, method, bits, group_size, calibration_path, calibration_rows, max_length, emit=emit)
    if emit is not None:
        emit({"event": "measuring", "heldOutRows": len(held_out)})
    measurement = measure(model_path, out_directory, held_out, bits, group_size, max_length)
    verdict = gate(measurement)
    summary["measurement"] = measurement
    summary["acceptance"] = verdict
    if not verdict["accepted"]:
        shutil.rmtree(out_directory, ignore_errors=True)
        summary["outDirectory"] = None
    return summary


def main(argv):
    if len(argv) != 2:
        sys.stderr.write("usage: orvlet_quant_export.py <config.json>\n")
        return 1
    config = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
    try:
        summary = export(config["modelPath"], config["outDirectory"], config.get("method", "gptq"), config.get("bits", 4),
                         config.get("groupSize", 128), config.get("calibrationPath"), config.get("calibrationRows", 8),
                         config.get("maxLength", 128), emit=lambda event: print(json.dumps(event), flush=True))
    except ExportRefused as error:
        sys.stderr.write("REFUSED: %s\n" % error)
        return 2
    print(json.dumps({"event": "export-result", "result": summary}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
