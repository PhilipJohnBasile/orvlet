# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Pure scoring and LoRA arithmetic checks for the audio adapter worker (row 1558)."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import orvlet_audio_train_v153_row1558 as worker  # noqa: E402


class ScoringTests(unittest.TestCase):
    def test_normalise_drops_case_and_punctuation_but_keeps_apostrophes(self):
        self.assertEqual(worker.normalise("Mr. Quilter's  GOSPEL, now!"), "mr quilter's gospel now")

    def test_edit_distance(self):
        self.assertEqual(worker.edit_distance("the cat sat".split(), "the cat sat down".split()), 1)
        self.assertEqual(worker.edit_distance([], "a b".split()), 2)

    def test_wer_counts_normalised_and_exact(self):
        refs, hyps = ["the cat sat"], ["The cat sat down."]
        self.assertEqual(worker.wer_counts(refs, hyps, True), (1, 3))
        self.assertEqual(worker.wer_counts(refs, hyps, False), (2, 3))


class AudioInspectionTests(unittest.TestCase):
    def _wav(self, directory, name, rate, channels):
        import struct
        import wave

        path = str(Path(directory) / name)
        with wave.open(path, "wb") as w:
            w.setnchannels(channels)
            w.setsampwidth(2)
            w.setframerate(rate)
            w.writeframes(struct.pack("<h", 0) * (rate // 10 * channels))
        return path

    def test_inspection_reports_the_real_header_and_load_rejects_mismatches(self):
        try:
            import miniaudio  # noqa: F401
            import numpy  # noqa: F401
        except ImportError:
            self.skipTest("miniaudio is not installed in this interpreter")
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            good = self._wav(d, "good.wav", 16000, 1)
            bad_rate = self._wav(d, "rate.wav", 8000, 2)
            self.assertEqual(
                worker.inspect_file(good),
                {"container": "wav", "sampleRateHz": 16000, "channels": 1, "durationSec": 0.1, "numFrames": 1600},
            )
            self.assertEqual(worker.inspect_file(bad_rate)["sampleRateHz"], 8000)
            self.assertEqual(worker.inspect_file(bad_rate)["channels"], 2)
            self.assertEqual(worker.load_audio(good).shape[0], 1600)
            with self.assertRaises(ValueError):
                worker.load_audio(bad_rate)


    def test_clip_error_counts_are_per_clip_and_sum_to_the_split_counts(self):
        counts = worker.clip_error_counts("the cat sat", "The cat sat down.")
        self.assertEqual(counts, {"referenceWords": 3, "normalizedErrors": 1, "exactReferenceWords": 3, "exactErrors": 2})

    def test_inspect_audio_reports_garbage_empty_and_truncated_files_per_clip(self):
        try:
            import miniaudio  # noqa: F401
            import numpy  # noqa: F401
        except ImportError:
            self.skipTest("miniaudio is not installed in this interpreter")
        import json
        import os
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            good = self._wav(d, "good.wav", 16000, 1)
            with open(good, "rb") as f:
                data = f.read()
            truncated = str(Path(d) / "truncated.wav")
            with open(truncated, "wb") as f:
                f.write(data[: len(data) // 2])  # header still claims 1600 frames
            garbage = str(Path(d) / "garbage.flac")
            with open(garbage, "wb") as f:
                f.write(os.urandom(4000))
            empty = str(Path(d) / "empty.wav")
            open(empty, "wb").close()
            split = str(Path(d) / "clips.jsonl")
            with open(split, "w", encoding="utf-8") as f:
                for name, path in (("good", good), ("truncated", truncated), ("garbage", garbage), ("empty", empty)):
                    f.write(json.dumps({"id": name, "audio": path}) + "\n")
            report = str(Path(d) / "report.json")
            worker.REPORT_PATH = report
            try:
                self.assertEqual(worker.cmd_inspect_audio(type("A", (), {"split": split})()), 0)
            finally:
                worker.REPORT_PATH = None
            with open(report, encoding="utf-8") as f:
                result = json.load(f)
            self.assertEqual(sorted(result["clips"]), ["good"])
            self.assertEqual(sorted(result["errors"]), ["empty", "garbage", "truncated"])
            self.assertIn("truncated", result["errors"]["truncated"])


class LoraFusionTests(unittest.TestCase):
    def test_fused_weight_matches_adapted_forward(self):
        try:
            import mlx.core as mx
            import mlx.nn as nn
        except ImportError:
            self.skipTest("mlx is not installed in this interpreter")
        # The GPU matmul may use reduced-precision accumulation; the identity is checked on the CPU.
        mx.set_default_device(mx.cpu)
        lora_cls = worker.make_lora_class(mx, nn)
        base = nn.Linear(6, 4)
        mod = lora_cls(base, rank=2, scale=2.0, seed=3)
        mod.lora_b = mx.random.normal(mod.lora_b.shape)
        x = mx.random.normal((3, 6))
        adapted = mod(x)
        fused = x @ mod.fused_weight().T + base.bias
        self.assertTrue(mx.allclose(adapted, fused, atol=1e-5).item())


if __name__ == "__main__":
    unittest.main()
