"""Row 2725: protected-domain reservation in the REAP expert-pruning planner (build_reap_plan)."""
import importlib.util
import pathlib
import sys
import unittest

root = pathlib.Path(__file__).resolve().parents[1]
worker = root / "packages/desktop/native/train-worker/orvlet_pruning_row1561.py"
sys.path.insert(0, str(worker.parent))
spec = importlib.util.spec_from_file_location("orvlet_pruning_row1561", worker)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def layer(counts, reap, facets):
    return {"counts": counts, "reap_sum": reap, "facets": facets}


class ProtectedPlan(unittest.TestCase):
    def setUp(self):
        # 8 experts. Aggregate favours 0..3; the "code" domain depends on experts 6 and 7 (rarely used overall).
        agg = layer([10] * 8, [8, 7, 6, 5, 1, 1, 2, 2], {})
        agg["facets"] = {
            "prose": layer([10, 10, 10, 10, 0, 0, 0, 0], [8, 7, 6, 5, 0, 0, 0, 0], {}),
            "code": layer([0, 0, 0, 0, 0, 0, 5, 5], [0, 0, 0, 0, 0, 0, 5, 4], {}),
        }
        self.saliency = {"layers": {"0": agg, "1": agg}}

    def test_protected_experts_survive_aggregate_pruning_and_are_counted(self):
        plan = mod.build_reap_plan(self.saliency, 8, 4, [0, 1], ["code"], 2)
        for entry in plan:
            self.assertEqual(entry["protected"], {"code": [6, 7]})
            self.assertTrue({6, 7} <= set(entry["keep"]))
            self.assertEqual(len(entry["keep"]), 4)
            self.assertEqual(sorted(entry["keep"] + entry["drop"]), list(range(8)))

    def test_without_protection_the_domain_experts_are_dropped(self):
        plan = mod.build_reap_plan(self.saliency, 8, 4, [0, 1], [], 2)
        self.assertEqual(plan[0]["keep"], [0, 1, 2, 3])

    def test_unrouted_experts_are_never_protected_and_overload_is_refused(self):
        plan = mod.build_reap_plan(self.saliency, 8, 4, [0, 1], ["code"], 5)
        self.assertEqual(plan[0]["protected"]["code"], [6, 7])
        with self.assertRaises(mod.PruningRejected):
            mod.build_reap_plan(self.saliency, 8, 1, [0, 1], ["code"], 2)
        with self.assertRaises(mod.PruningRejected):
            mod.build_reap_plan(self.saliency, 8, 4, [0, 1], ["music"], 2)


if __name__ == "__main__":
    unittest.main()
