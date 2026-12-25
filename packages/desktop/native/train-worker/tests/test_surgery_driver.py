# SPDX-License-Identifier: Apache-2.0
"""Model surgery driver (specs/model-surgery-surface.md): JSON events for preview, build and the engine's own refusals."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from safetensors.numpy import save_file

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import orvlet_surgery as sg  # noqa: E402
from test_layer_stack_row2789 import make  # noqa: E402


def run(root, cfg):
    path = Path(root) / "cfg.json"
    path.write_text(json.dumps(cfg))
    done = subprocess.run([sys.executable, str(HERE / "orvlet_surgery.py"), str(path)], capture_output=True, text=True, cwd=root)
    events = [json.loads(line) for line in done.stdout.splitlines() if line.startswith("{")]
    return done.returncode, events


class Driver(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def test_stack_preview_then_build(self):
        src = make(self.root)
        code, events = run(self.root, {"kind": "stack", "preview": True, "model": src, "ranges": [[0, 3], [1, 3]]})
        self.assertEqual(code, 0)
        result = events[-1]["result"]
        self.assertEqual((result["stack"]["layersBefore"], result["stack"]["layersAfter"]), (3, 5))
        self.assertFalse((Path(self.root) / "out").exists())
        code, events = run(self.root, {"kind": "stack", "preview": False, "model": src, "ranges": [[0, 3], [1, 3]], "out": str(Path(self.root) / "out")})
        self.assertEqual(code, 0)
        self.assertTrue((Path(self.root) / "out" / "model.safetensors").is_file())
        code, events = run(self.root, {"kind": "stack", "preview": False, "model": src, "ranges": [[0, 3]], "out": str(Path(self.root) / "out")})
        self.assertEqual((code, events[-1]["event"]), (2, "error"))

    def test_merge_preview_build_and_shape_refusal(self):
        a, b = make(self.root, "a"), make(self.root, "b")
        cfg = {"kind": "merge", "preview": True, "models": [a, b], "method": "linear"}
        code, events = run(self.root, cfg)
        self.assertEqual(code, 0)
        self.assertEqual(events[-1]["result"]["merge"]["modelCount"], 2)
        out = str(Path(self.root) / "merged")
        code, events = run(self.root, {**cfg, "preview": False, "out": out})
        self.assertEqual(code, 0)
        self.assertTrue((Path(out) / "merge_report.json").is_file())
        odd = make(self.root, "odd", extra={"model.norm.weight": np.ones(5, dtype=np.float32)})
        code, events = run(self.root, {**cfg, "models": [a, odd]})
        self.assertEqual((code, events[-1]["event"]), (2, "error"))
        self.assertIn("model.norm.weight", events[-1]["message"])

    def test_search_without_a_scorable_tokenizer_errors_and_writes_nothing(self):
        a, b = make(self.root, "sa"), make(self.root, "sb", extra={"model.norm.weight": np.full(4, 3.0, dtype=np.float32)})
        data = Path(self.root) / "held.jsonl"
        data.write_text('{"text": "x"}\n')
        out = str(Path(self.root) / "searched")
        code, events = run(self.root, {"kind": "search", "models": [a, b], "dataset": str(data), "out": out, "methods": ["linear"], "seed": 1,
                                       "maxCandidates": 2, "maxSeconds": 30})
        # the tiny fixture has no real tokenizer, so the scorer cannot start: the user sees an error and nothing is written
        self.assertEqual(events[-1]["event"], "error")
        self.assertFalse(Path(out).exists())

    def test_context_and_vocab_refusals_are_engine_messages(self):
        src = make(self.root, "src")
        (Path(self.root) / "t.txt").write_text("alpha beta gamma. " * 40)
        code, events = run(self.root, {"kind": "context", "preview": False, "model": src, "out": str(Path(self.root) / "ctx"), "method": "yarn",
                                       "factor": 1, "length": 4096, "text": str(Path(self.root) / "t.txt"), "minNeedleAccuracy": 0.5, "maxPerplexityRatio": 2})
        self.assertEqual((code, events[-1]["event"]), (2, "error"))
        self.assertIn("initialize_rope", events[-1]["message"])
        code, events = run(self.root, {"kind": "vocab", "preview": False, "operation": "extend", "model": src, "out": str(Path(self.root) / "v"), "tokens": []})
        self.assertEqual((code, events[-1]["event"]), (2, "error"))
        self.assertIn("tokenizer.json", events[-1]["message"])
        self.assertFalse((Path(self.root) / "v").exists())


if __name__ == "__main__":
    unittest.main()
