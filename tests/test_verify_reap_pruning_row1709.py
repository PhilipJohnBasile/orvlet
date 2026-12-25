import importlib.util
import os
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                      "scripts", "verify-reap-pruning-row1709.py")
spec = importlib.util.spec_from_file_location("verify_reap_pruning_row1709", SCRIPT)
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)


def saliency_layer(counts, reap=None, facets=None):
    return {"counts": counts, "reap_sum": reap or [float(value) for value in counts],
            "score_sum": [0.0] * len(counts), "facets": facets or {}}


class RebuildPlanTests(unittest.TestCase):
    def test_global_ranking_fills_the_keep_budget(self):
        saliency = {"layers": {"0": saliency_layer([10, 8, 6, 4, 2, 1, 1, 1])}}
        policy = {"experts": {"removeFraction": 0.25}}
        keep_count, plan = verifier.rebuild_plan(saliency, policy, before=8)
        self.assertEqual(keep_count, 6)
        self.assertEqual(plan[0], [0, 1, 2, 3, 4, 5])

    def test_protected_facet_keeps_its_top_routed_experts(self):
        facets = {"code": {"counts": [0, 7, 0, 6, 0, 0, 0, 5],
                           "reap_sum": [0.0, 70.0, 0.0, 60.0, 0.0, 0.0, 0.0, 50.0]}}
        saliency = {"layers": {"0": saliency_layer([10, 8, 6, 4, 2, 1, 1, 1], facets=facets)}}
        policy = {"experts": {"removeFraction": 0.5, "protectedFacets": ["code"],
                              "minKeepPerProtectedFacet": 2}}
        keep_count, plan = verifier.rebuild_plan(saliency, policy, before=8)
        self.assertEqual(keep_count, 4)
        self.assertTrue({1, 3}.issubset(plan[0]))
        self.assertEqual(len(plan[0]), 4)

    def test_score_fallback_is_router_weight_mean(self):
        bucket = {"counts": [2, 0], "score_sum": [1.0, 4.0]}
        self.assertEqual(verifier.scores(bucket), [0.5, 0.0])


if __name__ == "__main__":
    unittest.main()
