#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Offline CurveTQ expert-matrix prototype. Requires NumPy."""

import argparse
import json
import os
from pathlib import Path
from statistics import NormalDist
import struct
import sys
import tempfile


def _audit(event, _args):
    if event.startswith(("socket.", "subprocess.", "os.exec", "os.spawn", "os.posix_spawn")) or event == "os.system":
        raise PermissionError(f"CurveTQ is offline: {event}")


# Apply before loading numerical dependencies or reading user input.
sys.addaudithook(_audit)

import numpy as np


MAGIC = b"ORVCTQ01"
BLOCK = 64
STRIPE = 256
STATE_BITS = 14
STATE_COUNT = 1 << STATE_BITS
STATE_MASK = STATE_COUNT - 1


def gaussian_table():
    normal = NormalDist()
    quantiles = np.array([normal.inv_cdf((i + 0.5) / 128) for i in range(128)])
    return np.rint(127 * quantiles / quantiles[-1]).astype(np.int8)


def emission_index(window):
    # Use unsigned 32-bit arithmetic for the same wraparound as Metal and Swift.
    window = np.asarray(window, dtype=np.uint32)
    return np.multiply(window ^ (window >> 7), np.uint32(0x9E3779B1)) >> 25


def reverse_ldl(hessian):
    """Factor a symmetric positive-definite matrix as unit-upper U @ diag(D) @ U.T."""
    hessian = np.asarray(hessian, dtype=np.float64)
    if (
        hessian.ndim != 2 or hessian.shape[0] != hessian.shape[1] or hessian.size == 0
        or not np.isfinite(hessian).all() or not np.allclose(hessian, hessian.T, rtol=1e-10, atol=1e-12)
    ):
        raise ValueError("Expert Hessian must be a finite symmetric square matrix")
    cholesky = np.linalg.cholesky(hessian[::-1, ::-1])[::-1, ::-1]
    diagonal = cholesky.diagonal()
    return cholesky / diagonal, np.square(diagonal)


def _fp16_factor(values, *, round_up=False):
    with np.errstate(over="ignore", under="ignore"):
        rounded = np.asarray(values, dtype=np.float16)
        if round_up:
            rounded = np.where(rounded < values, np.nextafter(rounded, np.float16(np.inf)), rounded)
    if not np.isfinite(rounded).all() or (rounded <= 0).any():
        raise ValueError("Scale field exceeds the positive float16 range")
    return rounded


def _scales(absmax):
    # Normalize the row and column-group effects in log space. Zero blocks use residual code zero.
    safe = np.where(absmax > 0, absmax, 1.0)
    logs = np.log(safe)
    row = _fp16_factor(np.exp(logs.mean(axis=1)))
    column = _fp16_factor(np.exp(logs.mean(axis=0) - logs.mean()))
    field = row.astype(np.float32)[:, None] * column.astype(np.float32)[None, :]
    residual = (absmax / field).ravel()
    stripes = _fp16_factor(
        [max(residual[i:i + STRIPE].max() / 15, 2.0 ** -24) for i in range(0, residual.size, STRIPE)],
        round_up=True,
    )
    step = stripes.astype(np.float32).repeat(STRIPE)[:residual.size]
    codes = np.ceil(residual / step).astype(np.uint8)
    # Apply the same float32 multiplication order as the Swift and Metal decoders.
    scales = field.ravel() * (codes.astype(np.float32) * step)
    # A final float32 rounding can land just below the intended absmax.
    bump = ((scales < absmax.ravel()) & (codes < 15)).astype(np.uint8)
    codes += bump
    scales = field.ravel() * (codes.astype(np.float32) * step)
    if (codes > 15).any() or not np.isfinite(scales).all():
        raise ValueError("Invalid scale residual")
    return row, column, stripes, codes, scales.reshape(absmax.shape)


class Trellis:
    def __init__(self, table):
        states = np.arange(STATE_COUNT, dtype=np.uint32)
        discarded = np.arange(4, dtype=np.uint32)[:, None] << STATE_BITS
        windows = states[None, :] | discarded
        self.emit = table[emission_index(windows)].astype(np.float32) / np.float32(127)
        self.emission_cost_values = self.emit.astype(np.float64)
        self.predecessors = windows >> 2
        self.states = states

    def encode(self, target, curvature):
        """Exact block Viterbi with free start and end states."""
        cost = np.zeros(STATE_COUNT, dtype=np.float64)
        trace = np.empty((len(target), STATE_COUNT), dtype=np.uint8)
        for step, (value, weight) in enumerate(zip(target, curvature)):
            scores = cost[self.predecessors] + weight * np.square(value - self.emission_cost_values)
            choice = scores.argmin(axis=0)
            trace[step] = choice
            cost = scores[choice, self.states]

        state = int(cost.argmin())
        codes = np.zeros(BLOCK, dtype=np.uint8)
        decoded = np.empty(len(target), dtype=np.float32)
        for step in range(len(target) - 1, -1, -1):
            predecessor = trace[step, state]
            codes[step] = state & 3
            decoded[step] = self.emit[predecessor, state]
            state = int(self.predecessors[predecessor, state])
        return state, codes, decoded


def quantize(weights, hessian, *, damping=1e-4):
    """Return the packed v1 container and the exact native-layout float32 reconstruction."""
    weights = np.asarray(weights, dtype=np.float64)
    hessian = np.asarray(hessian, dtype=np.float64)
    if weights.ndim != 2 or weights.size == 0 or not np.isfinite(weights).all():
        raise ValueError("Weights must be a finite nonempty expert matrix")
    rows, columns = weights.shape
    if hessian.shape != (columns, columns) or not np.isfinite(damping) or damping < 0:
        raise ValueError("Hessian dimensions or damping do not match the expert matrix")
    feedback, curvature = reverse_ldl(hessian + np.eye(columns) * damping)

    groups = (columns + BLOCK - 1) // BLOCK
    padded = np.pad(weights, ((0, 0), (0, groups * BLOCK - columns)))
    absmax = np.abs(padded).reshape(rows, groups, BLOCK).max(axis=-1)
    row, column, stripes, residuals, scales = _scales(absmax)
    table = gaussian_table()
    trellis = Trellis(table)
    parameters = bytearray(struct.pack("<8sII", MAGIC, rows, columns))
    parameters += table.tobytes()
    for values in (row, column, stripes):
        parameters += values.astype("<f2").tobytes()
    nibble_pairs = np.pad(residuals, (0, len(residuals) % 2)).reshape(-1, 2)
    parameters += (nibble_pairs[:, 0] | (nibble_pairs[:, 1] << 4)).tobytes()

    corrected = weights.copy()
    reconstructed = np.zeros_like(weights, dtype=np.float32)
    blocks = [b""] * (rows * groups)
    shifts = np.arange(30, -1, -2, dtype=np.uint32)
    for group in range(groups):
        start = group * BLOCK
        end = min(start + BLOCK, columns)
        for r in range(rows):
            scale = scales[r, group]
            if scale == 0:
                blocks[r * groups + group] = bytes(18)
                continue
            state, codes, values = trellis.encode(corrected[r, start:end] / scale, curvature[start:end])
            words = np.bitwise_or.reduce(codes.reshape(4, 16).astype(np.uint32) << shifts, axis=1)
            blocks[r * groups + group] = struct.pack("<H4I", state, *words)
            reconstructed[r, start:end] = values * scale

        # Propagate original-minus-decoded residuals using the unit-upper Hessian factor.
        error = weights[:, start:end] - reconstructed[:, start:end]
        corrected[:, end:] += error @ feedback[start:end, end:]
    return bytes(parameters) + b"".join(blocks), reconstructed


def group_scalar_baselines(weights):
    """Group-64 min/max affine and row 2271's (code - 1) * scale Q2_0."""
    affine = np.empty_like(weights)
    q2 = np.empty_like(weights)
    levels = np.arange(-1, 3)
    for lo in range(0, weights.shape[1], BLOCK):
        end = lo + BLOCK
        group = weights[:, lo:end]
        minimum = group.min(axis=1, keepdims=True)
        step = (group.max(axis=1, keepdims=True) - minimum) / 3
        safe = np.where(step > 0, step, 1)
        # Round the on-disk affine scale and offset before selecting a stored code.
        stored_step = step.astype(np.float16).astype(np.float64)
        stored_min = minimum.astype(np.float16).astype(np.float64)
        code = np.clip(np.rint((group - stored_min) / np.where(stored_step > 0, stored_step, safe)), 0, 3)
        affine[:, lo:end] = stored_min + stored_step * code

        # Try robust clipping scales and keep the lowest-error representable block.
        maxabs = np.abs(group).max(axis=1, keepdims=True)
        best = np.full(len(group), np.inf)
        magnitudes = np.linspace(0.2, 1.25, 22)
        for fraction in np.concatenate((magnitudes, -magnitudes)):
            scale = (maxabs * fraction).astype(np.float16).astype(np.float64)
            codebook = scale[..., None] * levels
            choice = np.argmin(np.abs(group[..., None] - codebook), axis=-1)
            approx = scale * levels[choice]
            error = np.square(group - approx).sum(axis=1)
            better = error < best
            q2[better, lo:end] = approx[better]
            best[better] = error[better]
    return affine, q2


def synthetic_expert(seed=1704, rows=32, columns=512):
    rng = np.random.default_rng(seed)
    loading = rng.normal(size=(columns, 6)) * 0.13
    hessian = loading @ loading.T + np.diag(np.geomspace(0.08, 2.0, columns))
    weights = rng.standard_t(3.5, size=(rows, columns))
    weights += 0.65 * rng.normal(size=(rows, 6)) @ loading.T
    weights *= np.geomspace(0.2, 0.75, rows)[:, None]
    return weights, hessian


def distortion(weights, decoded, hessian):
    error = weights - decoded
    norms = np.linalg.norm(weights) * np.linalg.norm(decoded)
    cosine = np.sum(weights * decoded) / norms if norms else float(not np.any(error))
    return {
        "hessian_distortion": float(np.sum((error @ hessian) * error)),
        "frobenius_mse": float(np.square(error).mean()),
        "cosine_error": float(1 - cosine),
    }


def compare(weights, hessian):
    pack, decoded = quantize(weights, hessian)
    affine, q2 = group_scalar_baselines(weights)
    blocks = weights.shape[0] * ((weights.shape[1] + BLOCK - 1) // BLOCK)
    return pack, {
        name: {**distortion(weights, matrix, hessian), "bits_per_weight": 8 * size / weights.size}
        for name, matrix, size in (
            ("curvetq", decoded, len(pack)),
            ("affine_2bit", affine, blocks * 20),
            ("q2_0", q2, blocks * 18),
        )
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    encode = commands.add_parser("quantize", help="Encode local weights and Hessian from a .npz archive")
    encode.add_argument("input", type=Path)
    encode.add_argument("output", type=Path)
    benchmark = commands.add_parser("compare", help="Compare deterministic synthetic experts")
    benchmark.add_argument("--seed", type=int, default=1704)
    benchmark.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.command == "quantize":
        with np.load(args.input, allow_pickle=False) as inputs:
            packed, _ = quantize(inputs["weights"], inputs["hessian"])
    else:
        packed, metrics = compare(*synthetic_expert(args.seed))
        print(json.dumps(metrics, indent=2, sort_keys=True))
    if args.output is not None:
        # Publish a complete pack in one step and refuse to overwrite an existing expert.
        with tempfile.NamedTemporaryFile(dir=args.output.parent) as output:
            output.write(packed)
            output.flush()
            os.link(output.name, args.output)


if __name__ == "__main__":
    main()
