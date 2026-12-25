# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Pure parts of the Core ML palettization worker (specs/coreml-palettization-row-1185.md): job
validation, the deterministic held-out split, mean pooling and the Spearman statistic. Needs numpy
only; no coremltools, torch or model."""

import json
import os
import sys
import tempfile
import unittest

WORKER = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, WORKER)

import orvlet_coreml_palettize as palettize  # noqa: E402

try:
    import numpy as np
except ImportError:  # pragma: no cover - the add-on always has numpy
    np = None


class JobValidation(unittest.TestCase):
    def job(self, **overrides):
        base = {"sourceDirectory": "/src", "outputDirectory": "/out/new", "textPath": "/text.txt", "mode": "ptq", "bits": 4, "groupSize": 32}
        base.update(overrides)
        return base

    def test_accepts_both_modes_with_defaults(self):
        settings = palettize.validate_job(self.job())
        self.assertEqual(settings["mode"], "ptq")
        self.assertEqual(settings["steps"], 40)
        trained = palettize.validate_job(self.job(mode="trainingAware", steps=40, groupSize=0))
        self.assertEqual((trained["steps"], trained["groupSize"]), (40, 0))

    def test_refuses_foreign_values(self):
        for bad in (
            {"mode": "kmeans"},
            {"bits": 5},
            {"bits": True},
            {"groupSize": 8},
            {"steps": 0},
            {"steps": 5001},
            {"textPath": "relative.txt"},
            {"outputDirectory": "/src/inside"},
        ):
            with self.assertRaises(ValueError, msg=str(bad)):
                palettize.validate_job(self.job(**bad))

    def test_refuses_an_existing_output(self):
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaises(ValueError):
                palettize.validate_job(self.job(outputDirectory=folder))


class Sentences(unittest.TestCase):
    def test_split_holds_out_every_fifth_line_deterministically(self):
        lines = ["s%d" % i for i in range(23)]
        train, holdout = palettize.split_sentences(lines)
        self.assertEqual(holdout, ["s0", "s5", "s10", "s15", "s20"])
        self.assertEqual(len(train), 18)
        self.assertFalse(set(train) & set(holdout))
        self.assertEqual(palettize.split_sentences(lines), (train, holdout))

    def test_reads_non_empty_lines_and_needs_ten(self):
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as handle:
            handle.write("\n".join(["a sentence"] * 9 + ["", "   "]) + "\n")
        try:
            with self.assertRaises(ValueError):
                palettize.read_sentences(handle.name)
            with open(handle.name, "a", encoding="utf-8") as more:
                more.write("the tenth\n")
            self.assertEqual(len(palettize.read_sentences(handle.name)), 10)
        finally:
            os.unlink(handle.name)


@unittest.skipIf(np is None, "numpy is not installed")
class Statistics(unittest.TestCase):
    def test_spearman_and_pooling(self):
        self.assertAlmostEqual(palettize.spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1.0)
        self.assertAlmostEqual(palettize.spearman([1, 2, 3, 4], [40, 30, 20, 10]), -1.0)
        self.assertAlmostEqual(palettize.spearman([1, 1, 2, 2], [1, 1, 2, 2]), 1.0)
        hidden = np.array([[[3.0, 0.0], [1.0, 0.0], [100.0, 100.0]]])
        pooled = palettize.pooled(hidden, np.array([[1, 1, 0]]))
        self.assertEqual(pooled.shape, (1, 2))
        self.assertAlmostEqual(float(pooled[0, 0]), 1.0)
        self.assertAlmostEqual(float(pooled[0, 1]), 0.0)
        quality = palettize.quality([[1.0, 0.0], [0.0, 1.0], [0.6, 0.8]], [[1.0, 0.0], [0.0, 1.0], [0.6, 0.8]])
        self.assertEqual(quality["sentences"], 3)
        self.assertAlmostEqual(quality["meanCosineToFp32"], 1.0)
        self.assertAlmostEqual(quality["pairwiseSpearman"], 1.0)

    def test_report_is_json_serializable(self):
        quality = palettize.quality([[1.0, 0.0]], [[0.0, 1.0]])
        self.assertIsNone(quality["pairwiseSpearman"])
        json.dumps(quality)


if __name__ == "__main__":
    unittest.main()
