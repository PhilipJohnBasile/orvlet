#!/usr/bin/env python3
"""Writes the Prism Hadamard reference fixture that NativePrismHadamardTests compares against.

The reference is a Prism Hadamard pack's own bundled Python runtime (its `runtime/` folder):
`codec.transcode` packs ternary PQ2_0 blocks into MLX affine 2-bit words, `runtime.fwht` is the
signed block Hadamard transform and `runtime.Packed` the packed linear and embedding. Nothing from
that runtime is copied into Orvlet; this script only imports it and records its outputs.

Inputs come from closed-form integer formulas that the Swift test repeats exactly (every value is
exact in float16), so the fixture stores only outputs, as base64 little-endian float32.

usage: make_prism_hadamard_fixture.py <pack>/runtime <output.json>
"""
import base64
import hashlib
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, sys.argv[1])
import mlx.core as mx  # noqa: E402
from codec import transcode, unpack  # noqa: E402
from runtime import Packed, fwht  # noqa: E402


def inputs(rows, width):
    return np.array([[((r * 131 + i * 37 + (i * i) % 113) % 1999 - 999) / 256 for i in range(width)]
                     for r in range(rows)], dtype=np.float32)


def signs(width):
    return np.array([1.0 if (i * 7 + (i // 3) * 5 + (i * i) % 11) % 2 == 0 else -1.0 for i in range(width)],
                    dtype=np.float32)


def codes(rows, width):
    return np.array([[(r * 5 + i * 3 + (i * i) % 7) % 3 for i in range(width)] for r in range(rows)],
                    dtype=np.uint32)


def scales(rows, width):
    return np.array([[((r * 13 + g * 7) % 61 + 4) / 2048 for g in range(width // 128)] for r in range(rows)],
                    dtype=np.float16)


def pq2_raw(code, scale):
    """PQ2_0 blocks: a float16 scale, then 128 two-bit codes, element 16w+i at bits 2i of word w."""
    rows, width = code.shape
    out = bytearray()
    for r in range(rows):
        for g in range(width // 128):
            out += scale[r, g].tobytes()
            words = np.zeros(8, dtype=np.uint32)
            for j in range(128):
                words[j // 16] |= np.uint32(code[r, g * 128 + j]) << np.uint32(2 * (j % 16))
            out += words.astype("<u4").tobytes()
    return bytes(out)


def packed(rows, width):
    weight, scale, bias = transcode(pq2_raw(codes(rows, width), scales(rows, width)), (rows, width), "PQ2_0")
    assert np.array_equal(scale, scales(rows, width)) and np.array_equal(bias, -scale)
    return weight, scale, bias


def b64(array):
    return base64.b64encode(np.ascontiguousarray(np.array(array).astype("<f4")).tobytes()).decode()


def evaluated(array):
    mx.eval(array)
    return np.array(array.astype(mx.float32))


fixture = {"generator": "Tests/scripts/make_prism_hadamard_fixture.py", "mlx": mx.__version__,
           "transforms": [], "linears": [], "embeddings": []}
for block, width, rows in [(1024, 2048, 2), (512, 1536, 1)]:
    x = inputs(rows, width)
    s = mx.array(signs(width))
    for dtype in ("float32", "float16"):
        xa = mx.array(x).astype(getattr(mx, dtype))
        fixture["transforms"].append({
            "block": block, "width": width, "rows": rows, "dtype": dtype,
            "forward": b64(evaluated(fwht(xa, block, s))),
            "inverse": b64(evaluated(fwht(xa, block, s, inverse=True))),
        })

rows, width, block = 8, 2048, 1024
weight, scale, bias = packed(rows, width)
layer = Packed((weight, scale, bias), block, mx.array(signs(width)), False, mx.float16)
for shape in ([2, width], [1, 3, width], [1, width]):
    count = int(np.prod(shape[:-1]))
    x = inputs(count, width).reshape(shape)
    for dtype in ("float32", "float16"):
        y = layer(mx.array(x).astype(getattr(mx, dtype)))
        fixture["linears"].append({"rows": rows, "width": width, "block": block, "input_shape": shape,
                                   "dtype": dtype, "output_dtype": str(y.dtype).split(".")[-1],
                                   "output": b64(evaluated(y))})
fixture["linear_weight_sha256"] = hashlib.sha256(np.ascontiguousarray(weight).astype("<u4").tobytes()).hexdigest()
fixture["linear_dequantized_sha256"] = hashlib.sha256(
    np.ascontiguousarray(unpack(weight, scale, bias)).astype("<f4").tobytes()).hexdigest()

table_rows = 6
weight, scale, bias = packed(table_rows, width)
table = Packed((weight, scale, bias), block, mx.array(signs(width)), True, mx.float16)
indices = [5, 0, 3]
y = table(mx.array(indices))
fixture["embeddings"].append({"rows": table_rows, "width": width, "block": block, "indices": indices,
                              "output_dtype": str(y.dtype).split(".")[-1], "output": b64(evaluated(y))})
Path(sys.argv[2]).write_text(json.dumps(fixture, indent=1) + "\n")
print("wrote", sys.argv[2])
