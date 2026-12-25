# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Merge two MLX-quantized checkpoints group by group (specs/quantized-merge-row2787.md).

The outputs are 4-bit (or the parents' own width) packed tensors: each row chunk is dequantized, merged in float32,
requantized at the parents' group size and written back as U32 words plus BF16/F16 scales and biases. No float16 or
bfloat16 copy of the merged model is ever written; peak memory is one chunk of rows, not two model copies.

  python3 orvlet_quant_merge.py --model A --model B --out OUT [--method linear] [--base BASE]
"""

import argparse
import hashlib
import json
import resource
import shutil
import struct
import sys
import tempfile
from pathlib import Path

DEFAULT_CHUNK_ROWS = 2048
SUPPORTED_METHODS = ("linear", "slerp", "task_arithmetic")


def _build_parser():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--model", action="append", required=True)
    parser.add_argument("--base")
    parser.add_argument("--out", required=True)
    parser.add_argument("--method", default="linear", choices=SUPPORTED_METHODS)
    parser.add_argument("--weight", action="append", type=float)
    parser.add_argument("--chunk-rows", type=int, default=DEFAULT_CHUNK_ROWS)
    parser.add_argument("--target-mode", help="Use attn_gdn_only to merge attention and gated delta tensors with frozen Q4 experts.")
    parser.add_argument("--lora-delta-rms", type=Path, help="Read per-layer LoRA delta RMS evidence from a JSON file.")
    return parser


if __name__ == "__main__" and any(flag in sys.argv[1:] for flag in ("-h", "--help")):
    _build_parser().parse_args()

import numpy as np  # noqa: E402

import orvlet_merge as plain  # noqa: E402
import orvlet_merge_methods as methods  # noqa: E402
import orvlet_merge_parity_guards as parity  # noqa: E402

REPORT_FORMAT = "orvlet.quantized-merge-report"
QUANTIZED_SUFFIXES = ("weight", "scales", "biases")
DTYPE_ITEMSIZE = {"F32": 4, "F16": 2, "BF16": 2, "U32": 4}
COPY_FILES = plain.COPY_FILES


class QuantMergeRefused(ValueError):
    """The checkpoints cannot be merged; nothing was written."""


def _bf16_to_f32(raw):
    return (np.frombuffer(raw, dtype=np.uint16).astype(np.uint32) << 16).view(np.float32)


def _f32_to_bf16(array):
    bits = np.ascontiguousarray(array, dtype=np.float32).view(np.uint32)
    return ((bits + 0x7FFF + ((bits >> 16) & 1)) >> 16).astype(np.uint16)


def _read_raw(path, base, offsets):
    size = offsets[1] - offsets[0]
    with open(path, "rb") as handle:
        handle.seek(base + offsets[0])
        raw = handle.read(size)
    if len(raw) != size:
        raise QuantMergeRefused(f"Incomplete tensor in {path.name}.")
    return raw


def read_array(path, base, dtype, shape, offsets):
    raw = _read_raw(path, base, offsets)
    if dtype == "BF16":
        return _bf16_to_f32(raw).reshape(shape)
    if dtype == "U32":
        return np.frombuffer(raw, dtype=np.uint32).reshape(shape)
    return np.frombuffer(raw, dtype={"F32": np.float32, "F16": np.float16}[dtype]).astype(np.float32).reshape(shape)


class QuantizedCheckpoint:
    """One MLX-quantized folder: packed U32 weights with their scales and biases, read per tensor."""

    def __init__(self, folder):
        self.folder = Path(folder)
        config_path = self.folder / "config.json"
        if not config_path.is_file():
            raise QuantMergeRefused("%s has no config.json." % self.folder)
        self.config = json.loads(config_path.read_text(encoding="utf-8"))
        self.quantization = self.config.get("quantization")
        if not isinstance(self.quantization, dict) or not {"bits", "group_size"} <= set(self.quantization):
            raise QuantMergeRefused("%s is not an MLX-quantized checkpoint (no quantization bits/group_size)." % self.folder)
        files = sorted(self.folder.glob("*.safetensors"))
        if not files:
            raise QuantMergeRefused("%s holds no .safetensors weights." % self.folder)
        self.tensors = {}
        for file in files:
            with open(file, "rb") as handle:
                (size,) = struct.unpack("<Q", handle.read(8))
                header = json.loads(handle.read(size))
            for name, entry in header.items():
                if name != "__metadata__":
                    self.tensors[name] = (file, 8 + size, entry["dtype"], tuple(entry["shape"]), tuple(entry["data_offsets"]))
        for name, (file, base, dtype, shape, offsets) in self.tensors.items():
            if dtype not in DTYPE_ITEMSIZE:
                raise QuantMergeRefused("%s is stored as %s; a quantized merge reads F32/F16/BF16/U32 tensors." % (name, dtype))

    @property
    def bits(self):
        return int(self.quantization["bits"])

    @property
    def group_size(self):
        return int(self.quantization["group_size"])

    def read(self, name):
        file, base, dtype, shape, offsets = self.tensors[name]
        return read_array(file, base, dtype, shape, offsets)

    def read_raw(self, name):
        file, base, _dtype, _shape, offsets = self.tensors[name]
        return _read_raw(file, base, offsets)

    def tokenizer_digest(self):
        return {name: hashlib.sha256((self.folder / name).read_bytes()).hexdigest()
                for name in plain.TOKENIZER_FILES if (self.folder / name).is_file()}

    def quantized_prefixes(self):
        return {name[: -len(".weight")] for name in self.tensors
                if name.endswith(".weight") and name[: -len(".weight")] + ".scales" in self.tensors}


def _encode(array, dtype):
    if dtype == "BF16":
        return _f32_to_bf16(array).tobytes()
    if dtype == "U32":
        return np.ascontiguousarray(array, dtype=np.uint32).tobytes()
    return array.astype({"F32": np.float32, "F16": np.float16}[dtype]).tobytes()


def _quantize_rows(mx, rows, group_size, bits):
    if rows.dtype != np.float32:
        raise QuantMergeRefused("Requantization needs FP32 merge output before conversion to the tensor backend.")
    tensor = mx.array(np.ascontiguousarray(rows))
    try:
        packed, scales, biases = parity.quantize_from_fp32_only(mx, tensor, group_size=group_size, bits=bits)
    except ValueError as error:
        raise QuantMergeRefused(str(error)) from error
    return np.array(packed), np.array(scales), np.array(biases)


def validate(models, base, method, weights):
    if method not in SUPPORTED_METHODS:
        raise QuantMergeRefused("A quantized merge supports %s; %r would need extra passes." % (", ".join(SUPPORTED_METHODS), method))
    if len(models) != 2:
        raise QuantMergeRefused("A quantized merge takes exactly two checkpoints; this request has %d." % len(models))
    if method == "slerp" and weights is not None:
        raise QuantMergeRefused("SLERP interpolates with its own t; do not pass per-model weights.")
    if weights is not None and (len(weights) != len(models) or any(w < 0 for w in weights) or sum(weights) <= 0):
        raise QuantMergeRefused("Weights must be non-negative, one per checkpoint, with a positive sum.")
    reference = models[0]
    for other in list(models[1:]) + ([base] if base else []):
        if (reference.bits, reference.group_size) != (other.bits, other.group_size):
            raise QuantMergeRefused("Quantization mismatch: %s is %d-bit group %d but %s is %d-bit group %d." % (
                reference.folder.name, reference.bits, reference.group_size, other.folder.name, other.bits, other.group_size))
        for key in plain.STRUCTURAL_CONFIG_KEYS:
            if key == "quantization":
                continue
            if reference.config.get(key) != other.config.get(key):
                raise QuantMergeRefused("Architecture mismatch on %r: %s has %r but %s has %r." % (
                    key, reference.folder.name, reference.config.get(key), other.folder.name, other.config.get(key)))
        if set(reference.tensors) != set(other.tensors):
            raise QuantMergeRefused("Tensor names differ between %s and %s." % (reference.folder.name, other.folder.name))
        for name in reference.tensors:
            if reference.tensors[name][3] != other.tensors[name][3]:
                raise QuantMergeRefused("Shape mismatch for %s between %s and %s." % (name, reference.folder.name, other.folder.name))
        if reference.tokenizer_digest() != other.tokenizer_digest():
            raise QuantMergeRefused("Tokenizer mismatch between %s and %s." % (reference.folder.name, other.folder.name))
    if base and base.quantization != reference.quantization:
        raise QuantMergeRefused("The base checkpoint must be quantized exactly like the parents.")


def _relative(delta, reference):
    denominator = float(np.linalg.norm(np.asarray(reference, dtype=np.float64)))
    return float(np.linalg.norm(np.asarray(delta, dtype=np.float64)) / denominator) if denominator else float(np.linalg.norm(delta))


def _validate_frozen_expert_layout(sources, prefixes):
    reference = sources[0]
    for source in sources:
        if source.bits != 4 or source.quantization != reference.quantization:
            raise QuantMergeRefused("attn_gdn_only requires a common Q4 quantization layout.")
    for override in reference.quantization.values():
        if isinstance(override, dict) and (override.get("bits", 4) != 4
                                            or override.get("group_size", reference.group_size) != reference.group_size):
            raise QuantMergeRefused("attn_gdn_only requires a uniform Q4 group layout.")
    shared = False
    for name, (_, _, dtype, shape, _) in reference.tensors.items():
        if not name.endswith(".weight"):
            continue
        is_shared = parity.is_shared_expert_tensor(name)
        if not is_shared and not {"switch_mlp", "experts"}.intersection(name.split(".")):
            continue
        shared |= is_shared
        prefix = name.removesuffix(".weight")
        if dtype != "U32" or prefix not in prefixes or prefix + ".biases" not in reference.tensors:
            raise QuantMergeRefused(f"{name} must be packed Q4 in attn_gdn_only.")
        _, _, scale_dtype, scale_shape, _ = reference.tensors[prefix + ".scales"]
        _, _, bias_dtype, bias_shape, _ = reference.tensors[prefix + ".biases"]
        if scale_dtype == "U32" or bias_dtype == "U32" or not shape or not scale_shape or shape[:-1] != scale_shape[:-1] or (
            scale_shape != bias_shape or shape[-1] * 32 != scale_shape[-1] * reference.group_size * 4
        ):
            raise QuantMergeRefused(f"{name} has inconsistent Q4 group dimensions.")
    if not shared:
        raise QuantMergeRefused("attn_gdn_only requires packed Q4 shared experts.")


def merge(model_dirs, out_dir, method="linear", base_dir=None, weights=None, params=None, chunk_rows=DEFAULT_CHUNK_ROWS,
          *, target_mode=None, layer_rms_map=None):
    """Merge two quantized checkpoints into ``out_dir`` and return the report (also written as merge_report.json)."""
    params = dict(params or {})
    if chunk_rows < 1:
        raise QuantMergeRefused("chunkRows must be at least 1.")
    models = [QuantizedCheckpoint(directory) for directory in model_dirs]
    base = QuantizedCheckpoint(base_dir) if base_dir else None
    if method == "task_arithmetic" and base is None:
        raise QuantMergeRefused("task_arithmetic needs a base checkpoint (--base).")
    validate(models, base, method, weights)
    out = Path(out_dir)
    if out.exists():
        raise QuantMergeRefused("%s already exists; merges never overwrite." % out)
    weights = list(weights) if weights is not None else [1.0] * len(models)
    reference = models[0]
    names = sorted(reference.tensors)
    prefix_names = reference.quantized_prefixes()
    sources = [*models, base] if base is not None else models
    try:
        if layer_rms_map is not None:
            parity.validate_lora_delta_rms_floor(layer_rms_map)
        if target_mode is not None:
            parity.validate_moe_merge_target_mode(target_mode, ())
            _validate_frozen_expert_layout(sources, prefix_names)
    except ValueError as error:
        raise QuantMergeRefused(str(error)) from error
    header, offset = {"__metadata__": {"format": "pt"}}, 0
    for name in names:
        dtype, shape = reference.tensors[name][2], reference.tensors[name][3]
        size = DTYPE_ITEMSIZE[dtype] * int(np.prod(shape, dtype=np.int64))
        header[name] = {"dtype": dtype, "shape": list(shape), "data_offsets": [offset, offset + size]}
        offset += size
    encoded = json.dumps(header, separators=(",", ":")).encode("utf-8")
    encoded += b" " * (-len(encoded) % 8)
    out.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{out.name}.partial-", dir=out.parent))
    rows, group_count, chunks = [], 0, 0
    started_rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    handled = set()
    try:
        import mlx.core as mx

        with (parity.cpu_merge_device_guard(mx),
              parity.atomic_shard_path(staging / "model.safetensors") as shard, shard.open("wb") as handle):
            handle.write(struct.pack("<Q", len(encoded)) + encoded)
            for name in names:
                dtype, shape = reference.tensors[name][2], reference.tensors[name][3]
                if target_mode is not None and not parity.is_attn_gdn_tensor(name):
                    frozen = reference.read_raw(name)
                    start, end = header[name]["data_offsets"]
                    if len(frozen) != end - start:
                        raise QuantMergeRefused(f"{name} has inconsistent size for its frozen tensor shape.")
                    if parity.is_shared_expert_tensor(name) and any(
                        source.tensors[name][2] != dtype or source.read_raw(name) != frozen for source in sources[1:]
                    ):
                        try:
                            parity.validate_moe_merge_target_mode(target_mode, (name,))
                        except ValueError as error:
                            raise QuantMergeRefused(str(error)) from error
                    handle.write(frozen)
                    continue
                # A quantized linear appears as <prefix>.biases, .scales and .weight, which sort in that order.
                # Merge the triple once, at the first name, and write the three arrays in header order.
                if name.endswith(".biases") and name[: -len(".biases")] in prefix_names:
                    prefix = name[: -len(".biases")]
                    scale_dtype = reference.tensors[prefix + ".scales"][2]
                    packed = [model.read(prefix + ".weight") for model in models]
                    scales = [model.read(prefix + ".scales") for model in models]
                    biases = [model.read(name) for model in models]
                    base_values = None
                    if base is not None:
                        base_values = (base.read(prefix + ".weight"), base.read(prefix + ".scales"), base.read(name))
                    rows_in_tensor = packed[0].shape[0]
                    packs, out_scales, out_biases = [], [], []
                    for start in range(0, rows_in_tensor, chunk_rows):
                        stop = min(rows_in_tensor, start + chunk_rows)
                        values = [_dequantized_chunk(mx, packed[i][start:stop], scales[i][start:stop], biases[i][start:stop], reference)
                                  for i in range(len(models))]
                        base_value = None if base_values is None else _dequantized_chunk(mx, base_values[0][start:stop], base_values[1][start:stop], base_values[2][start:stop], reference)
                        merged = methods.merge_tensor(method, prefix + ".weight", values, base_value, weights, params)
                        q, s, b = _quantize_rows(mx, merged, reference.group_size, reference.bits)
                        packs.append(q)
                        out_scales.append(s)
                        out_biases.append(b)
                        group_count += merged.size // reference.group_size
                        chunks += 1
                    packed_out = np.concatenate(packs, axis=0)
                    scales_out = np.concatenate(out_scales, axis=0)
                    biases_out = np.concatenate(out_biases, axis=0)
                    handle.write(_encode(biases_out, dtype))
                    handle.write(_encode(scales_out, scale_dtype))
                    handle.write(_encode(packed_out, "U32"))
                    handled.update({prefix + ".biases", prefix + ".scales", prefix + ".weight"})
                    reference_packed = packed[0].astype(np.float32)
                    rows.append({"name": prefix + ".weight", "shape": list(shape), "quantized": True, "bits": reference.bits,
                                 "groupSize": reference.group_size,
                                 "maxRelativeDifference": max(_relative(p - reference_packed, reference_packed) for p in packed[1:]),
                                 "mergedRelativeShift": _relative(packed_out.astype(np.float32) - reference_packed, reference_packed)})
                    continue
                if name in handled:
                    continue
                values = [model.read(name) for model in models]
                base_value = base.read(name) if base is not None else None
                merged = methods.merge_tensor(method, name, [value.astype(np.float32) for value in values], base_value, weights, params)
                handle.write(_encode(merged, dtype))
                compared = values if base is not None else values[1:]
                rows.append({"name": name, "shape": list(shape), "quantized": False,
                             "maxRelativeDifference": max(_relative(v - values[0], values[0]) for v in compared) if compared else 0.0,
                             "mergedRelativeShift": _relative(merged - values[0], values[0])})
        for file in COPY_FILES:
            if (models[0].folder / file).is_file():
                shutil.copy2(models[0].folder / file, staging / file)
        report = {
            "format": REPORT_FORMAT, "method": method, "params": params,
            "models": [str(model.folder) for model in models], "base": str(base.folder) if base else None,
            "quantization": reference.quantization, "chunkRows": chunk_rows, "quantizedGroupsMerged": group_count,
            "chunksMerged": chunks, "tensorCount": len(rows),
            "peakRssMiBAtEnd": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**20),
            "peakRssMiBAtStart": round(started_rss / 2**20),
            "tensorsByDifference": sorted(rows, key=lambda row: row["maxRelativeDifference"], reverse=True),
        }
        if target_mode is not None:
            report["targetMode"] = target_mode
            report["frozenTensorCount"] = sum(not parity.is_attn_gdn_tensor(name) for name in names)
        (staging / "merge_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        if out.exists():
            raise QuantMergeRefused("%s already exists; merges never overwrite." % out)
        staging.rename(out)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return report


def _dequantized_chunk(mx, packed, scales, biases, reference):
    value = mx.dequantize(mx.array(packed), mx.array(scales), mx.array(biases),
                          group_size=reference.group_size, bits=reference.bits).astype(mx.float32)
    mx.eval(value)
    return np.array(value)


def main(argv=None):
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        layer_rms_map = json.loads(args.lora_delta_rms.read_text(encoding="utf-8")) if args.lora_delta_rms else None
        if args.lora_delta_rms and layer_rms_map is None:
            raise QuantMergeRefused("Per-layer LoRA delta RMS evidence is required.")
        report = merge(args.model, args.out, args.method, args.base, args.weight, chunk_rows=args.chunk_rows,
                       target_mode=args.target_mode, layer_rms_map=layer_rms_map)
    except (QuantMergeRefused, OSError, json.JSONDecodeError) as error:
        print("REFUSED: %s" % error, file=sys.stderr)
        return 2
    print("Merged %d quantized groups into %s (peak RSS %d MiB)." % (
        report["quantizedGroupsMerged"], args.out, report["peakRssMiBAtEnd"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
