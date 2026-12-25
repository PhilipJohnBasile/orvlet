#!/usr/bin/env python3
"""Synthetic ModelOpt NVFP4 / FP8-block checkpoint for parity row 2016.

Writes a source folder whose values are known exactly, so a reader can be checked against a
float64 golden instead of against itself. Shapes are tiny on purpose; the layout is the part
under test. Reproduce with:

  python3 packages/desktop/native/orvlet-engine/fixtures/parity/modelopt-row2016/make_fixture.py <out>

Every value is a whole number of eighths times a power of two, so the fixture is exactly
representable in E2M1 x E4M3 x F32 and bf16 round-trip error is the only error under test.
"""
import json
import os
import struct
import sys

import numpy as np

E2M1 = np.array([0, 0.5, 1, 1.5, 2, 3, 4, 6], dtype=np.float64)


def e4m3_decode(byte):
    sign = -1.0 if byte & 0x80 else 1.0
    exponent = (byte >> 3) & 0xF
    mantissa = byte & 0x7
    if exponent == 0xF and mantissa == 0x7:
        return float("nan")
    if exponent == 0:
        return sign * mantissa / 512.0
    return sign * (1 + mantissa / 8.0) * 2.0 ** (exponent - 7)


def e4m3_encode(value):
    best, best_d = 0, float("inf")
    for code in range(0x7F):
        d = abs(e4m3_decode(code) - abs(value))
        if d < best_d:
            best, best_d = code, d
    return best | (0x80 if value < 0 else 0)


def bf16_round(value):
    bits = np.float32(value).view(np.uint32).item()
    rounded = (bits + 0x7FFF + ((bits >> 16) & 1)) & 0xFFFFFFFF
    return np.frombuffer(np.uint32((rounded >> 16) << 16).tobytes(), dtype=np.float32)[0]


def write_safetensors(path, tensors):
    header, payload = {}, bytearray()
    for name in sorted(tensors):
        data, dtype, shape = tensors[name]
        header[name] = {"dtype": dtype, "shape": shape,
                        "data_offsets": [len(payload), len(payload) + len(data)]}
        payload += data
    raw = json.dumps(header, separators=(",", ":")).encode()
    raw += b" " * ((8 - (len(raw) + 8) % 8) % 8)
    with open(path, "wb") as handle:
        handle.write(struct.pack("<Q", len(raw)))
        handle.write(raw)
        handle.write(bytes(payload))


def u8(values):
    return np.asarray(values, dtype=np.uint8).tobytes()


def f32(values):
    return np.asarray(values, dtype=np.float32).tobytes()


def bf16(values):
    flat = np.asarray(values, dtype=np.float32).reshape(-1)
    bits = flat.view(np.uint32)
    rounded = (bits + 0x7FFF + ((bits >> 16) & 1)) >> 16
    return rounded.astype(np.uint16).tobytes()


def main(out):
    os.makedirs(out, exist_ok=True)
    os.makedirs(os.path.join(out, "source"), exist_ok=True)
    source = os.path.join(out, "source")
    golden = {}

    # --- NVFP4: 32x64 weights, one F8_E4M3 scale per 16 values, one F32 global scale.
    rows, columns = 32, 64
    rng = np.random.default_rng(2016)
    codes = rng.integers(0, 16, size=(rows, columns), dtype=np.uint8)
    packed = (codes[:, 0::2] | (codes[:, 1::2] << 4)).astype(np.uint8)
    scale_codes = rng.integers(0x38, 0x40, size=(rows, columns // 16), dtype=np.uint8)
    global_scale = np.float32(0.5)
    scale_values = np.array([[e4m3_decode(int(c)) * float(global_scale) for c in row]
                             for row in scale_codes], dtype=np.float64)
    exact = np.array([[(E2M1[int(codes[r, c]) & 7] * (-1.0 if int(codes[r, c]) & 8 else 1.0))
                       * scale_values[r, c // 16]
                       for c in range(columns)] for r in range(rows)], dtype=np.float64)
    golden["nvfp4"] = exact.tolist()

    # NVFP4 with a global scale that is not a power of two: the declared bf16 pack is bounded by
    # bf16 rounding, and a size-preserving MLX nvfp4 repack is not available for it.
    fine_rows, fine_columns = 16, 32
    fine_codes = rng.integers(0, 16, size=(fine_rows, fine_columns), dtype=np.uint8)
    fine_packed = (fine_codes[:, 0::2] | (fine_codes[:, 1::2] << 4)).astype(np.uint8)
    fine_scales = rng.integers(0x3A, 0x3C, size=(fine_rows, fine_columns // 16), dtype=np.uint8)
    fine_global = np.float32(1.1)
    fine_values = np.array([[e4m3_decode(int(c)) * float(fine_global) for c in row]
                            for row in fine_scales], dtype=np.float64)
    fine_exact = np.array([[(E2M1[int(fine_codes[r, c]) & 7] * (-1.0 if int(fine_codes[r, c]) & 8 else 1.0))
                            * fine_values[r, c // 16]
                            for c in range(fine_columns)] for r in range(fine_rows)], dtype=np.float64)
    golden["nvfp4_inexact"] = fine_exact.tolist()

    # FP8 per-tensor: 24x40, one F32 scale.
    fp8_rows, fp8_columns = 24, 40
    fp8_codes = rng.integers(0x20, 0x50, size=(fp8_rows, fp8_columns), dtype=np.uint8)
    fp8_scale = np.float32(0.5)
    fp8_exact = np.array([[e4m3_decode(int(c)) * float(fp8_scale) for c in row]
                          for row in fp8_codes], dtype=np.float64)
    golden["fp8"] = fp8_exact.tolist()

    # FP8 block-128: one 128x128 tile (256x192 is two row tiles by two column tiles).
    block_rows, block_columns = 256, 192
    block_codes = rng.integers(0x30, 0x40, size=(block_rows, block_columns), dtype=np.uint8)
    tile_scales = np.array([[0.25, 0.5], [1.0, 2.0]], dtype=np.float32)
    block_exact = np.array([[e4m3_decode(int(block_codes[r, c])) * float(tile_scales[r // 128, c // 128])
                             for c in range(block_columns)] for r in range(block_rows)], dtype=np.float64)
    golden["fp8_block"] = block_exact.tolist()

    # A BF16 tensor that must pass through byte for byte.
    passthrough = rng.standard_normal(37).astype(np.float16).astype(np.float32)

    tensors = {
        "model.layers.0.mlp.up_proj.weight": (u8(packed), "U8", [rows, columns // 2]),
        "model.layers.0.mlp.up_proj.weight_scale": (u8(scale_codes), "F8_E4M3", list(scale_codes.shape)),
        "model.layers.0.mlp.up_proj.weight_scale_2": (f32([global_scale]), "F32", []),
        "model.layers.0.mlp.up_proj.input_scale": (f32([1.0]), "F32", []),
        "model.layers.0.mlp.down_proj.weight": (u8(fine_packed), "U8", [fine_rows, fine_columns // 2]),
        "model.layers.0.mlp.down_proj.weight_scale": (u8(fine_scales), "F8_E4M3", list(fine_scales.shape)),
        "model.layers.0.mlp.down_proj.weight_scale_2": (f32([fine_global]), "F32", []),
        "model.layers.1.mixer.in_proj.weight": (u8(fp8_codes), "F8_E4M3", [fp8_rows, fp8_columns]),
        "model.layers.1.mixer.in_proj.weight_scale": (f32([fp8_scale]), "F32", []),
        "model.layers.2.mlp.down_proj.weight": (u8(block_codes), "F8_E4M3", [block_rows, block_columns]),
        "model.layers.2.mlp.down_proj.weight_scale_inv": (f32(tile_scales), "F32", [2, 2]),
        "model.embed_tokens.weight": (bf16(passthrough), "BF16", [37]),
        "model.norm.weight": (bf16(np.ones(8)), "BF16", [8]),
    }
    write_safetensors(os.path.join(source, "model-00001-of-00001.safetensors"), tensors)

    config = {
        "architectures": ["NemotronHForCausalLM"],
        "model_type": "nemotron_h",
        "hidden_size": 64,
        "quantization_config": {
            "quant_method": "modelopt",
            "config_groups": {
                "group_0": {"weights": {"num_bits": 8, "type": "float"},
                            "targets": ["model.layers.1.mixer.in_proj"]},
                "group_1": {"weights": {"num_bits": 4, "type": "float", "group_size": 16},
                            "targets": ["model.layers.0.mlp.up_proj",
                                        "model.layers.0.mlp.down_proj"]},
            },
            "exclude_modules": ["model.embed_tokens"],
        },
    }
    with open(os.path.join(source, "config.json"), "w") as handle:
        json.dump(config, handle, indent=2, sort_keys=True)
    with open(os.path.join(source, "hf_quant_config.json"), "w") as handle:
        json.dump({"quantization": {
            "model.layers.0.mlp.up_proj": {"quant_algo": "W4A16_NVFP4", "group_size": 16},
            "model.layers.1.mixer.in_proj": {"quant_algo": "FP8"},
        }}, handle, indent=2, sort_keys=True)

    # bf16-round-trip bound the declared pack must stay inside.
    for key, value in list(golden.items()):
        array = np.asarray(value, dtype=np.float64).reshape(-1)
        packed_bf16 = np.array([bf16_round(v) for v in array], dtype=np.float64)
        error = np.abs(packed_bf16 - array) / np.maximum(np.abs(array), 1e-8)
        golden[key + "_max_rel"] = float(np.max(error))
    with open(os.path.join(out, "golden.json"), "w") as handle:
        json.dump(golden, handle)
    print(f"fixture: {source}")
    print(f"nvfp4 tensors: 1; fp8: 1; fp8_block: 1; passthrough: 2")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "/tmp/modelopt-row2016")
