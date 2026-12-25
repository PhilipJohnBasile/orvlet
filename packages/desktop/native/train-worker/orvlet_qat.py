# SPDX-License-Identifier: Apache-2.0
"""Row 2802: quantization-aware training with a straight-through estimator (specs/train-qat-row2802.md).

The trained layers' linear modules run their forward pass on ``dequantize(quantize(w))`` while the gradient is taken
as if the quantizer were the identity. For LoRA ``w`` is the merged weight (base + scale * B^T A^T), exactly what
``fuse`` writes before the export quantizes it; for full fine-tuning ``w`` is the layer's own weight. Parameter names
and the saved adapter format do not change: modules keep their class hierarchy through a dynamic subclass.
"""
import mlx.core as mx
import mlx.nn as nn

SUPPORTED_BITS = (2, 3, 4, 5, 6, 8)  # mx.quantize does not implement 7
SUPPORTED_GROUP_SIZES = (32, 64, 128)


def validate_qat(hp):
    """Refuses an unusable qat request before any weights are read; returns (bits, group_size)."""
    qat = hp.get("qat")
    if not isinstance(qat, dict):
        raise ValueError("qat must be an object with bits and groupSize.")
    bits, group = qat.get("bits", 4), qat.get("groupSize", 64)
    if isinstance(bits, bool) or bits not in SUPPORTED_BITS:
        raise ValueError("Quantization-aware training supports 2, 3, 4, 5, 6 or 8 bits (MLX has no 7-bit quantizer).")
    if isinstance(group, bool) or group not in SUPPORTED_GROUP_SIZES:
        raise ValueError("Quantization-aware training supports group sizes 32, 64 and 128.")
    if hp.get("method", "sft") != "sft":
        raise ValueError("Quantization-aware training runs in SFT jobs only.")
    kind = hp.get("fineTuneType", "lora")
    if kind not in ("lora", "full"):
        raise ValueError("Quantization-aware training trains LoRA or full weights; DoRA is not supported.")
    if kind == "lora" and float(hp.get("dropout", 0.0)) > 0:
        raise ValueError("Quantization-aware LoRA trains the merged weight, which has no dropout; set dropout to 0.")
    if hp.get("dtLora"):
        raise ValueError("Quantization-aware training does not combine with DT-LoRA.")
    return int(bits), int(group)


def fake_quantize(weight, bits, group_size):
    """The weight after a quantize/dequantize round trip, with a straight-through gradient."""
    quantized, scales, biases = mx.quantize(mx.stop_gradient(weight), group_size=group_size, bits=bits)
    rounded = mx.dequantize(quantized, scales, biases, group_size=group_size, bits=bits).astype(weight.dtype)
    return weight + mx.stop_gradient(rounded - weight)


def merged_weight(module):
    """The weight ``fuse`` would write for this module (LoRA delta cast to the base dtype), or the plain weight."""
    if hasattr(module, "lora_a"):
        base = module.linear.weight
        return base + ((module.scale * module.lora_b.T) @ module.lora_a.T).astype(base.dtype)
    return module.weight


def _qat_call(self, x):
    weight = fake_quantize(merged_weight(self), self.qat_bits, self.qat_group_size)
    linear = self.linear if hasattr(self, "lora_a") else self
    out = x @ weight.T
    return out + linear.bias if "bias" in linear else out


def _eligible(module, group_size):
    if isinstance(module, nn.QuantizedLinear):
        return False
    if hasattr(module, "lora_a") and isinstance(getattr(module, "linear", None), nn.Linear):
        return module.linear.weight.shape[-1] % group_size == 0
    return type(module) is nn.Linear and module.weight.shape[-1] % group_size == 0


def apply_qat(model, layers, bits, group_size):
    """Switches every eligible linear in ``layers`` to fake-quantized forward; returns a summary dict."""
    wrapped, skipped = 0, 0
    for layer in layers:
        for _, module in layer.named_modules():
            if not isinstance(module, nn.Module) or "qat_bits" in module.__dict__:
                continue
            if not (hasattr(module, "lora_a") or type(module) is nn.Linear or isinstance(module, nn.QuantizedLinear)):
                continue
            if not _eligible(module, group_size):
                skipped += 1
                continue
            cls = type(module)
            module.__class__ = type("QAT" + cls.__name__, (cls,), {"__call__": _qat_call})
            module.qat_bits, module.qat_group_size = bits, group_size
            wrapped += 1
    if wrapped == 0:
        raise ValueError("Quantization-aware training found no linear layers it can fake-quantize at group size %d." % group_size)
    return {"bits": bits, "groupSize": group_size, "wrappedLayers": wrapped, "skippedLayers": skipped}


def weight_quantization_error(model, bits, group_size):
    """Mean relative error of quantizing each 2-D float weight of the model's linear layers (diagnostic)."""
    total, count = 0.0, 0
    for _, module in model.named_modules():
        if type(module) is nn.Linear and module.weight.shape[-1] % group_size == 0:
            weight = merged_weight(module).astype(mx.float32)
            rounded = fake_quantize(weight, bits, group_size)
            total += float((mx.linalg.norm(rounded - weight) / mx.linalg.norm(weight)).item())
            count += 1
    return total / count if count else None
