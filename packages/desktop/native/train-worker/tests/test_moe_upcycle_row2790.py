# SPDX-License-Identifier: Apache-2.0
"""Row 2790: dense-to-MoE upcycling of a tiny Qwen3 checkpoint, router initialisation and router-only training."""
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORKER))
import orvlet_moe_upcycle as up  # noqa: E402

TOKENIZER_SOURCE = os.environ.get("ORVLET_TOKENIZER_MODEL", "")
TOKENIZER_FILES = ("tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "vocab.json", "merges.txt", "added_tokens.json", "generation_config.json")


def mlx_available():
    try:
        import mlx.core  # noqa: F401
        from mlx_lm.models import qwen3  # noqa: F401

        return True
    except Exception:
        return False


@unittest.skipUnless(mlx_available(), "needs MLX and mlx-lm")
class UpcycleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not Path(TOKENIZER_SOURCE).is_dir():
            raise unittest.SkipTest("set the Qwen3 tokenizer folder on the external drive")
        import mlx.core as mx
        from mlx.utils import tree_flatten
        from mlx_lm.models import qwen3

        cls.temporary = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temporary.name)
        cls.dense = cls.root / "dense"
        cls.dense.mkdir()
        source_config = json.loads((Path(TOKENIZER_SOURCE) / "config.json").read_text())
        config = {
            "model_type": "qwen3", "hidden_size": 64, "num_hidden_layers": 2, "intermediate_size": 128,
            "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 16, "rms_norm_eps": 1e-5,
            "vocab_size": source_config["vocab_size"], "tie_word_embeddings": True, "rope_theta": 10000.0,
            "max_position_embeddings": 512, "attention_bias": False,
        }
        mx.random.seed(3)
        model = qwen3.Model(qwen3.ModelArgs.from_dict(config))
        mx.eval(model.parameters())
        mx.save_safetensors(str(cls.dense / "model.safetensors"), dict(tree_flatten(model.parameters())))
        (cls.dense / "config.json").write_text(json.dumps(config))
        for name in TOKENIZER_FILES:
            if (Path(TOKENIZER_SOURCE) / name).is_file():
                shutil.copy2(Path(TOKENIZER_SOURCE) / name, cls.dense / name)
        cls.data = cls.root / "data"
        cls.data.mkdir()
        rows = [{"text": "The harbor master recorded a rising tide at dawn before the shift change."},
                {"text": "A pilot boat signalled the night ferry after the storm warning was lifted."},
                {"text": "The customs clerk inspected forty crates of salt under the old lantern."}]
        for name in ("train", "valid"):
            (cls.data / (name + ".jsonl")).write_text("".join(json.dumps(row) + "\n" for row in rows))

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def test_upcycle_writes_a_loadable_moe_checkpoint_with_every_router(self):
        from mlx_lm.utils import load

        out = self.root / "upcycled"
        summary = up.upcycle(str(self.dense), str(out), experts=4, top_k=2, router_init="normal", seed=7)
        self.assertEqual(summary["routerLayers"], 2)
        self.assertEqual(summary["experts"], 4)
        config = json.loads((out / "config.json").read_text())
        self.assertEqual((config["model_type"], config["num_experts"], config["num_experts_per_tok"]), ("qwen3_moe", 4, 2))
        model, _tokenizer = load(str(out))
        self.assertEqual(len(model.layers), 2)
        self.assertEqual(model.layers[0].mlp.gate.weight.shape, (4, 64))
        self.assertEqual(model.layers[0].mlp.switch_mlp.gate_proj.weight.shape, (4, 128, 64))
        names = {name for name, _value in model.named_modules()}
        self.assertIn("model.layers.0.mlp.switch_mlp.up_proj", names)
        self.assertNotIn("model.layers.0.mlp.gate_proj", names)

    def test_router_initialisations_route_differently(self):
        import mlx.core as mx

        zeros = self.root / "zeros"
        dense = self.root / "dense-init"
        up.upcycle(str(self.dense), str(zeros), experts=3, top_k=1, router_init="zeros", seed=1)
        up.upcycle(str(self.dense), str(dense), experts=3, top_k=1, router_init="dense", seed=1)
        zero_weights = mx.load(str(zeros / "model.safetensors"))["model.layers.0.mlp.gate.weight"]
        dense_weights = mx.load(str(dense / "model.safetensors"))["model.layers.0.mlp.gate.weight"]
        self.assertEqual(float(mx.max(mx.abs(zero_weights)).item()), 0.0)
        self.assertEqual(float(mx.min(dense_weights[1:]).item()), -10.0)
        self.assertEqual(float(mx.max(dense_weights[0]).item()), 0.0)
        with self.assertRaises(up.UpcycleRefused):
            up.upcycle(str(self.dense), str(self.root / "bad"), experts=1)
        with self.assertRaises(up.UpcycleRefused):
            up.upcycle(str(self.dense), str(self.root / "bad2"), router_init="mystery")

    def test_router_only_training_changes_the_gate_and_leaves_experts_alone(self):
        import mlx.core as mx

        out = self.root / "trained-base"
        up.upcycle(str(self.dense), str(out), experts=4, top_k=1, router_init="normal", seed=9)
        before = mx.load(str(out / "model.safetensors"))
        trained = self.root / "trained-router"
        summary = up.train_router(str(out), str(trained), str(self.data), steps=4, batch_size=2, learning_rate=1e-2, max_length=64, seed=3)
        after = mx.load(str(trained / "model.safetensors"))
        self.assertEqual(summary["routerLayers"], 2)
        gate_key = "model.layers.0.mlp.gate.weight"
        expert_key = "model.layers.0.mlp.switch_mlp.gate_proj.weight"
        self.assertFalse(bool(mx.all(before[gate_key] == after[gate_key]).item()), "the router must move")
        self.assertTrue(bool(mx.all(before[expert_key] == after[expert_key]).item()), "the experts stay frozen")
        self.assertEqual(summary["steps"], 4)


if __name__ == "__main__":
    unittest.main()
