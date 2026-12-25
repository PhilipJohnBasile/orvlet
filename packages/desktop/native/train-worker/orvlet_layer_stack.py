# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Layer stacking / depth up-scaling of one local checkpoint (specs/layer-stack-row2789.md).

A recipe is an ordered list of [start, end) layer ranges. Layer blocks are copied byte for byte and renumbered, so
the build streams one tensor at a time and never changes dtype. ``plan`` reports growth without writing anything.

  python3 orvlet_layer_stack.py --model DIR --range 0:20 --range 8:28 [--plan-only] --out OUT
"""

import argparse
import json
import re
import shutil
import struct
import sys
from pathlib import Path


def _range(text):
    start, sep, end = text.partition(":")
    if not sep:
        raise argparse.ArgumentTypeError("use START:END, for example 0:20")
    return [int(start), int(end)]


def _build_parser():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--model", required=True)
    parser.add_argument("--range", action="append", required=True, type=_range, dest="ranges")
    parser.add_argument("--plan-only", action="store_true")
    parser.add_argument("--out")
    return parser


if __name__ == "__main__" and any(flag in sys.argv[1:] for flag in ("-h", "--help")):
    _build_parser().parse_args()

import numpy as np  # noqa: E402

from orvlet_merge import COPY_FILES, MergeRefused, Checkpoint  # noqa: E402

REPORT_FORMAT = "orvlet.layer-stack-report"
LAYER_RE = re.compile(r"^(.*\blayers)\.(\d+)\.(.*)$")
DTYPE_BYTES = {"F64": 8, "I64": 8, "U64": 8, "F32": 4, "I32": 4, "U32": 4, "F16": 2, "BF16": 2, "I16": 2, "U16": 2,
               "I8": 1, "U8": 1, "BOOL": 1, "F8_E4M3": 1, "F8_E5M2": 1}
CHUNK = 64 * 1024 * 1024


class StackRefused(MergeRefused):
    """The recipe or checkpoint cannot be stacked; nothing was written."""


def _text_config(config):
    return config["text_config"] if isinstance(config.get("text_config"), dict) and "num_hidden_layers" in config["text_config"] else config


def _layout(ckpt):
    """Return (prefix, layer_count, layer tensor names by index, other tensor names)."""
    prefixes, by_layer, other = set(), {}, []
    for name in ckpt.tensors:
        found = LAYER_RE.match(name)
        if found:
            prefixes.add(found.group(1))
            by_layer.setdefault(int(found.group(2)), []).append(name)
        else:
            other.append(name)
    if not prefixes:
        raise StackRefused("%s has no '<prefix>.layers.N.' tensors; it is not a layered transformer layout." % ckpt.folder)
    if len(prefixes) > 1:
        raise StackRefused("More than one layer prefix found (%s); stacking would be ambiguous." % ", ".join(sorted(prefixes)))
    count = max(by_layer) + 1
    if sorted(by_layer) != list(range(count)):
        raise StackRefused("Layer indices are not contiguous from 0 (found %s)." % sorted(by_layer)[:6])
    declared = _text_config(ckpt.config).get("num_hidden_layers")
    if declared is not None and declared != count:
        raise StackRefused("config num_hidden_layers is %r but the weights hold %d layers." % (declared, count))
    types = _text_config(ckpt.config).get("layer_types")
    if types is not None and len(types) != count:
        raise StackRefused("layer_types has %d entries for %d layers." % (len(types), count))
    return prefixes.pop(), count, by_layer, other


def normalize_recipe(recipe, layer_count):
    if not isinstance(recipe, (list, tuple)) or not recipe:
        raise StackRefused("The recipe is empty; give at least one [start, end) layer range.")
    order = []
    for item in recipe:
        if not isinstance(item, (list, tuple)) or len(item) != 2 or not all(isinstance(v, int) and not isinstance(v, bool) for v in item):
            raise StackRefused("Each recipe entry must be [start, end) with integer bounds; got %r." % (item,))
        start, end = item
        if start < 0 or end > layer_count:
            raise StackRefused("Range [%d, %d) is outside the model's %d layers (0 to %d)." % (start, end, layer_count, layer_count))
        if end <= start:
            raise StackRefused("Range [%d, %d) is empty or reversed." % (start, end))
        order.extend(range(start, end))
    return order


def _size(ckpt, name):
    _f, _o, dtype, shape, _r = ckpt.tensors[name]
    if dtype not in DTYPE_BYTES:
        raise StackRefused("%s uses unsupported dtype %s." % (name, dtype))
    elements = int(np.prod(shape, dtype=np.int64)) if shape else 1
    return elements, elements * DTYPE_BYTES[dtype]


def _kv_bytes_per_token(config, layers, element_bytes=2):
    cfg = _text_config(config)
    kv = cfg.get("num_key_value_heads", cfg.get("num_attention_heads"))
    head = cfg.get("head_dim") or ((cfg["hidden_size"] // cfg["num_attention_heads"]) if cfg.get("hidden_size") and cfg.get("num_attention_heads") else None)
    return None if not kv or not head else 2 * kv * head * element_bytes * layers


def plan(model_dir, recipe):
    """Growth report for ``recipe`` on ``model_dir``; writes nothing."""
    ckpt = Checkpoint(model_dir)
    prefix, count, by_layer, other = _layout(ckpt)
    order = normalize_recipe(recipe, count)
    layer_stats = {i: [sum(x) for x in zip(*[_size(ckpt, n) for n in names])] for i, names in by_layer.items()}
    other_stats = [sum(x) for x in zip(*[_size(ckpt, n) for n in other])] if other else [0, 0]
    params_before = other_stats[0] + sum(s[0] for s in layer_stats.values())
    bytes_before = other_stats[1] + sum(s[1] for s in layer_stats.values())
    params_after = other_stats[0] + sum(layer_stats[i][0] for i in order)
    bytes_after = other_stats[1] + sum(layer_stats[i][1] for i in order)
    kv_before, kv_after = _kv_bytes_per_token(ckpt.config, count), _kv_bytes_per_token(ckpt.config, len(order))
    return {
        "format": REPORT_FORMAT, "model": str(ckpt.folder), "recipe": [list(r) for r in recipe], "layerPrefix": prefix,
        "layersBefore": count, "layersAfter": len(order), "layerOrder": order,
        "parametersBefore": params_before, "parametersAfter": params_after, "parameterGrowth": params_after - params_before,
        "parameterGrowthRatio": params_after / params_before,
        "weightBytesBefore": bytes_before, "weightBytesAfter": bytes_after, "weightByteGrowth": bytes_after - bytes_before,
        "kvCacheBytesPerTokenBefore": kv_before, "kvCacheBytesPerTokenAfter": kv_after,
        "note": "Parameters are stored tensor elements; KV cache assumes 16-bit keys and values.",
    }


def build(model_dir, recipe, out_dir):
    """Write the stacked checkpoint to ``out_dir`` (must not exist). Returns the plan dict."""
    ckpt = Checkpoint(model_dir)
    summary = plan(model_dir, recipe)
    out = Path(out_dir)
    if out.exists():
        raise StackRefused("%s already exists; stacking never overwrites." % out)
    prefix, _count, by_layer, other = _layout(ckpt)
    jobs = [(name, name) for name in other]  # (output name, source name)
    for new_index, old_index in enumerate(summary["layerOrder"]):
        for name in by_layer[old_index]:
            jobs.append(("%s.%d.%s" % (prefix, new_index, LAYER_RE.match(name).group(3)), name))
    jobs.sort(key=lambda j: j[0])
    header, offset = {"__metadata__": {"format": "pt"}}, 0
    for new_name, src in jobs:
        _f, _o, dtype, shape, (start, end) = ckpt.tensors[src]
        header[new_name] = {"dtype": dtype, "shape": list(shape), "data_offsets": [offset, offset + end - start]}
        offset += end - start
    encoded = json.dumps(header, separators=(",", ":")).encode("utf-8")
    encoded += b" " * (-len(encoded) % 8)
    staging = out.with_name(out.name + ".partial")
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True)
    try:
        with open(staging / "model.safetensors", "wb") as handle:
            handle.write(struct.pack("<Q", len(encoded)) + encoded)
            for _new, src in jobs:
                file, base, _d, _s, (start, end) = ckpt.tensors[src]
                with open(file, "rb") as source:
                    source.seek(base + start)
                    remaining = end - start
                    while remaining:
                        piece = source.read(min(CHUNK, remaining))
                        handle.write(piece)
                        remaining -= len(piece)
        config = json.loads((ckpt.folder / "config.json").read_text(encoding="utf-8"))
        target = _text_config(config)
        target["num_hidden_layers"] = summary["layersAfter"]
        if target.get("layer_types") is not None:
            target["layer_types"] = [target["layer_types"][i] for i in summary["layerOrder"]]
        (staging / "config.json").write_text(json.dumps(config, indent=2), encoding="utf-8")
        for file in COPY_FILES:
            if file != "config.json" and (ckpt.folder / file).is_file():
                shutil.copy2(ckpt.folder / file, staging / file)
        (staging / "layer_stack_report.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
        staging.rename(out)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return summary


def main(argv=None):
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        if args.plan_only:
            summary = plan(args.model, args.ranges)
        else:
            if not args.out:
                parser.error("--out is required unless --plan-only")
            summary = build(args.model, args.ranges, args.out)
    except MergeRefused as error:
        print("REFUSED: %s" % error, file=sys.stderr)
        return 2
    print("%s %d -> %d layers; parameters %d -> %d (+%.1f%%); weights %.1f -> %.1f MiB" % (
        "Plan:" if args.plan_only else "Built:", summary["layersBefore"], summary["layersAfter"], summary["parametersBefore"],
        summary["parametersAfter"], 100 * (summary["parameterGrowthRatio"] - 1),
        summary["weightBytesBefore"] / 2**20, summary["weightBytesAfter"] / 2**20))
    return 0


if __name__ == "__main__":
    sys.exit(main())
