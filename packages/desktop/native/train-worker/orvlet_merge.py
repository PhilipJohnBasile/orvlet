# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Merge two to four compatible local checkpoints tensor by tensor (specs/model-merge-row2786.md).

Safetensors files are parsed directly and read/written one tensor at a time, so peak memory is a handful of
tensors rather than whole checkpoints. Architecture, tensor names, shapes and tokenizer files are validated
before anything is written; a refusal never leaves a partial output folder.

  python3 orvlet_merge.py --method ties --model A --model B [--base BASE] --out OUT [--param density=0.3]
"""

import argparse
import hashlib
import json
import re
import shutil
import struct
import sys
import tempfile
from pathlib import Path

MERGE_METHODS = ("linear", "slerp", "task_arithmetic", "ties", "dare", "model_stock", "hybrid_module_split")


def _build_parser(choices=MERGE_METHODS):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--method", required=True, choices=choices)
    parser.add_argument("--model", action="append", required=True)
    parser.add_argument("--base")
    parser.add_argument("--out", required=True)
    parser.add_argument("--weight", action="append", type=float)
    parser.add_argument("--param", action="append", default=[])
    return parser


if __name__ == "__main__" and any(flag in sys.argv[1:] for flag in ("-h", "--help")):
    _build_parser().parse_args()

import numpy as np  # noqa: E402

import orvlet_merge_methods as methods  # noqa: E402
from orvlet_merge_parity_guards import atomic_shard_path  # noqa: E402

REPORT_FORMAT = "orvlet.model-merge-report"
STRUCTURAL_CONFIG_KEYS = (
    "model_type", "architectures", "hidden_size", "num_hidden_layers", "num_attention_heads", "num_key_value_heads",
    "intermediate_size", "vocab_size", "head_dim", "tie_word_embeddings", "quantization", "num_experts",
)
TOKENIZER_FILES = ("tokenizer.json", "tokenizer.model", "vocab.json", "merges.txt", "added_tokens.json")
COPY_FILES = TOKENIZER_FILES + ("config.json", "tokenizer_config.json", "special_tokens_map.json", "generation_config.json", "chat_template.jinja")
FLOAT_DTYPES = {"F32": np.float32, "F16": np.float16, "F64": np.float64, "BF16": None}
ITEMSIZE = {"F32": 4, "F16": 2, "F64": 8, "BF16": 2}


class MergeRefused(ValueError):
    """The checkpoints cannot be merged; nothing was written."""


def _bf16_to_f32(raw):
    return (np.frombuffer(raw, dtype=np.uint16).astype(np.uint32) << 16).view(np.float32)


def _f32_to_bf16(array):
    bits = np.ascontiguousarray(array, dtype=np.float32).view(np.uint32)
    return ((bits + 0x7FFF + ((bits >> 16) & 1)) >> 16).astype(np.uint16)


class Checkpoint:
    """A local checkpoint folder of one or more .safetensors files, read lazily per tensor."""

    def __init__(self, folder):
        self.folder = Path(folder)
        if not (self.folder / "config.json").is_file():
            raise MergeRefused("%s has no config.json." % self.folder)
        self.config = json.loads((self.folder / "config.json").read_text(encoding="utf-8"))
        files = sorted(self.folder.glob("*.safetensors"))
        if not files:
            raise MergeRefused("%s holds no .safetensors weights." % self.folder)
        self.tensors = {}
        for file in files:
            with open(file, "rb") as handle:
                (size,) = struct.unpack("<Q", handle.read(8))
                header = json.loads(handle.read(size))
            for name, entry in header.items():
                if name != "__metadata__":
                    self.tensors[name] = (file, 8 + size, entry["dtype"], tuple(entry["shape"]), tuple(entry["data_offsets"]))

    def dtype(self, name):
        return self.tensors[name][2]

    def shape(self, name):
        return self.tensors[name][3]

    def read(self, name):
        file, base, dtype, shape, (start, end) = self.tensors[name]
        with open(file, "rb") as handle:
            handle.seek(base + start)
            raw = handle.read(end - start)
        if dtype == "BF16":
            return _bf16_to_f32(raw).reshape(shape)
        return np.frombuffer(raw, dtype=FLOAT_DTYPES[dtype]).astype(np.float32).reshape(shape)

    def tokenizer_digest(self):
        return {n: hashlib.sha256((self.folder / n).read_bytes()).hexdigest() for n in TOKENIZER_FILES if (self.folder / n).is_file()}


def validate(models, base, method, weights, params):
    """Refuse mismatched architectures, tensor layouts, tokenizers or an invalid method request before writing."""
    if method not in methods.METHODS:
        raise MergeRefused("Unknown merge method %r; expected one of %s." % (method, ", ".join(methods.METHODS)))
    if not 2 <= len(models) <= 4:
        raise MergeRefused("Merging takes two to four checkpoints; this request has %d." % len(models))
    if method == "slerp" and len(models) != 2:
        raise MergeRefused("SLERP interpolates exactly two checkpoints; this request has %d." % len(models))
    if method in methods.NEEDS_BASE and base is None:
        raise MergeRefused("%s needs a base checkpoint (--base) to form task vectors." % method)
    if weights is not None:
        if len(weights) != len(models):
            raise MergeRefused("%d weights were given for %d checkpoints." % (len(weights), len(models)))
        if method not in methods.WEIGHTED:
            raise MergeRefused("%s does not take per-model weights." % method)
        if any(w < 0 for w in weights) or sum(weights) <= 0:
            raise MergeRefused("Weights must be non-negative with a positive sum.")
    reference = models[0]
    for other in list(models[1:]) + ([base] if base else []):
        for key in STRUCTURAL_CONFIG_KEYS:
            if reference.config.get(key) != other.config.get(key):
                raise MergeRefused("Architecture mismatch on %r: %s has %r but %s has %r." % (
                    key, reference.folder.name, reference.config.get(key), other.folder.name, other.config.get(key)))
        if set(reference.tensors) != set(other.tensors):
            diff = sorted(set(reference.tensors) ^ set(other.tensors))[:3]
            raise MergeRefused("Tensor names differ between %s and %s (for example %s)." % (reference.folder.name, other.folder.name, diff))
        for name in reference.tensors:
            if reference.shape(name) != other.shape(name):
                raise MergeRefused("Shape mismatch for %s: %s has %s but %s has %s." % (
                    name, reference.folder.name, reference.shape(name), other.folder.name, other.shape(name)))
        if reference.tokenizer_digest() != other.tokenizer_digest():
            raise MergeRefused("Tokenizer mismatch between %s and %s; merged embeddings would index different tokens." % (
                reference.folder.name, other.folder.name))
    for name, (_f, _o, dtype, _s, _r) in reference.tensors.items():
        if dtype not in FLOAT_DTYPES:
            raise MergeRefused("%s is stored as %s; only F32, F16 and BF16 weights can be merged (dequantize quantized models first)." % (name, dtype))


def _relative(delta, ref):
    denom = float(np.linalg.norm(ref.astype(np.float64)))
    return float(np.linalg.norm(delta.astype(np.float64)) / denom) if denom else float(np.linalg.norm(delta.astype(np.float64)))


def _layer_of(name):
    found = re.search(r"layers\.(\d+)\.", name)
    return int(found.group(1)) if found else None


def build_report(rows, method, models, base, params):
    """``rows`` hold the largest relative difference of any merged-in model from the reference, per tensor."""
    ordered = sorted(rows, key=lambda r: r["maxRelativeDifference"], reverse=True)
    layers = {}
    for row in rows:
        layer = _layer_of(row["name"])
        key = "other" if layer is None else str(layer)
        layers[key] = max(layers.get(key, 0.0), row["maxRelativeDifference"])
    return {
        "format": REPORT_FORMAT, "method": method, "params": params,
        "models": [str(m.folder) for m in models], "base": str(base.folder) if base else None,
        "reference": str(base.folder) if base else str(models[0].folder),
        "tensorCount": len(rows), "tensorsByDifference": ordered,
        "layerMaxDifference": dict(sorted(layers.items(), key=lambda kv: kv[1], reverse=True)),
    }


def merge(model_dirs, out_dir, method, base_dir=None, weights=None, params=None):
    """Merge into ``out_dir`` (must not exist). Returns the report dict, also written as merge_report.json."""
    params = dict(params or {})
    models = [Checkpoint(d) for d in model_dirs]
    base = Checkpoint(base_dir) if base_dir else None
    validate(models, base, method, weights, params)
    out = Path(out_dir)
    if out.exists():
        raise MergeRefused("%s already exists; merges never overwrite." % out)
    weights = list(weights) if weights is not None else [1.0] * len(models)
    reference = base or models[0]
    names = sorted(reference.tensors)
    header, offset = {"__metadata__": {"format": "pt"}}, 0
    for name in names:
        dtype, shape = reference.dtype(name), reference.shape(name)
        size = ITEMSIZE[dtype] * int(np.prod(shape, dtype=np.int64))
        header[name] = {"dtype": dtype, "shape": list(shape), "data_offsets": [offset, offset + size]}
        offset += size
    encoded = json.dumps(header, separators=(",", ":")).encode("utf-8")
    encoded += b" " * (-len(encoded) % 8)
    out.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{out.name}.partial-", dir=out.parent))
    rows = []
    try:
        with atomic_shard_path(staging / "model.safetensors") as shard, shard.open("wb") as handle:
            handle.write(struct.pack("<Q", len(encoded)) + encoded)
            for name in names:
                tensors = [m.read(name) for m in models]
                base_tensor = base.read(name) if base else None
                merged = methods.merge_tensor(method, name, tensors, base_tensor, weights, params)
                ref_tensor = base_tensor if base_tensor is not None else tensors[0]
                compared = tensors if base else tensors[1:]
                rows.append({
                    "name": name, "shape": list(ref_tensor.shape),
                    "maxRelativeDifference": max(_relative(t - ref_tensor, ref_tensor) for t in compared),
                    "mergedRelativeShift": _relative(merged - ref_tensor, ref_tensor),
                })
                dtype = reference.dtype(name)
                if dtype == "BF16":
                    handle.write(_f32_to_bf16(merged).tobytes())
                else:
                    handle.write(merged.astype(FLOAT_DTYPES[dtype]).tobytes())
        for file in COPY_FILES:
            if (models[0].folder / file).is_file():
                shutil.copy2(models[0].folder / file, staging / file)
        report = build_report(rows, method, models, base, params)
        (staging / "merge_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        if out.exists():
            raise MergeRefused("%s already exists; merges never overwrite." % out)
        staging.rename(out)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return report


def _parse_param(text):
    key, _, value = text.partition("=")
    return key, (int(value) if re.fullmatch(r"-?\d+", value) else float(value))


def main(argv=None):
    parser = _build_parser(methods.METHODS)
    args = parser.parse_args(argv)
    try:
        report = merge(args.model, args.out, args.method, args.base, args.weight, dict(_parse_param(p) for p in args.param))
    except MergeRefused as error:
        print("REFUSED: %s" % error, file=sys.stderr)
        return 2
    print("Merged %d tensors with %s into %s." % (report["tensorCount"], args.method, args.out))
    for row in report["tensorsByDifference"][:5]:
        print("  %-60s max relative difference %.5f" % (row["name"], row["maxRelativeDifference"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
