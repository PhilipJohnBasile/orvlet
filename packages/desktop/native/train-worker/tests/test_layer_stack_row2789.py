# SPDX-License-Identifier: Apache-2.0
"""Row 2789: layer stacking on synthetic checkpoints (plan, renumbering, config, refusals, atomic output)."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from safetensors.numpy import load_file, save_file

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orvlet_layer_stack as ls

CONFIG = {"model_type": "tiny", "hidden_size": 4, "num_hidden_layers": 3, "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 2}


def make(root, name="src", layers=3, config=None, extra=None, dtype=np.float32):
    folder = Path(root) / name
    folder.mkdir()
    cfg = dict(config or CONFIG)
    cfg.setdefault("num_hidden_layers", layers)
    (folder / "config.json").write_text(json.dumps(cfg))
    (folder / "tokenizer.json").write_text("tok")
    tensors = {"model.embed_tokens.weight": np.arange(8, dtype=dtype).reshape(2, 4), "model.norm.weight": np.ones(4, dtype=dtype)}
    for i in range(layers):
        tensors["model.layers.%d.attn.w" % i] = np.full((2, 2), i + 1, dtype=dtype)
        tensors["model.layers.%d.mlp.w" % i] = np.full((3,), 10 * (i + 1), dtype=dtype)
    tensors.update(extra or {})
    save_file(tensors, str(folder / "model.safetensors"))
    return str(folder)


class Stack(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def test_plan_growth_without_writing(self):
        src = make(self.root)
        before = sorted(p.name for p in Path(self.root).iterdir())
        p = ls.plan(src, [[0, 3], [1, 3]])
        self.assertEqual(sorted(p.name for p in Path(self.root).iterdir()), before)
        self.assertEqual(p["layersAfter"], 5)
        self.assertEqual(p["layerOrder"], [0, 1, 2, 1, 2])
        per_layer = 4 + 3
        self.assertEqual(p["parametersBefore"], 8 + 4 + 3 * per_layer)
        self.assertEqual(p["parameterGrowth"], 2 * per_layer)
        self.assertEqual(p["weightByteGrowth"], 2 * per_layer * 4)
        self.assertEqual(p["kvCacheBytesPerTokenBefore"], 2 * 1 * 2 * 2 * 3)
        self.assertEqual(p["kvCacheBytesPerTokenAfter"], 2 * 1 * 2 * 2 * 5)

    def test_build_renumbers_and_matches_plan(self):
        src = make(self.root)
        out = str(Path(self.root) / "out")
        p = ls.build(src, [[0, 2], [1, 3], [0, 1]], out)
        tensors = load_file(str(Path(out) / "model.safetensors"))
        self.assertEqual(p["layersAfter"], 5)
        order = [0, 1, 1, 2, 0]
        self.assertEqual(len([n for n in tensors if ".layers." in n]), 2 * 5)
        for new, old in enumerate(order):
            np.testing.assert_array_equal(tensors["model.layers.%d.attn.w" % new], np.full((2, 2), old + 1))
            np.testing.assert_array_equal(tensors["model.layers.%d.mlp.w" % new], np.full((3,), 10 * (old + 1)))
        np.testing.assert_array_equal(tensors["model.embed_tokens.weight"], np.arange(8).reshape(2, 4))
        self.assertEqual(sum(t.size for t in tensors.values()), p["parametersAfter"])
        self.assertEqual((Path(out) / "model.safetensors").stat().st_size > p["weightBytesAfter"], True)
        self.assertEqual(json.loads((Path(out) / "config.json").read_text())["num_hidden_layers"], 5)
        self.assertEqual((Path(out) / "tokenizer.json").read_text(), "tok")
        self.assertTrue((Path(out) / "layer_stack_report.json").is_file())

    def test_bf16_bytes_preserved(self):
        # dtype is preserved byte for byte (F16 stands in for BF16, which numpy cannot write)
        src16 = make(self.root, "s16", dtype=np.float16)
        out = str(Path(self.root) / "o16")
        ls.build(src16, [[2, 3], [0, 3]], out)
        t = load_file(str(Path(out) / "model.safetensors"))
        self.assertEqual(t["model.layers.0.attn.w"].dtype, np.float16)
        np.testing.assert_array_equal(t["model.layers.0.attn.w"], np.full((2, 2), 3))

    def test_layer_types_remapped_and_text_config(self):
        cfg = dict(CONFIG, layer_types=["a", "b", "c"])
        src = make(self.root, config=cfg)
        out = str(Path(self.root) / "o")
        ls.build(src, [[1, 3], [0, 1]], out)
        got = json.loads((Path(out) / "config.json").read_text())
        self.assertEqual(got["layer_types"], ["b", "c", "a"])
        nested = make(self.root, "nest", config={"model_type": "vlm", "text_config": {"num_hidden_layers": 3, "layer_types": ["a", "b", "c"]}})
        out2 = str(Path(self.root) / "o2")
        ls.build(nested, [[0, 3], [0, 3]], out2)
        got = json.loads((Path(out2) / "config.json").read_text())
        self.assertEqual(got["text_config"]["num_hidden_layers"], 6)
        self.assertEqual(len(got["text_config"]["layer_types"]), 6)

    def test_recipe_refusals_leave_nothing(self):
        src = make(self.root)
        for recipe in ([], [[0, 0]], [[2, 1]], [[-1, 2]], [[0, 4]], [[0, 1.5]], [[0]], "x", [[True, 2]]):
            out = Path(self.root) / "never"
            with self.assertRaises(ls.StackRefused, msg=str(recipe)):
                ls.build(src, recipe, str(out))
            self.assertFalse(out.exists())
            self.assertFalse(Path(str(out) + ".partial").exists())

    def test_layout_refusals(self):
        flat = Path(self.root) / "flat"
        flat.mkdir()
        (flat / "config.json").write_text("{}")
        save_file({"w": np.zeros(2, dtype=np.float32)}, str(flat / "model.safetensors"))
        with self.assertRaisesRegex(ls.StackRefused, "not a layered"):
            ls.plan(str(flat), [[0, 1]])
        two = make(self.root, "two", extra={"vision.layers.0.w": np.zeros(1, dtype=np.float32)})
        with self.assertRaisesRegex(ls.StackRefused, "More than one layer prefix"):
            ls.plan(two, [[0, 1]])
        gap = make(self.root, "gap", extra={"model.layers.9.w": np.zeros(1, dtype=np.float32)})
        with self.assertRaisesRegex(ls.StackRefused, "contiguous"):
            ls.plan(gap, [[0, 1]])
        wrong = make(self.root, "wrong", config=dict(CONFIG, num_hidden_layers=5))
        with self.assertRaisesRegex(ls.StackRefused, "num_hidden_layers"):
            ls.plan(wrong, [[0, 1]])
        bad_types = make(self.root, "bt", config=dict(CONFIG, layer_types=["a"]))
        with self.assertRaisesRegex(ls.StackRefused, "layer_types"):
            ls.plan(bad_types, [[0, 1]])

    def test_existing_output_not_overwritten(self):
        src = make(self.root)
        out = Path(self.root) / "exists"
        out.mkdir()
        with self.assertRaisesRegex(ls.StackRefused, "already exists"):
            ls.build(src, [[0, 1]], str(out))

    def test_cli(self):
        src = make(self.root)
        self.assertEqual(ls.main(["--model", src, "--range", "0:3", "--range", "0:3", "--plan-only"]), 0)
        self.assertEqual(ls.main(["--model", src, "--range", "0:9", "--plan-only"]), 2)
        out = str(Path(self.root) / "cli")
        self.assertEqual(ls.main(["--model", src, "--range", "0:2", "--range", "1:3", "--out", out]), 0)
        self.assertTrue((Path(out) / "model.safetensors").is_file())


if __name__ == "__main__":
    unittest.main()
