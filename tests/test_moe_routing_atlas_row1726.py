import gzip
import importlib.util
import json
import os
import sys
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                      "scripts", "moe-routing-atlas-row1726.py")
spec = importlib.util.spec_from_file_location("moe_routing_atlas_row1726", SCRIPT)
atlas_tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(atlas_tool)


def make_atlas(counts, layers=2, experts=8, expert_bytes=100):
    return {
        "format": atlas_tool.ATLAS_FORMAT,
        "version": 1,
        "model": {"layers": layers, "experts": experts, "expertBytes": expert_bytes},
        "layers": [{"layer": layer, "counts": list(counts)} for layer in range(layers)],
    }


def eval_calls(calls, layers=2):
    return [{"type": "call", "set": "eval", "layer": layer, "tokens": tokens, "ids": list(ids)}
            for layer in range(layers) for tokens, ids in calls]


class AtlasTests(unittest.TestCase):
    def test_decode_only_counts_and_facets(self):
        meta = {"type": "meta", "format": atlas_tool.TRACE_FORMAT, "version": 1,
                "model": {"layers": 2, "experts": 4}}
        calls = [
            {"type": "call", "set": "atlas", "facet": "prose", "layer": 0, "tokens": 1, "ids": [0, 1]},
            {"type": "call", "set": "atlas", "facet": "prose", "layer": 0, "tokens": 8, "ids": [2, 3]},
            {"type": "call", "set": "atlas", "facet": "code", "layer": 1, "tokens": 1, "ids": [3]},
            {"type": "call", "set": "eval", "facet": "prose", "layer": 1, "tokens": 1, "ids": [0, 1, 2, 3]},
        ]
        atlas = atlas_tool.build_atlas(meta, calls)
        self.assertEqual(atlas["source"]["decodeTokens"], 2)
        self.assertEqual(atlas["layers"][0]["counts"], [1, 1, 0, 0])
        self.assertEqual(atlas["layers"][1]["counts"], [0, 0, 0, 1])
        self.assertEqual(atlas["layers"][0]["facets"]["prose"], [1, 1, 0, 0])
        self.assertEqual(atlas["facets"], {"code": {"tokens": 1}, "prose": {"tokens": 1}})

    def test_empty_decode_set_is_refused(self):
        meta = {"type": "meta", "format": atlas_tool.TRACE_FORMAT, "version": 1,
                "model": {"layers": 2, "experts": 4}}
        calls = [{"type": "call", "set": "atlas", "layer": 0, "tokens": 4, "ids": [0, 1]}]
        with self.assertRaises(atlas_tool.Refused) as caught:
            atlas_tool.build_atlas(meta, calls)
        self.assertEqual(caught.exception.code, "atlas-empty")

    def test_gzip_trace_round_trip(self):
        meta = {"type": "meta", "format": atlas_tool.TRACE_FORMAT, "version": 1,
                "model": {"layers": 1, "experts": 2}}
        call = {"type": "call", "set": "atlas", "layer": 0, "tokens": 1, "ids": [0]}
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "trace.jsonl.gz")
            with gzip.open(path, "wt", encoding="utf-8") as handle:
                handle.write(json.dumps(meta) + "\n" + json.dumps(call) + "\n")
            read_meta, read_calls = atlas_tool.read_trace(path)
        self.assertEqual(read_meta, meta)
        self.assertEqual(read_calls, [call])


class PlanTests(unittest.TestCase):
    def test_quota_and_capacity(self):
        counts = [50, 40, 30, 20, 10, 5, 1, 1]
        atlas = make_atlas(counts)
        plan = atlas_tool.plan_warm_set(atlas, capacity=12, max_layer_experts=8, warm_fraction=0.75)
        self.assertTrue(plan["applicable"])
        self.assertEqual(plan["maxPins"], 4)
        self.assertEqual(plan["quota"], 1)
        self.assertEqual(plan["pinned"], 2)
        self.assertEqual([entry["experts"] for entry in plan["pins"]], [[0], [0]])
        self.assertEqual(plan["unpinnedSlots"], 10)

    def test_deterministic_ties_by_index(self):
        atlas = make_atlas([5] * 8)
        first = atlas_tool.plan_warm_set(atlas, 15, 8, 1.0)
        second = atlas_tool.plan_warm_set(atlas, 15, 8, 1.0)
        self.assertEqual(first, second)
        self.assertEqual(first["pins"][0]["experts"], [0, 1, 2])

    def test_capacity_floor_is_refused(self):
        atlas = make_atlas([5] * 8)
        with self.assertRaises(atlas_tool.Refused) as caught:
            atlas_tool.plan_warm_set(atlas, capacity=7, max_layer_experts=8, warm_fraction=0.75)
        self.assertEqual(caught.exception.code, "capacity-too-small")

    def test_resident_model_is_not_applicable(self):
        atlas = make_atlas([5] * 8)
        plan = atlas_tool.plan_warm_set(atlas, capacity=16, max_layer_experts=8, warm_fraction=0.75)
        self.assertFalse(plan["applicable"])
        self.assertIn("resident", plan["reason"])


class ReplayTests(unittest.TestCase):
    def test_scan_resistant_probation_before_protected(self):
        calls = eval_calls([(1, [0]), (1, [1]), (1, [0]), (1, [2])], layers=1)
        stats = atlas_tool.replay(calls, capacity=2)
        self.assertEqual(stats["decodeMisses"], 3)
        self.assertEqual(stats["decodeHits"], 1)
        summary = atlas_tool.summarize(stats, 1, 50.4, 0.655, 100)
        self.assertAlmostEqual(summary["missesPerToken"], 0.75)
        self.assertEqual(summary["readBytes"], 300)

    def test_warm_pins_are_never_evicted(self):
        calls = eval_calls([(1, [6, 7]), (6, [0, 1, 2, 3, 4, 5]), (1, [6, 7])], layers=1)
        pins = [{"layer": 0, "experts": [6, 7]}]
        baseline = atlas_tool.replay(calls, capacity=8)
        warm = atlas_tool.replay(calls, capacity=8, pins=pins)
        self.assertEqual(warm["decodeMisses"], 0)
        self.assertGreater(baseline["decodeMisses"], 0)


class GateTests(unittest.TestCase):
    def test_keep_when_holdout_improves_and_control_is_not_better(self):
        counts = [1] * 8
        counts[6] = counts[7] = 100
        atlas = make_atlas(counts)
        calls = eval_calls([(6, [0, 1, 2, 3, 4, 5])] + [(1, [6, 7])] * 5)
        result = atlas_tool.admit(atlas, {"model": {"layers": 2, "experts": 8}}, calls,
                                  capacity=12, max_layer_experts=8, warm_fraction=1.0)
        self.assertEqual(result["decision"], "keep")
        self.assertLess(result["evidence"]["warm"]["missesPerToken"],
                        result["evidence"]["baseline"]["missesPerToken"])
        self.assertLessEqual(result["evidence"]["control"]["modeledDecodeTokensPerSecond"],
                             result["evidence"]["baseline"]["modeledDecodeTokensPerSecond"])

    def test_reject_when_warm_set_is_wrong(self):
        counts = [100, 100] + [1] * 6
        atlas = make_atlas(counts)
        calls = eval_calls([(6, [2, 3, 4, 5])] + [(1, [6, 7])] * 5)
        result = atlas_tool.admit(atlas, {"model": {"layers": 2, "experts": 8}}, calls,
                                  capacity=12, max_layer_experts=8, warm_fraction=1.0)
        self.assertEqual(result["decision"], "reject")
        self.assertIn("did not improve", result["reason"])

    def test_shape_mismatch_is_refused(self):
        atlas = make_atlas([5] * 8, layers=2, experts=8)
        with self.assertRaises(atlas_tool.Refused) as caught:
            atlas_tool.admit(atlas, {"model": {"layers": 2, "experts": 4}},
                             eval_calls([(1, [0])]), capacity=12, max_layer_experts=8, warm_fraction=1.0)
        self.assertEqual(caught.exception.code, "trace-mismatch")


if __name__ == "__main__":
    unittest.main()
