# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Routed-expert (REAP) pruning, row 1709 (specs/structured-pruning-row1561.md, "Routed-expert (REAP)
pruning"). The planning cases follow the regression tests of hy3-demolition-mlx tests/test_reap_core.py
(MIT, Copyright (c) 2026 Philip John Basile; reused with the owner's authorization of 2026-10-24).
The end-to-end cases build tiny qwen3_moe checkpoints (unquantized and MLX 4-bit) and need mlx-lm and
a local tokenizer folder."""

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
E = 8


def moe_config(**overrides):
    config = {
        "model_type": "qwen3_moe", "hidden_size": 32, "num_hidden_layers": 2, "intermediate_size": 64, "num_attention_heads": 4,
        "num_experts": E, "num_experts_per_tok": 2, "decoder_sparse_step": 1, "mlp_only_layers": [], "moe_intermediate_size": 32,
        "rms_norm_eps": 1e-6, "vocab_size": 49152, "num_key_value_heads": 2, "head_dim": 8, "rope_theta": 10000.0,
        "tie_word_embeddings": True, "max_position_embeddings": 128, "norm_topk_prob": True,
    }
    config.update(overrides)
    return config


def moe_names(layers=2, quantized=False):
    suffixes = [".weight"] + ([".scales", ".biases"] if quantized else [])
    names = ["model.norm.weight"] + ["model.embed_tokens" + s for s in suffixes]
    for i in range(layers):
        p = "model.layers.%d." % i
        for module in ("self_attn.q_proj", "self_attn.k_proj", "self_attn.v_proj", "self_attn.o_proj", "mlp.gate",
                       "mlp.switch_mlp.gate_proj", "mlp.switch_mlp.up_proj", "mlp.switch_mlp.down_proj"):
            names += [p + module + s for s in suffixes]
        names += [p + "self_attn.q_norm.weight", p + "self_attn.k_norm.weight", p + "input_layernorm.weight", p + "post_attention_layernorm.weight"]
    return names


def saliency(counts_by_layer, facet=None):
    layers = {}
    for layer, counts in counts_by_layer.items():
        reap = [c * 1.5 for c in counts]
        entry = {"counts": counts, "score_sum": [c * 0.5 for c in counts], "reap_sum": reap, "facets": {}}
        if facet:
            entry["facets"][facet] = {"counts": counts, "reap_sum": reap}
        layers[str(layer)] = entry
    return {"layers": layers}


class PlanTests(unittest.TestCase):
    def policy(self, **experts):
        return {"experts": {"removeFraction": 0.25, **experts}, "qualityFloor": FLOOR}

    def refused(self, call, code):
        with self.assertRaises(pruning.PruningRejected) as raised:
            call()
        self.assertEqual(raised.exception.code, code)

    def test_plan_counts_and_quantized_sources(self):
        plan = pruning.plan_structure(moe_config(), moe_names(), self.policy())
        self.assertEqual(plan["experts"], {"before": 8, "after": 6, "moeLayers": [0, 1], "topK": 2, "layout": "stacked"})
        quantized = pruning.plan_structure(moe_config(quantization={"group_size": 32, "bits": 4}), moe_names(quantized=True), self.policy())
        self.assertTrue(quantized["quantized"])

    def test_refusals(self):
        self.refused(lambda: pruning.plan_structure(moe_config(model_type="mixtral"), moe_names(), self.policy()), "unsupported-architecture")
        self.refused(lambda: pruning.plan_structure(moe_config(), moe_names() + ["model.layers.0.mlp.experts.0.up_proj.weight"], self.policy()), "unsupported-tensor")
        self.refused(lambda: pruning.plan_structure(moe_config(), moe_names() + ["vision_tower.weight"], self.policy()), "unsupported-tensor")
        self.refused(lambda: pruning.plan_structure(moe_config(quantization={"group_size": 32, "bits": 4, "mode": "mxfp4"}), moe_names(), self.policy()), "unsupported-quantized")
        self.refused(lambda: pruning.plan_structure(moe_config(), moe_names(), {"experts": {"removeFraction": 0.5}, "qualityFloor": FLOOR}), "policy-invalid")
        self.refused(lambda: pruning.plan_structure(moe_config(), moe_names(), {"experts": {"removeFraction": 0.25}, "mlp": {"keepFraction": 0.5}, "qualityFloor": FLOOR}), "policy-invalid")
        self.refused(lambda: pruning.plan_structure(moe_config(num_experts_per_tok=7), moe_names(), self.policy()), "policy-out-of-range")
        self.refused(lambda: pruning.plan_structure(moe_config(num_experts=2), moe_names(), {"experts": {"removeFraction": 0.1}, "qualityFloor": FLOOR}), "policy-out-of-range")
        self.refused(lambda: pruning.plan_structure(moe_config(), moe_names(), self.policy(protectedFacets=["bad facet"])), "policy-invalid")
        # A dense policy on an MoE config is still refused by the dense path.
        self.refused(lambda: pruning.plan_structure(moe_config(), moe_names(), {"mlp": {"keepFraction": 0.5}, "qualityFloor": FLOOR}), "unsupported-architecture")

    def test_keep_partition_and_reap_mean_ranking(self):
        plan = pruning.build_reap_plan(saliency({0: [10, 9, 8, 7, 6, 5, 4, 3]}), 8, 6, [0], [], 8)
        self.assertEqual(plan[0]["keep"], [0, 1, 2, 3, 4, 5])
        self.assertEqual(plan[0]["drop"], [6, 7])
        # A rare but strong expert (high REAP mean) survives the gate-count ranking it would lose.
        sal = {"layers": {"0": {"counts": [100] * 7 + [2], "reap_sum": [10.0] * 7 + [50.0], "score_sum": [1.0] * 8}}}
        self.assertIn(7, pruning.build_reap_plan(sal, 8, 6, [0], [], 8)[0]["keep"])

    def test_protected_facets(self):
        # The facet routed to two experts only; protection is not padded with unrouted experts.
        sal = saliency({0: [10, 9, 8, 7, 6, 5, 4, 3]})
        sal["layers"]["0"]["facets"]["music"] = {"counts": [0, 0, 0, 0, 0, 0, 3, 1], "reap_sum": [0, 0, 0, 0, 0, 0, 9.0, 2.0]}
        plan = pruning.build_reap_plan(sal, 8, 6, [0], ["music"], 8)
        self.assertEqual(plan[0]["protected"]["music"], [6, 7])
        self.assertEqual(plan[0]["keep"], [0, 1, 2, 3, 6, 7])
        self.refused(lambda: pruning.build_reap_plan(saliency({0: [1] * 8}), 8, 6, [0], ["music"], 8), "data-invalid")
        wide = saliency({0: [1] * 8}, facet="code")
        self.refused(lambda: pruning.build_reap_plan(wide, 8, 6, [0], ["code"], 8), "policy-out-of-range")
        # Partial saliency (a missing MoE layer) is refused before any tensor is written.
        self.refused(lambda: pruning.build_reap_plan(saliency({0: [1] * 8}), 8, 6, [0, 1], [], 8), "data-invalid")

    def test_per_expert_layout_drops_and_renumbers(self):
        import mlx.core as mx

        names = [n for n in moe_names(quantized=True) if ".switch_mlp." not in n]
        weights = {n: mx.zeros((8, 4)) if n.endswith("mlp.gate.weight") else mx.zeros((2, 2)) for n in names}
        for layer in range(2):
            for e in range(E):
                for proj in ("gate_proj", "up_proj", "down_proj"):
                    for part in ("weight", "scales", "biases"):
                        weights["model.layers.%d.mlp.experts.%d.%s.%s" % (layer, e, proj, part)] = mx.full((3, 2), float(e))
        plan = pruning.plan_structure(moe_config(quantization={"group_size": 32, "bits": 4}), list(weights), self.policy())
        self.assertEqual(plan["experts"]["layout"], "per-expert")
        layer_plans = [{"layer": 0, "keep": [0, 2, 3, 5, 6, 7], "protected": {}}, {"layer": 1, "keep": [1, 2, 3, 4, 5, 7], "protected": {}}]
        out = pruning.prune_experts(weights, plan, layer_plans)
        self.assertNotIn("model.layers.0.mlp.experts.6.up_proj.weight", out)
        self.assertEqual(float(out["model.layers.0.mlp.experts.1.up_proj.scales"][0, 0].item()), 2.0)
        self.assertEqual(float(out["model.layers.1.mlp.experts.5.down_proj.weight"][0, 0].item()), 7.0)
        self.assertEqual(out["model.layers.0.mlp.gate.weight"].shape[0], 6)
        # A layer missing an expert is refused.
        broken = [n for n in weights if "experts.3." not in n or not n.startswith("model.layers.1.")]
        self.refused(lambda: pruning.plan_structure(moe_config(), broken, self.policy()), "unsupported-tensor")

    def test_expert_axis_rule(self):
        self.assertTrue(pruning.is_expert_axis_tensor("model.layers.1.mlp.switch_mlp.gate_proj.weight", (8, 32, 4), 8))
        self.assertTrue(pruning.is_expert_axis_tensor("model.layers.1.mlp.gate.scales", (8, 1), 8))
        self.assertFalse(pruning.is_expert_axis_tensor("model.layers.1.self_attn.q_proj.weight", (8, 32), 8))
        self.assertFalse(pruning.is_expert_axis_tensor("model.layers.1.mlp.switch_mlp.up_proj.weight", (16, 32, 4), 8))


def build_tiny_moe(directory, quantized):
    import mlx.core as mx
    import mlx.nn as nn
    from mlx.utils import tree_flatten
    from mlx_lm.models import qwen3_moe

    mx.random.seed(11)
    config = moe_config()
    model = qwen3_moe.Model(qwen3_moe.ModelArgs.from_dict(config))
    # Small, distinct weights so experts differ in saliency.
    from mlx.utils import tree_map

    model.update(tree_map(lambda p: p * 0.3, model.parameters()))
    if quantized:
        nn.quantize(model, group_size=32, bits=4)
        config["quantization"] = {"group_size": 32, "bits": 4}
        config["quantization_config"] = config["quantization"]
    weights = dict(tree_flatten(model.parameters()))
    mx.eval(list(weights.values()))
    mx.save_safetensors(str(directory / "model.safetensors"), weights, metadata={"format": "mlx"})
    (directory / "config.json").write_text(json.dumps(config), encoding="utf-8")
    return weights


@unittest.skipUnless((TOKENIZER_SOURCE / "tokenizer.json").exists(), "no local tokenizer folder")
class EndToEndTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix="orvlet-reap-row1709-"))
        self.addCleanup(shutil.rmtree, self.directory, True)
        rows = [{"text": "Experts that the router never weights highly are the ones REAP removes. Row %d." % i} for i in range(14)]
        self.heldout = self.directory / "heldout.jsonl"
        self.heldout.write_text("".join(json.dumps(r) + "\n" for r in rows[:4]), encoding="utf-8")
        self.calibration = self.directory / "calibration.jsonl"
        calibration = [dict(r, facet="code" if i % 2 else "default") for i, r in enumerate(rows[4:])]
        self.calibration.write_text("".join(json.dumps(r) + "\n" for r in calibration), encoding="utf-8")

    def source(self, quantized):
        source = self.directory / ("source-q" if quantized else "source")
        source.mkdir()
        for name in pruning.TOKENIZER_FILES:
            if (TOKENIZER_SOURCE / name).exists():
                shutil.copyfile(TOKENIZER_SOURCE / name, source / name)
        (source / "README.md").write_text("---\nlicense: apache-2.0\n---\n# tiny moe\n", encoding="utf-8")
        return source, build_tiny_moe(source, quantized)

    def run_job(self, source, policy):
        output = self.directory / ("out-" + source.name)
        shutil.rmtree(output, ignore_errors=True)
        job = {"sourceDirectory": str(source), "outputDirectory": str(output), "heldOutPath": str(self.heldout),
               "calibrationPath": str(self.calibration), "maxSequenceLength": 32,
               "latencyProbe": {"promptTokens": 8, "newTokens": 4, "repetitions": 1}, "policy": policy}
        path = self.directory / "job.json"
        path.write_text(json.dumps(job), encoding="utf-8")
        events = []
        pruning.run(str(path), lambda event, **fields: events.append((event, fields)))
        return json.loads((output / "result.json").read_text(encoding="utf-8")), output

    def check(self, quantized):
        import mlx.core as mx
        from mlx_lm import load

        source, weights = self.source(quantized)
        policy = {"experts": {"removeFraction": 0.25, "protectedFacets": ["code"], "minKeepPerProtectedFacet": 2}, "qualityFloor": FLOOR}
        result, output = self.run_job(source, policy)
        self.assertEqual(result["decision"], "accepted", result)
        self.assertEqual(result["structure"]["experts"]["before"], 8)
        self.assertEqual(result["structure"]["experts"]["after"], 6)
        self.assertEqual(result["structure"]["experts"]["moeLayers"], 2)
        self.assertGreater(result["structure"]["experts"]["protectedExperts"], 0)
        saved = json.loads((output / "pruned" / "config.json").read_text())
        self.assertEqual(saved["num_experts"], 6)
        self.assertEqual(saved.get("quantization") is not None, quantized)
        record = saved["orvlet_reap"]
        saliency_file = json.loads((output / "reap-saliency.json").read_text())
        self.assertEqual(set(saliency_file["layers"]), {"0", "1"})
        self.assertIn("code", saliency_file["layers"]["0"]["facets"])
        self.assertEqual(sum(saliency_file["layers"]["0"]["counts"]) % 2, 0, "top-2 routing counts two experts per token")
        pruned = mx.load(str(output / "pruned" / "model.safetensors"))
        for entry in record["layers"]:
            keep = mx.array(entry["keep"])
            for name in ("mlp.switch_mlp.up_proj.weight", "mlp.gate.weight") + (("mlp.switch_mlp.up_proj.scales",) if quantized else ()):
                key = "model.layers.%d.%s" % (entry["layer"], name)
                self.assertEqual(pruned[key].shape[0], 6)
                self.assertTrue(bool(mx.array_equal(pruned[key], mx.take(weights[key], keep, axis=0))), key)
        # Attention tensors are untouched.
        key = "model.layers.0.self_attn.q_proj.weight"
        self.assertTrue(bool(mx.array_equal(pruned[key], weights[key])))
        model, tokenizer = load(str(output / "pruned"))
        logits = model(mx.array([tokenizer.encode("hello experts")]))
        self.assertEqual(logits.shape[-1], 49152)
        self.assertTrue(bool(mx.all(mx.isfinite(logits.astype(mx.float32)))))
        self.assertLess(result["pruned"]["parameters"], result["original"]["parameters"])
        digest, _ = pruning.tree_hash(output / "pruned")
        self.assertEqual(digest, result["output"]["treeSHA256"])

    def test_unquantized_source_prunes_and_reloads(self):
        self.check(quantized=False)

    def test_quantized_source_slices_packed_experts(self):
        self.check(quantized=True)

    def test_expert_policy_needs_calibration_and_no_recovery(self):
        source, _ = self.source(False)
        policy = {"experts": {"removeFraction": 0.25}, "qualityFloor": FLOOR, "recovery": {"mode": "distill", "steps": 1, "batchSize": 1, "maxSequenceLength": 16, "learningRate": 0.001}}
        result, _ = self.run_job(source, policy)
        self.assertEqual((result["decision"], result["code"]), ("rejected", "policy-invalid"))
        result, _ = self.run_job(source, {"experts": {"removeFraction": 0.25, "protectedFacets": ["math"]}, "qualityFloor": FLOOR})
        self.assertEqual((result["decision"], result["code"]), ("rejected", "data-invalid"))


if __name__ == "__main__":
    unittest.main()
