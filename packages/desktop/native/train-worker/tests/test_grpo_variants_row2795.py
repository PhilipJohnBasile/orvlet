# SPDX-License-Identifier: Apache-2.0
"""Row 2795: GRPO, Dr. GRPO, DAPO, GSPO and RLOO advantages, objectives, verifier rewards and filtering."""
import math
import sys
import tempfile
import unittest
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(WORKER))

import orvlet_grpo as grpo  # noqa: E402


def mlx_available():
    try:
        import mlx.core  # noqa: F401
        import mlx_lm  # noqa: F401

        return True
    except Exception:
        return False


class VariantAdvantageTests(unittest.TestCase):
    def test_grpo_normalises_by_population_standard_deviation(self):
        advantages = grpo.variant_advantages([1.0, 0.0, 0.0, 1.0], "grpo")
        self.assertAlmostEqual(sum(advantages), 0.0, places=9)
        # mean 0.5, population std 0.5, so a reward of 1 has advantage +1.
        self.assertAlmostEqual(advantages[0], 1.0, places=9)
        self.assertAlmostEqual(advantages[1], -1.0, places=9)

    def test_dr_grpo_keeps_the_mean_baseline_without_the_std_division(self):
        advantages = grpo.variant_advantages([1.0, 0.0, 0.0, 0.0], "dr_grpo")
        self.assertEqual(advantages, [0.75, -0.25, -0.25, -0.25])

    def test_rloo_uses_the_leave_one_out_mean(self):
        advantages = grpo.variant_advantages([1.0, 0.0, 0.0], "rloo")
        self.assertAlmostEqual(advantages[0], 1.0 - 0.0)
        self.assertAlmostEqual(advantages[1], 0.0 - 0.5)
        self.assertAlmostEqual(sum(advantages), 0.0)

    def test_dapo_and_gspo_share_the_grpo_advantage(self):
        self.assertEqual(grpo.variant_advantages([0.0, 1.0], "dapo"), grpo.variant_advantages([0.0, 1.0], "grpo"))
        self.assertEqual(grpo.variant_advantages([0.0, 1.0], "gspo"), grpo.variant_advantages([0.0, 1.0], "grpo"))

    def test_uniform_groups_have_no_signal_and_unknown_variants_are_refused(self):
        for variant in grpo.VARIANTS:
            self.assertIsNone(grpo.variant_advantages([0.5, 0.5, 0.5], variant))
        with self.assertRaises(ValueError):
            grpo.variant_advantages([0.0, 1.0], "ppo")

    def test_script_rewards_can_be_partial_and_are_bounded(self):
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / "partial.py"
            script.write_text(
                "import json, sys\n"
                "for line in sys.stdin:\n"
                "    item = json.loads(line)\n"
                "    answer = item['expected']\n"
                "    seen = item['response'].strip()\n"
                "    print(json.dumps({'reward': 1.0 if seen == answer else (0.5 if answer in seen else 0.0)}), flush=True)\n"
            )
            rewarder = grpo.RewardFunction(folder, "partial.py")
            try:
                self.assertEqual(rewarder.score(0, "q", "42", "42"), 1.0)
                self.assertEqual(rewarder.score(1, "q", "42", "the answer is 42"), 0.5)
                self.assertEqual(rewarder.score(2, "q", "42", "nope"), 0.0)
                self.assertEqual(rewarder.calls, 3)
            finally:
                rewarder.close()

    def test_a_verifier_outside_the_dataset_folder_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaises(ValueError):
                grpo.RewardFunction(folder, "../outside.py")
            with self.assertRaises(ValueError):
                grpo.RewardFunction(folder, "missing.py")


class NormalisationTests(unittest.TestCase):
    def test_each_variant_reduces_the_objective_its_own_way(self):
        self.assertEqual(grpo.normalisation_for("dapo"), "token")
        self.assertEqual(grpo.normalisation_for("dr_grpo"), "constant")
        self.assertEqual(grpo.normalisation_for("grpo"), "sequence")
        self.assertEqual(grpo.normalisation_for("gspo"), "sequence")
        self.assertEqual(grpo.normalisation_for("rloo"), "sequence")


class UpdateBatchTests(unittest.TestCase):
    def group(self, rewards):
        return [{"sequence": [1, 2, 3], "promptLength": 1, "reward": value} for value in rewards]

    def test_dapo_filters_all_correct_prompts_as_well_as_uniform_groups(self):
        groups = [self.group([1.0, 1.0, 1.0]), self.group([0.0, 0.0, 0.0]), self.group([0.0, 1.0, 1.0])]
        sequences, _lengths, _advantages, rewards, filtered = grpo._make_update_batch(groups, "dapo")
        self.assertEqual(filtered, 2)
        self.assertEqual(len(sequences), 3)
        self.assertEqual(len(rewards), 9)

    def test_other_variants_keep_a_variegated_group_that_is_all_correct(self):
        groups = [self.group([1.0, 1.0, 1.0])]
        sequences, _lengths, _advantages, _rewards, filtered = grpo._make_update_batch(groups, "grpo")
        self.assertEqual((len(sequences), filtered), (0, 1))
        partial = [self.group([0.5, 1.0, 0.5])]
        sequences, _lengths, _advantages, _rewards, filtered = grpo._make_update_batch(partial, "grpo")
        self.assertEqual((len(sequences), filtered), (3, 0))


@unittest.skipUnless(mlx_available(), "needs an interpreter with MLX and mlx-lm")
class ObjectiveTests(unittest.TestCase):
    def tensors(self):
        import mlx.core as mx

        policy = mx.array([[-0.2, -1.0, -3.0], [-0.5, -0.7, -2.0]])
        old = mx.array([[-0.4, -1.0, -3.0], [-0.5, -0.6, -2.0]])
        reference = mx.array([[-0.3, -1.0, -3.0], [-0.5, -0.6, -2.0]])
        mask = mx.array([[True, True, False], [True, True, True]])
        return policy, old, reference, mask, mx.array([0.5, -0.5])

    def test_every_variant_returns_a_finite_loss(self):
        import mlx.core as mx

        for variant in grpo.VARIANTS:
            loss = grpo.grpo_objective(*self.tensors(), 0.2, 0.04, variant=variant)
            mx.eval(loss)
            self.assertTrue(math.isfinite(float(loss.item())), variant)

    def test_dapo_uses_the_higher_clip_bound_and_token_normalisation(self):
        import mlx.core as mx

        policy, old, reference, mask, advantages = self.tensors()
        low = grpo.grpo_objective(policy, old, reference, mask, advantages, 0.2, 0.04, variant="dapo", clip_epsilon_high=0.2)
        high = grpo.grpo_objective(policy, old, reference, mask, advantages, 0.2, 0.04, variant="dapo", clip_epsilon_high=0.9)
        mx.eval(low, high)
        self.assertNotEqual(float(low.item()), float(high.item()))

    def test_gspo_clips_the_sequence_ratio_not_each_token(self):
        import mlx.core as mx

        # Two action tokens per response: log ratios 1.0 and 0.0. GSPO sees the sequence mean (0.5, ratio 1.65);
        # token-level GRPO sees one ratio of 2.72 and one of 1.0, which clip differently.
        policy = mx.array([[-0.1, -1.0], [-0.1, -1.0]])
        old = mx.array([[-1.1, -1.0], [-1.1, -1.0]])
        reference = old
        mask = mx.array([[True, True], [True, True]])
        advantages = mx.array([5.0, -5.0])
        # Token-level GRPO clips the first token's ratio; GSPO clips the sequence ratio instead.
        token_loss = grpo.grpo_objective(policy, old, reference, mask, advantages, 0.2, 0.0, variant="grpo")
        sequence_loss = grpo.grpo_objective(policy, old, reference, mask, advantages, 0.2, 0.0, variant="gspo")
        mx.eval(token_loss, sequence_loss)
        self.assertNotAlmostEqual(float(token_loss.item()), float(sequence_loss.item()), places=6)

    def test_an_inverted_clip_band_is_refused(self):
        with self.assertRaises(ValueError):
            grpo.grpo_objective(*self.tensors(), 0.3, 0.04, variant="dapo", clip_epsilon_high=0.2)

    def test_eos_protection_zeros_negative_eos_advantage_and_preserves_positive_eos_advantage(self):
        import mlx.core as mx

        # Row 0: positive advantage (+2.0), tokens [10, 99(EOS)] -> EOS stays +2.0
        # Row 1: negative advantage (-2.0), tokens [11, 99(EOS)] -> token 11 stays -2.0, EOS 99 becomes 0.0!
        policy = mx.array([[-0.3, -0.4], [-0.3, -0.4]], dtype=mx.float32)
        old = mx.array([[-0.3, -0.4], [-0.3, -0.4]], dtype=mx.float32)
        reference = policy
        mask = mx.array([[True, True], [True, True]])
        target_tokens = mx.array([[10, 99], [11, 99]], dtype=mx.int32)
        advantages = mx.array([2.0, -2.0], dtype=mx.float32)

        protected = grpo.apply_eos_advantage_protection(advantages, target_tokens, eos_token_ids=[99], protect_eos_tokens=True)
        mx.eval(protected)
        self.assertEqual(protected.tolist(), [[2.0, 2.0], [-2.0, 0.0]])

        def protected_loss(p):
            return grpo.grpo_objective(
                p, old, reference, mask, advantages, 0.2, 0.0,
                protect_eos_tokens=True, eos_token_ids=[99], target_tokens=target_tokens,
            )

        def unprotected_loss(p):
            return grpo.grpo_objective(
                p, old, reference, mask, advantages, 0.2, 0.0,
                protect_eos_tokens=False, eos_token_ids=[99], target_tokens=target_tokens,
            )

        _, grad_prot = mx.value_and_grad(protected_loss)(policy)
        _, grad_unprot = mx.value_and_grad(unprotected_loss)(policy)
        mx.eval(grad_prot, grad_unprot)
        # Positive EOS token (row 0, col 1) keeps negative loss gradient (pushes logprob UP)
        self.assertLess(float(grad_prot[0, 1].item()), -0.1)
        self.assertAlmostEqual(float(grad_prot[0, 1].item()), float(grad_unprot[0, 1].item()), places=6)
        # Negative non-EOS token (row 1, col 0) keeps positive loss gradient (pushes logprob DOWN)
        self.assertGreater(float(grad_prot[1, 0].item()), 0.1)
        # Negative EOS token (row 1, col 1) has EXACT 0.0 gradient when protected, vs > 0 when unprotected!
        self.assertEqual(float(grad_prot[1, 1].item()), 0.0)
        self.assertGreater(float(grad_unprot[1, 1].item()), 0.1)


class StopCalibrationHeadroomAndFlywheelTests(unittest.TestCase):
    def test_headroom_gate_blocks_zero_reward_wall_and_zero_pass_at_k(self):
        # Blueprint FT07 case: pass@1 = 10%, pass@8 = 15% (85% zero-reward wall, 5% headroom < 10%)
        wall = grpo.evaluate_rl_headroom_gate(0.10, 0.15, k=8, min_headroom=0.10)
        self.assertFalse(wall["allowed"])
        self.assertEqual(wall["recommendation"], "route_to_distillation")
        self.assertEqual(wall["reason"], "insufficient_headroom")
        self.assertAlmostEqual(wall["zeroRewardWall"], 0.85)

        zero_pk = grpo.evaluate_rl_headroom_gate(0.0, 0.0, k=8, min_headroom=0.05)
        self.assertFalse(zero_pk["allowed"])
        self.assertEqual(zero_pk["recommendation"], "route_to_distillation")
        self.assertEqual(zero_pk["reason"], "zero_pass_at_k")

        with self.assertRaises(grpo.HeadroomGateBlocked) as ctx:
            grpo.precheck_rl_headroom(0.10, 0.15, k=8, min_headroom=0.10, raise_on_block=True)
        self.assertEqual(ctx.exception.gate["recommendation"], "route_to_distillation")

        # Healthy post-distillation headroom opens RL
        ready = grpo.evaluate_rl_headroom_gate(0.18, 0.46, k=8, min_headroom=0.10)
        self.assertTrue(ready["allowed"])
        self.assertEqual(ready["recommendation"], "proceed_to_rl")
        self.assertIsNone(ready["reason"])

    def test_precheck_rl_headroom_restores_draw_multiplicity_and_excludes_greedy_draws(self):
        # Deduped rollout group: 1 passing draw (multiplicity 2), 1 failing draw (multiplicity 6), plus 1 greedy draw
        groups = [
            [
                {"reward": 1.0, "multiplicity": 2, "greedy": False},
                {"reward": 0.0, "multiplicity": 6, "greedy": False},
                {"reward": 1.0, "multiplicity": 4, "greedy": True},  # greedy must never inflate stochastic pass@k
            ]
        ]
        gate = grpo.precheck_rl_headroom(groups=groups, k=8, min_headroom=0.10)
        self.assertAlmostEqual(gate["passAt1"], 2.0 / 8.0)
        self.assertAlmostEqual(gate["passAtK"], 1.0)
        self.assertTrue(gate["allowed"])

    def test_diversity_collapse_triggers_stop_when_pass1_rises_while_passk_stalls_or_falls(self):
        collapsing = [
            {"round": 1, "passAt1": 0.22, "passAtK": 0.55},
            {"round": 2, "passAt1": 0.31, "passAtK": 0.54},
        ]
        verdict = grpo.evaluate_diversity_collapse(collapsing, k=8)
        self.assertTrue(verdict["collapsed"])
        self.assertEqual(verdict["signal"], "stop_flywheel_diversity_collapse")
        self.assertEqual(verdict["triggeredAtRound"], 2)

        # Negative control: both pass@1 and pass@8 improve -> continue flywheel
        healthy = [
            {"round": 1, "passAt1": 0.22, "passAtK": 0.55},
            {"round": 2, "passAt1": 0.30, "passAtK": 0.62},
        ]
        ok = grpo.evaluate_diversity_collapse(healthy, k=8)
        self.assertFalse(ok["collapsed"])
        self.assertEqual(ok["signal"], "continue_flywheel")

        with self.assertRaises(ValueError):
            grpo.evaluate_diversity_collapse(healthy, k=2)

    def test_flywheel_70_30_mix_enforces_real_anchor_floor_and_refuses_pure_synthetic(self):
        fresh = [{"id": f"f{i}", "score": float(i)} for i in range(70)]
        anchors = [{"id": f"a{i}"} for i in range(50)]
        mix = grpo.assemble_flywheel_sft_mix(fresh, anchors, min_anchor_share=0.30)
        self.assertEqual(len(mix["freshKept"]), 70)
        self.assertEqual(len(mix["anchorKept"]), 30)
        self.assertAlmostEqual(mix["anchorShare"], 0.30)
        self.assertAlmostEqual(mix["syntheticShare"], 0.70)

        # Limited anchor pool (6 anchors, 30 fresh): caps fresh to floor(6 * 0.7 / 0.3) = 14 highest-scored items
        capped = grpo.assemble_flywheel_sft_mix(fresh[:30], anchors[:6], min_anchor_share=0.30)
        self.assertEqual(len(capped["anchorKept"]), 6)
        self.assertEqual(len(capped["freshKept"]), 14)
        self.assertGreaterEqual(capped["anchorShare"], 0.30)
        self.assertEqual([item["id"] for item in capped["freshKept"]][-1], "f29")
        self.assertTrue(grpo.validate_flywheel_anchor_mix(14, 6, 0.30)["valid"])
        self.assertFalse(grpo.validate_flywheel_anchor_mix(30, 6, 0.30)["valid"])

        # Negative control: pure synthetic recursion (0 anchors) is refused
        with self.assertRaises(ValueError):
            grpo.assemble_flywheel_sft_mix(fresh[:5], [], min_anchor_share=0.30)
        self.assertEqual(grpo.validate_flywheel_anchor_mix(5, 0, 0.30)["reason"], "pure_synthetic_recursion")


if __name__ == "__main__":
    unittest.main()
