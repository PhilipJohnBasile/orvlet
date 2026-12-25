#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Reproduce the native GELU coefficients; a development reference, never app inference."""

import argparse
import json
import math
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    import numpy as np
    from numpy.polynomial import Chebyshev, Polynomial

    segments = []
    for low, high in [(0, 1), (1, 2), (2, 4), (4, 8), (8, 16)]:
        # Fit erfcx(t), whose smooth tail avoids cancellation in 1 + erf(-t).
        u = np.cos(np.pi * (np.arange(128) + 0.5) / 128)
        t = (low + high) / 2 + u * (high - low) / 2
        values = np.array([math.erfc(float(x)) * math.exp(float(x * x)) for x in t])
        coefficients = Chebyshev.fit(u, values, 12, domain=[-1, 1]).convert(kind=Polynomial).coef
        points = np.linspace(-1, 1, 10001)
        actual = np.polynomial.polynomial.polyval(points.astype(np.float32), coefficients.astype(np.float32))
        t = (low + high) / 2 + points * (high - low) / 2
        expected = np.array([math.erfc(float(x)) * math.exp(float(x * x)) for x in t])
        relative_error = float(np.max(np.abs((actual - expected) / expected)))
        if relative_error > 0.0000002:
            raise RuntimeError("Generated float32 polynomial exceeds the fixed development bound")
        segments.append({"low": low, "high": high, "coefficients": coefficients.tolist(),
            "metalLiterals": [f"{c:.10e}f" for c in coefficients],
            "gridPoints": len(points), "maximumRelativeError": relative_error})
    args.output.write_text(json.dumps({"numpy": np.__version__, "segments": segments}, indent=2) + "\n")


if __name__ == "__main__":
    main()
