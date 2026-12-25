# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Structured pruning (specs/structured-pruning-row1561.md): planning, refusals, tensor surgery and a
tiny end-to-end worker run. The end-to-end cases need mlx-lm and a local tokenizer folder."""

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import orvlet_pruning_row1561 as pruning  # noqa: E402

TOKENIZER_SOURCE = Path(os.environ.get("ORVLET_PRUNING_TEST_TOKENIZER", str(Path.home() / ".orvlet/models/mlx-community--SmolLM-135M-Instruct-fp16")))
FLOOR = {"maxLossRatio": 100.0}


def tiny_config(**overrides):
    config = {
        "architectures": ["LlamaForCausalLM"], "model_type": "llama", "hidden_size": 32, "intermediate_size": 64,
        "num_attention_heads": 4, "num_key_value_heads": 2, "num_hidden_layers": 3, "vocab_size": 49152,
        "rms_norm_eps": 1e-5, "rope_theta": 10000.0, "tie_word_embeddings": True, "max_position_embeddings": 128,
        "hidden_act": "silu", "attention_bias": False, "mlp_bias": False,
    }
    config.update(overrides)
    return config


def tiny_names(layers=3):
    names = ["model.embed_tokens.weight", "model.norm.weight"]
    for i in range(layers):
        for suffix in ("self_attn.q_proj.weight", "self_attn.k_proj.weight", "self_attn.v_proj.weight", "self_attn.o_proj.weight",
                       "mlp.gate_proj.weight", "mlp.up_proj.weight", "mlp.down_proj.weight", "input_layernorm.weight", "post_attention_layernorm.weight"):
            names.append("model.layers.%d.%s" % (i, suffix))
    return names


class PlanTests(unittest.TestCase):
    def test_plan_dimensions(self):
        plan = pruning.plan_structure(tiny_config(), tiny_names(), {"mlp": {"keepFraction": 0.5}, "attention": {"removeKvGroups": 1}, "layers": {"remove": [1]}, "qualityFloor": FLOOR})
        self.assertEqual(plan["layers"]["kept"], [0, 2])
        self.assertEqual(plan["intermediate"]["after"], 32)
        self.assertEqual((plan["attentionHeads"]["after"], plan["kvHeads"]["after"], plan["headDim"]), (2, 1, 8))

    def refused(self, config, names, policy, code):
        with self.assertRaises(pruning.PruningRejected) as raised:
            pruning.plan_structure(config, names, policy)
        self.assertEqual(raised.exception.code, code)

    def test_refusals(self):
        ok = {"mlp": {"keepFraction": 0.5}, "qualityFloor": FLOOR}
        self.refused(tiny_config(model_type="gpt2"), tiny_names(), ok, "unsupported-architecture")
        self.refused(tiny_config(quantization={"bits": 4, "group_size": 64}), tiny_names(), ok, "unsupported-quantized")
        self.refused(tiny_config(num_local_experts=8), tiny_names(), ok, "unsupported-architecture")
        self.refused(tiny_config(layer_types=["full_attention"] * 3), tiny_names(), ok, "unsupported-layer-pattern")
        self.refused(tiny_config(), tiny_names() + ["model.layers.0.mlp.experts.0.weight"], ok, "unsupported-tensor")
        self.refused(tiny_config(), tiny_names() + ["model.layers.0.mlp.down_proj.scales"], ok, "unsupported-tensor")
        self.refused(tiny_config(), tiny_names() + ["vision_tower.weight"], ok, "unsupported-tensor")
        self.refused(tiny_config(), tiny_names(), {"attention": {"removeKvGroups": 2}, "qualityFloor": FLOOR}, "policy-out-of-range")
        self.refused(tiny_config(), tiny_names(), {"layers": {"remove": [0, 1, 2]}, "qualityFloor": FLOOR}, "policy-out-of-range")
        self.refused(tiny_config(), tiny_names(), {"layers": {"remove": [7]}, "qualityFloor": FLOOR}, "policy-out-of-range")
        self.refused(tiny_config(), tiny_names(), {"qualityFloor": FLOOR}, "policy-empty")
        self.refused(tiny_config(), tiny_names(), {"mlp": {"keepFraction": 1.0}, "qualityFloor": FLOOR}, "policy-invalid")
        self.refused(tiny_config(), tiny_names(), {"mlp": {"keepFraction": 0.5}}, "policy-invalid")
        self.refused(tiny_config(), tiny_names(), {"mlp": {"keepFraction": 0.99}, "qualityFloor": FLOOR}, "policy-out-of-range")


class SurgeryTests(unittest.TestCase):
    def test_pruned_shapes_and_selection(self):
        import mlx.core as mx

        config = tiny_config()
        shapes = {"q_proj": (32, 32), "k_proj": (16, 32), "v_proj": (16, 32), "o_proj": (32, 32)}
        weights = {"model.embed_tokens.weight": mx.zeros((10, 32)), "model.norm.weight": mx.ones((32,))}
        for i in range(3):
            for name, shape in shapes.items():
                weights["model.layers.%d.self_attn.%s.weight" % (i, name)] = mx.random.normal(shape)
            weights["model.layers.%d.mlp.gate_proj.weight" % i] = mx.random.normal((64, 32))
            weights["model.layers.%d.mlp.up_proj.weight" % i] = mx.random.normal((64, 32))
            weights["model.layers.%d.mlp.down_proj.weight" % i] = mx.random.normal((32, 64))
            weights["model.layers.%d.input_layernorm.weight" % i] = mx.ones((32,))
            weights["model.layers.%d.post_attention_layernorm.weight" % i] = mx.ones((32,))
        policy = {"mlp": {"keepFraction": 0.5}, "attention": {"removeKvGroups": 1}, "layers": {"remove": [1]}, "qualityFloor": FLOOR}
        plan = pruning.plan_structure(config, list(weights), policy)
        scores = pruning.importance_scores(weights, plan["layers"]["kept"], plan, policy, {})
        out = pruning.prune_weights(weights, plan, scores, policy)
        self.assertNotIn("model.layers.2.mlp.up_proj.weight", out)
        self.assertEqual(tuple(out["model.layers.1.self_attn.q_proj.weight"].shape), (16, 32))
        self.assertEqual(tuple(out["model.layers.1.self_attn.k_proj.weight"].shape), (8, 32))
        self.assertEqual(tuple(out["model.layers.1.self_attn.o_proj.weight"].shape), (32, 16))
        self.assertEqual(tuple(out["model.layers.1.mlp.gate_proj.weight"].shape), (32, 32))
        self.assertEqual(tuple(out["model.layers.1.mlp.down_proj.weight"].shape), (32, 32))
        # Layer 2 became layer 1 and kept the highest-scoring neurons of original layer 2.
        keep = sorted(scores[2]["mlp"][:32])
        expected = weights["model.layers.2.mlp.up_proj.weight"][mx.array(keep)]
        self.assertTrue(bool(mx.array_equal(out["model.layers.1.mlp.up_proj.weight"], expected)))


@unittest.skipUnless((TOKENIZER_SOURCE / "tokenizer.json").exists(), "no local tokenizer folder")
class EndToEndTests(unittest.TestCase):
    def setUp(self):
        import mlx.core as mx

        self.directory = Path(tempfile.mkdtemp(prefix="orvlet-pruning-row1561-"))
        self.addCleanup(shutil.rmtree, self.directory, True)
        self.source = self.directory / "source"
        self.source.mkdir()
        for name in pruning.TOKENIZER_FILES:
            if (TOKENIZER_SOURCE / name).exists():
                shutil.copyfile(TOKENIZER_SOURCE / name, self.source / name)
        (self.source / "README.md").write_text("---\nlicense: apache-2.0\n---\n# tiny\n", encoding="utf-8")
        (self.source / "config.json").write_text(json.dumps(tiny_config(num_hidden_layers=2)), encoding="utf-8")
        mx.random.seed(7)
        weights = {"model.embed_tokens.weight": mx.random.normal((49152, 32)) * 0.1, "model.norm.weight": mx.ones((32,))}
        for i in range(2):
            p = "model.layers.%d." % i
            for name, shape in (("q_proj", (32, 32)), ("k_proj", (16, 32)), ("v_proj", (16, 32)), ("o_proj", (32, 32))):
                weights[p + "self_attn.%s.weight" % name] = mx.random.normal(shape) * 0.1
            weights[p + "mlp.gate_proj.weight"] = mx.random.normal((64, 32)) * 0.1
            weights[p + "mlp.up_proj.weight"] = mx.random.normal((64, 32)) * 0.1
            weights[p + "mlp.down_proj.weight"] = mx.random.normal((32, 64)) * 0.1
            weights[p + "input_layernorm.weight"] = mx.ones((32,))
            weights[p + "post_attention_layernorm.weight"] = mx.ones((32,))
        mx.save_safetensors(str(self.source / "model.safetensors"), weights, metadata={"format": "mlx"})
        rows = [{"text": "The pruned model is measured against the original on rows it never saw. Number %d." % i} for i in range(12)]
        self.heldout = self.directory / "heldout.jsonl"
        self.heldout.write_text("".join(json.dumps(r) + "\n" for r in rows[:4]), encoding="utf-8")
        self.calibration = self.directory / "calibration.jsonl"
        self.calibration.write_text("".join(json.dumps(r) + "\n" for r in rows[4:]), encoding="utf-8")

    def run_job(self, policy, **extra):
        output = self.directory / "out"
        shutil.rmtree(output, ignore_errors=True)
        job = {"sourceDirectory": str(self.source), "outputDirectory": str(output), "heldOutPath": str(self.heldout),
               "calibrationPath": str(self.calibration), "maxSequenceLength": 32,
               "latencyProbe": {"promptTokens": 8, "newTokens": 4, "repetitions": 1}, "policy": policy, **extra}
        events = []
        path = self.directory / "job.json"
        path.write_text(json.dumps(job), encoding="utf-8")
        pruning.run(str(path), lambda event, **fields: events.append((event, fields)))
        return json.loads((output / "result.json").read_text(encoding="utf-8")), output, events

    def test_accepts_reloads_and_binds_hashes(self):
        policy = {"mlp": {"keepFraction": 0.5}, "attention": {"removeKvGroups": 1}, "importance": "activation", "qualityFloor": {"maxLossRatio": 100.0},
                  "recovery": {"mode": "distill", "steps": 3, "batchSize": 2, "maxSequenceLength": 24, "learningRate": 0.001}}
        result, output, _ = self.run_job(policy)
        self.assertEqual(result["decision"], "accepted")
        self.assertTrue(result["reloaded"])
        self.assertEqual(result["structure"]["intermediate"], {"before": 64, "after": 32})
        self.assertEqual(result["structure"]["kvHeads"], {"before": 2, "after": 1})
        self.assertLess(result["pruned"]["parameters"], result["original"]["parameters"])
        digest, _ = pruning.tree_hash(output / "pruned")
        self.assertEqual(digest, result["output"]["treeSHA256"])
        saved = json.loads((output / "pruned" / "config.json").read_text())
        self.assertEqual((saved["intermediate_size"], saved["num_key_value_heads"], saved["head_dim"]), (32, 1, 8))
        self.assertEqual(result["recovery"]["mode"], "distill")

    def test_quality_floor_rejects(self):
        from unittest import mock

        # Scripted held-out losses: original 2.0, final reloaded artifact 5.0 (ratio 2.5 > floor 1.5).
        with mock.patch.object(pruning, "mean_loss", side_effect=[(2.0, 10, 0.5), (5.0, 10, 0.4)]):
            result, _, _ = self.run_job({"mlp": {"keepFraction": 0.25}, "qualityFloor": {"maxLossRatio": 1.5}})
        self.assertEqual(result["decision"], "rejected-quality-floor")
        self.assertAlmostEqual(result["comparison"]["lossRatio"], 2.5)
        with mock.patch.object(pruning, "mean_loss", side_effect=[(2.0, 10, 0.5), (2.9, 10, 0.4)]):
            result, _, _ = self.run_job({"mlp": {"keepFraction": 0.25}, "qualityFloor": {"maxLossRatio": 1.5}})
        self.assertEqual(result["decision"], "accepted")

    def test_license_leak_and_adopt_mismatch_refused(self):
        calibration_rows = self.heldout.read_text()
        self.calibration.write_text(calibration_rows, encoding="utf-8")
        result, _, _ = self.run_job({"mlp": {"keepFraction": 0.5}, "qualityFloor": FLOOR})
        self.assertEqual((result["decision"], result["code"]), ("rejected", "data-leak"))
        (self.source / "README.md").write_text("# no license\n", encoding="utf-8")
        result, _, _ = self.run_job({"mlp": {"keepFraction": 0.5}, "qualityFloor": FLOOR})
        self.assertEqual(result["code"], "license-undeclared")

    def test_malformed_jsonl_has_stable_refusal_code(self):
        policy = {"mlp": {"keepFraction": 0.5}, "qualityFloor": FLOOR}
        self.heldout.write_text("not json at all\n", encoding="utf-8")
        result, _, _ = self.run_job(policy)
        self.assertEqual((result["decision"], result["code"]), ("rejected", "data-invalid"))
        self.assertNotIn("JSONDecodeError", result["message"])
        self.heldout.write_text("[1, 2]\n", encoding="utf-8")
        result, _, _ = self.run_job(policy)
        self.assertEqual(result["code"], "data-invalid")

    def test_adopt_requires_identical_structure(self):
        policy = {"mlp": {"keepFraction": 0.5}, "qualityFloor": {"maxLossRatio": 100.0}, "recovery": {"mode": "none"}}
        first, output, _ = self.run_job(policy)
        recovered = self.directory / "recovered"
        shutil.copytree(output / "pruned", recovered)
        result, _, _ = self.run_job({**policy, "recovery": {"mode": "adopt"}}, recoveredDirectory=str(recovered))
        self.assertEqual(result["decision"], "accepted")
        self.assertEqual(result["recovery"]["mode"], "adopt")
        # A recovered folder with another intermediate size is refused.
        config = json.loads((recovered / "config.json").read_text())
        config["intermediate_size"] = 48
        (recovered / "config.json").write_text(json.dumps(config))
        result, _, _ = self.run_job({**policy, "recovery": {"mode": "adopt"}}, recoveredDirectory=str(recovered))
        self.assertEqual(result["code"], "recovered-structure-mismatch")


if __name__ == "__main__":
    unittest.main()
