# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Teacher-to-student distillation (specs/teacher-distillation-v153.md): the masked temperature-scaled
KL, top-k renormalisation, alignment and reuse refusals, leakage, answer matching and the bounded
revision-bound teacher score queue. Model-free; the loss tests need MLX and NumPy."""

import json
import math
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import orvlet_distillation_v153 as distillation  # noqa: E402

try:
    import mlx.core as mx
    import numpy as np
except ImportError:  # pragma: no cover - the add-on always has them
    mx = None


def reference_kl(teacher, student, temperature, keep=None):
    def log_softmax(values):
        top = max(values)
        total = sum(math.exp(v - top) for v in values)
        return [v - top - math.log(total) for v in values]

    t = [v / temperature for v in teacher]
    s = [v / temperature for v in student]
    if keep is not None:
        t = [t[i] for i in keep]
        s = [s[i] for i in keep]
    lt, ls = log_softmax(t), log_softmax(s)
    return temperature * temperature * sum(math.exp(a) * (a - b) for a, b in zip(lt, ls))


def reference_tail_bucket_kl(teacher, student, temperature, keep):
    def log_softmax(values):
        top = max(values)
        total = sum(math.exp(v - top) for v in values)
        return [v - top - math.log(total) for v in values]

    t = [float(v) / temperature for v in teacher]
    s = [float(v) / temperature for v in student]
    lt, ls = log_softmax(t), log_softmax(s)
    keep_set = set(keep)
    top_kl = sum(math.exp(lt[i]) * (lt[i] - ls[i]) for i in keep)
    r = sum(math.exp(lt[j]) for j in range(len(t)) if j not in keep_set)
    q_tail = sum(math.exp(ls[j]) for j in range(len(s)) if j not in keep_set)
    tail_kl = r * (math.log(r) - math.log(max(1e-15, q_tail))) if r > 0.0 else 0.0
    return temperature * temperature * (top_kl + tail_kl)


@unittest.skipIf(mx is None, "needs MLX")
class LossTests(unittest.TestCase):
    def setUp(self):
        rng = np.random.default_rng(1553)
        self.teacher = rng.normal(size=(1, 3, 11)).astype(np.float32)
        self.student = rng.normal(size=(1, 3, 11)).astype(np.float32)

    def test_full_vocabulary_loss_matches_reference_and_respects_the_mask(self):
        mask = np.array([[1.0, 0.0, 1.0]], dtype=np.float32)
        loss, count = distillation.kd_loss(mx.array(self.student), mx.array(self.teacher), mx.array(mask), 2.0)
        expected = (reference_kl(self.teacher[0, 0], self.student[0, 0], 2.0) + reference_kl(self.teacher[0, 2], self.student[0, 2], 2.0)) / 2
        self.assertAlmostEqual(float(loss), expected, places=4)
        self.assertEqual(int(float(count)), 2)

    def test_identical_distributions_have_zero_loss(self):
        mask = np.ones((1, 3), dtype=np.float32)
        loss, _ = distillation.kd_loss(mx.array(self.teacher), mx.array(self.teacher), mx.array(mask), 1.0)
        self.assertAlmostEqual(float(loss), 0.0, places=6)

    def test_top_k_exact_tail_bucket_matches_dense_k_plus_1_and_legacy_fallback_renormalises(self):
        mask = np.array([[0.0, 1.0, 0.0]], dtype=np.float32)
        loss, _ = distillation.kd_loss(mx.array(self.student), mx.array(self.teacher), mx.array(mask), 1.5, top_k=4)
        keep = sorted(range(11), key=lambda i: -self.teacher[0, 1, i])[:4]
        expected_tail = reference_tail_bucket_kl(self.teacher[0, 1], self.student[0, 1], 1.5, keep)
        self.assertLess(abs(float(loss) - expected_tail), 1e-6)

        # Legacy cache without `tail_mass` (or explicit tail_bucket=False) falls back to top-k renormalisation.
        cache = distillation.extract_teacher_topk_cache(mx.array(self.teacher), top_k=4, temperature=1.5)
        legacy_cache = {"topk_ids": cache["topk_ids"], "topk_probs": cache["topk_probs"]}
        legacy_loss, _ = distillation.kd_loss(mx.array(self.student), legacy_cache, mx.array(mask), 1.5)
        renorm_loss, _ = distillation.kd_loss(
            mx.array(self.student), mx.array(self.teacher), mx.array(mask), 1.5, top_k=4, tail_bucket=False
        )
        expected_renorm = reference_kl(self.teacher[0, 1], self.student[0, 1], 1.5, keep)
        self.assertAlmostEqual(float(legacy_loss), expected_renorm, places=4)
        self.assertAlmostEqual(float(renorm_loss), expected_renorm, places=4)
        self.assertNotAlmostEqual(float(legacy_loss), float(loss), places=4)

    def test_sparse_tail_bucket_fkl_fp64_and_high_k_match_to_sub_1e10(self):
        rng = np.random.default_rng(20261124)
        teacher_64 = rng.normal(0.0, 4.2, size=(2, 4, 192)).astype(np.float64)
        teacher_64[..., :6] += 28.0  # realistic peaked specialist teacher distribution
        student_64 = teacher_64 + rng.normal(0.0, 0.08, size=(2, 4, 192))
        mask_64 = np.ones((2, 4), dtype=np.float64)

        cache_k32 = distillation.extract_teacher_topk_cache(teacher_64, top_k=32, temperature=1.0)
        sparse_loss_k32, _ = distillation.sparse_tail_bucket_fkl(
            student_64,
            cache_k32["topk_ids"],
            cache_k32["topk_probs"],
            tail_mass=cache_k32["tail_mass"],
            mask=mask_64,
            temperature=1.0,
        )
        # Compare against exact dense (K+1)-bucket KL in FP64
        dense_k1_terms = []
        for b in range(2):
            for pos in range(4):
                dense_k1_terms.append(
                    reference_tail_bucket_kl(teacher_64[b, pos], student_64[b, pos], 1.0, cache_k32["topk_ids"][b, pos])
                )
        self.assertLess(abs(float(sparse_loss_k32) - (sum(dense_k1_terms) / len(dense_k1_terms))), 1e-12)

        # High-K (K=96) sparse tail-bucket FKL reproduces full-vocabulary dense FKL to < 1e-10!
        cache_k96 = distillation.extract_teacher_topk_cache(teacher_64, top_k=96, temperature=1.0)
        sparse_loss_k96, _ = distillation.sparse_tail_bucket_fkl(
            student_64,
            cache_k96["topk_ids"],
            cache_k96["topk_probs"],
            tail_mass=cache_k96["tail_mass"],
            mask=mask_64,
            temperature=1.0,
        )
        full_terms = [
            reference_kl(teacher_64[b, pos], student_64[b, pos], 1.0) for b in range(2) for pos in range(4)
        ]
        self.assertLess(abs(float(sparse_loss_k96) - (sum(full_terms) / len(full_terms))), 1e-10)

    def test_sparse_tail_bucket_no_nan_or_inf_at_zero_tail_or_saturated_student_topk(self):
        mask = mx.ones((1, 2), dtype=mx.float32)
        # Case 1: r == 0 (K == V and explicit zero tail_mass)
        cache_full_k = distillation.extract_teacher_topk_cache(mx.array(self.teacher[:, :2, :]), top_k=11, temperature=1.0)
        self.assertEqual(float(mx.max(cache_full_k["tail_mass"])), 0.0)

        def loss_r_zero(s_logits):
            return distillation.kd_loss(s_logits, cache_full_k, mask, 1.0)[0]

        val_r0, grad_r0 = mx.value_and_grad(loss_r_zero)(mx.array(self.student[:, :2, :]))
        mx.eval(val_r0, grad_r0)
        self.assertTrue(math.isfinite(float(val_r0)))
        self.assertTrue(bool(mx.all(mx.isfinite(grad_r0)).item()))

        # Case 2: sum(q_topK) -> 1 (student puts extreme +90 logit mass on topK, starving tail)
        cache_k3 = distillation.extract_teacher_topk_cache(mx.array(self.teacher[:, :2, :]), top_k=3, temperature=1.0)
        extreme_student = np.full((1, 2, 11), -80.0, dtype=np.float32)
        top_indices = np.array(cache_k3["topk_ids"])
        for pos in range(2):
            extreme_student[0, pos, top_indices[0, pos]] = 80.0

        def loss_q_sat(s_logits):
            return distillation.kd_loss(s_logits, cache_k3, mask, 1.0)[0]

        val_sat, grad_sat = mx.value_and_grad(loss_q_sat)(mx.array(extreme_student))
        mx.eval(val_sat, grad_sat)
        self.assertTrue(math.isfinite(float(val_sat)))
        self.assertTrue(bool(mx.all(mx.isfinite(grad_sat)).item()))

    def test_batch_mask_covers_completion_and_end_tokens_only(self):
        inputs, targets, mask = distillation.batch_arrays([([1, 2, 3, 4, 5], 3), ([1, 2, 9], 2)])
        self.assertEqual(np.array(mask).tolist(), [[0.0, 0.0, 1.0, 1.0], [0.0, 1.0, 0.0, 0.0]])
        self.assertEqual(np.array(targets)[0].tolist(), [2, 3, 4, 5])


class ContractTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="orvlet-distill-test-")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def model(self, name, tokenizer="tok-a", license_id="apache-2.0", vocab=100):
        path = os.path.join(self.root, name)
        os.makedirs(path)
        with open(os.path.join(path, "config.json"), "w") as handle:
            json.dump({"vocab_size": vocab}, handle)
        with open(os.path.join(path, "tokenizer.json"), "w") as handle:
            handle.write(tokenizer)
        with open(os.path.join(path, "model.safetensors"), "w") as handle:
            handle.write(name)
        if license_id:
            with open(os.path.join(path, "README.md"), "w") as handle:
                handle.write("---\nlicense: %s\n---\n# model\n" % license_id)
        return path

    def test_identical_tokenizers_align_and_others_are_refused(self):
        teacher = distillation.model_identity(self.model("teacher"))
        student = distillation.model_identity(self.model("student"))
        self.assertIsNone(distillation.check_alignment(teacher, student))
        self.assertNotEqual(teacher["revisionSHA256"], student["revisionSHA256"])
        other = distillation.model_identity(self.model("other", tokenizer="tok-b"))
        self.assertEqual(distillation.check_alignment(teacher, other)[0], "tokenizer_mismatch")
        wide = distillation.model_identity(self.model("wide", vocab=101))
        self.assertEqual(distillation.check_alignment(teacher, wide)[0], "vocabulary_mismatch")
        self.assertEqual(distillation.check_alignment(teacher, student, "explicit-map")[0], "alignment_unsupported")

    def test_teacher_reuse_terms_must_be_admitted(self):
        self.assertIsNone(distillation.check_reuse(distillation.model_identity(self.model("ok"))))
        self.assertEqual(distillation.check_reuse(distillation.model_identity(self.model("restricted", license_id="other")))[0], "teacher_reuse_not_admitted")
        self.assertEqual(distillation.check_reuse(distillation.model_identity(self.model("unknown", license_id=None)))[0], "teacher_reuse_not_admitted")

    def test_leakage_uses_normalised_prompts(self):
        train = [{"prompt": "What is 2 times 3?", "completion": "6"}]
        held = [{"prompt": "  what is 2   TIMES 3? ", "completion": "6"}, {"prompt": "What is 4 times 3?", "completion": "12"}]
        self.assertEqual(len(distillation.leakage(train, held)), 1)

    def test_answer_matching(self):
        self.assertTrue(distillation.final_answer_matches("182.", "182"))
        self.assertFalse(distillation.final_answer_matches("26 × 7 = 182.", "182"))
        self.assertTrue(distillation.lenient_answer_matches("26 × 7 = 182.", "182"))
        self.assertFalse(distillation.lenient_answer_matches("182 is close, 183", "182"))

    def test_rejected_run_writes_a_report_before_loading_models(self):
        teacher = self.model("teacher", tokenizer="tok-a")
        student = self.model("student", tokenizer="tok-b")
        data = os.path.join(self.root, "train.jsonl")
        with open(data, "w") as handle:
            handle.write(json.dumps({"prompt": "a", "completion": "b"}) + "\n")
        config = {
            "experimentDirectory": os.path.join(self.root, "run"), "name": "x", "createdAt": "2026-10-17T00:00:00Z",
            "objective": {"kind": "logit", "payload": "full", "temperature": 2.0},
            "teacher": {"modelId": "t", "path": teacher}, "student": {"modelId": "s", "path": student},
            "data": {"trainPath": data, "heldOutPath": data},
            "training": {"iterations": 1, "batchSize": 1, "learningRate": 0.0001, "rank": 2, "scale": 1, "numLayers": 1, "maxSequenceLength": 32, "seed": 1},
        }
        path = os.path.join(self.root, "config.json")
        with open(path, "w") as handle:
            json.dump(config, handle)
        events = []

        class Control:
            request = None

        report = distillation.distill(path, events.append, Control())
        self.assertEqual(report["status"], "rejected")
        self.assertEqual(report["rejections"][0]["code"], "tokenizer_mismatch")
        with open(os.path.join(self.root, "run", "report.json")) as handle:
            self.assertEqual(json.load(handle)["rejections"][0]["code"], "tokenizer_mismatch")
        self.assertEqual(events[-1]["event"], "error")


class ScoreQueueTests(unittest.TestCase):
    def make(self, responder, budget=100, deadline=10.0, in_flight=2):
        self.time = [0.0]
        return distillation.TeacherScoreQueue(responder, "rev", in_flight, deadline, budget, clock=lambda: self.time[0])

    def good(self, request_id, tokens):
        return {"revisionSHA256": "rev", "sequenceSHA256": distillation.TeacherScoreQueue.sequence_digest(tokens), "positions": len(tokens) - 1, "logits": "L"}

    def test_admits_only_matching_revision_bound_responses(self):
        queue = self.make(self.good)
        self.assertTrue(queue.submit("a", [1, 2, 3], 2))
        self.assertTrue(queue.submit("b", [1, 2, 4], 2))
        self.assertFalse(queue.submit("c", [1, 2, 5], 2), "a third request exceeds the in-flight bound")
        self.assertEqual(sorted(queue.drain()), ["a", "b"])
        self.assertEqual(queue.counts["queueFull"], 1)
        self.assertEqual(queue.peak_in_flight, 2)

    def test_refuses_stale_mismatched_incomplete_and_late_scores(self):
        cases = {
            "stale": lambda rid, tokens: {**self.good(rid, tokens), "revisionSHA256": "other"},
            "mismatched": lambda rid, tokens: self.good(rid, tokens[:-1] + [99]) | {"positions": len(tokens) - 1},
            "incomplete": lambda rid, tokens: {**self.good(rid, tokens), "positions": 1},
        }
        for reason, responder in cases.items():
            queue = self.make(responder)
            queue.submit("a", [1, 2, 3], 2)
            self.assertEqual(queue.drain(), {}, reason)
            self.assertEqual(queue.counts[reason], 1, reason)

        def late(rid, tokens):
            self.time[0] += 11.0
            return self.good(rid, tokens)

        queue = self.make(late)
        queue.submit("a", [1, 2, 3], 2)
        self.assertEqual(queue.drain(), {})
        self.assertEqual(queue.counts["timedOut"], 1)

    def test_budget_is_charged_once_and_cancel_discards_in_flight_work(self):
        calls = []
        queue = self.make(lambda rid, tokens: calls.append(rid) or self.good(rid, tokens), budget=5)
        self.assertTrue(queue.submit("a", [1, 2, 3], 2))
        self.assertFalse(queue.submit("b", [1, 2, 3], 2), "the budget refuses work it cannot pay for")
        self.assertEqual(queue.charged_tokens, 3)
        queue.cancel()
        self.assertEqual(queue.drain(), {})
        self.assertEqual(calls, [], "cancelled work is never sent to the teacher")
        self.assertFalse(queue.submit("c", [1], 0))
        self.assertEqual(queue.counts["cancelled"], 2)


class CollatedPolarityCpuTests(unittest.TestCase):
    """Pure-CPU (NumPy only, zero MLX/GPU) failure-mode #46 post-collation gradient & polarity checks."""

    def test_hand_labeled_post_collation_gradients_and_negative_echo_eos_protection(self):
        import numpy as np

        eos_id = 2
        # Batch of 2 sequences, length 5, vocab 8:
        # Row 0: [ignored prompt, ignored(-100), supervised code(4), supervised EOS(2), ignored pad]
        # Row 1: [ignored prompt, supervised code(5), negative suffix-echo first token(2!), negative suffix-echo cont(6), supervised EOS(2)]
        targets = np.array(
            [
                [1, -100, 4, eos_id, 0],
                [1, 5, eos_id, 6, eos_id],
            ],
            dtype=np.int64,
        )
        mask = np.array(
            [
                [0.0, 1.0, 1.0, 1.0, 0.0],
                [0.0, 1.0, 1.0, 1.0, 1.0],
            ],
            dtype=np.float64,
        )
        negative_echo_mask = np.array(
            [
                [False, False, False, False, False],
                [False, False, True, True, False],
            ],
            dtype=np.bool_,
        )
        rng = np.random.default_rng(4646)
        student_logits = rng.normal(0.0, 0.6, size=(2, 5, 8)).astype(np.float64)
        teacher_logits = rng.normal(0.0, 0.8, size=(2, 5, 8)).astype(np.float64)
        # Align teacher top preference with supervised targets on supervised tokens so combined loss polarity is well-defined
        for b, pos in ((0, 2), (0, 3), (1, 1), (1, 4)):
            teacher_logits[b, pos, int(targets[b, pos])] += 6.0
        teacher_cache = distillation.extract_teacher_topk_cache(teacher_logits, top_k=4, temperature=1.0)

        # 1) Pure CE + EOS role weighting + negative echo guard
        report_ce = distillation.verify_collated_objective_polarity(
            student_logits,
            targets,
            mask,
            hard_label_weight=1.0,
            eos_token_id=eos_id,
            eos_weight=5.0,
            negative_echo_mask=negative_echo_mask,
            strict=True,
        )
        self.assertTrue(report_ce["passed"])
        self.assertEqual(report_ce["ignoredMaxAbsGrad"], 0.0)
        self.assertTrue(report_ce["targetLogitIncreaseLowersLoss"])
        self.assertTrue(report_ce["negativeEchoFirstTokenZeroEosRole"])
        self.assertEqual(len(report_ce["negativeEchoFirstTokens"]), 1)
        self.assertEqual(report_ce["negativeEchoFirstTokens"][0]["position"], (1, 2))
        self.assertEqual(report_ce["negativeEchoFirstTokens"][0]["weight"], 0.0)
        self.assertFalse(report_ce["negativeEchoFirstTokens"][0]["hasPositiveEosRole"])

        # 2) Combined CE + exact sparse tail-bucket FKL analytical gradient matches central finite differences
        loss_val, grad, weights, _ = distillation.collated_objective_value_and_logit_grad(
            student_logits,
            targets,
            mask,
            teacher_cache=teacher_cache,
            temperature=1.0,
            hard_label_weight=0.5,
            eos_token_id=eos_id,
            eos_weight=5.0,
            negative_echo_mask=negative_echo_mask,
        )
        self.assertTrue(math.isfinite(loss_val))
        # Verify analytical gradient vs numerical finite difference across ALL positions and logits
        eps = 1e-6
        num_grad = np.zeros_like(student_logits)
        for b in range(2):
            for p in range(5):
                for v in range(8):
                    plus = student_logits.copy()
                    minus = student_logits.copy()
                    plus[b, p, v] += eps
                    minus[b, p, v] -= eps
                    lp, _, _, _ = distillation.collated_objective_value_and_logit_grad(
                        plus, targets, mask, teacher_cache=teacher_cache, temperature=1.0,
                        hard_label_weight=0.5, eos_token_id=eos_id, eos_weight=5.0, negative_echo_mask=negative_echo_mask,
                    )
                    lm, _, _, _ = distillation.collated_objective_value_and_logit_grad(
                        minus, targets, mask, teacher_cache=teacher_cache, temperature=1.0,
                        hard_label_weight=0.5, eos_token_id=eos_id, eos_weight=5.0, negative_echo_mask=negative_echo_mask,
                    )
                    num_grad[b, p, v] = (lp - lm) / (2.0 * eps)
        np.testing.assert_allclose(grad, num_grad, atol=1e-7, rtol=1e-6)
        # Ignored positions (including negative echo first token (1, 2) and -100 target (0, 1)) have exact zero gradient
        self.assertEqual(float(np.max(np.abs(grad[weights == 0.0]))), 0.0)
        report_mix = distillation.verify_collated_objective_polarity(
            student_logits,
            targets,
            mask,
            teacher_cache=teacher_cache,
            temperature=1.0,
            hard_label_weight=0.5,
            eos_token_id=eos_id,
            eos_weight=5.0,
            negative_echo_mask=negative_echo_mask,
            strict=True,
        )
        self.assertTrue(report_mix["passed"])


class SparsePreflightAndMemoryPolicyCpuTests(unittest.TestCase):
    """Pure-CPU (NumPy only, zero MLX/GPU) sparse distillation preflight & TeacherMemoryPolicy tests."""

    def test_validate_sparse_teacher_cache_preflight_code_eos_stats_and_legacy_compat(self):
        import numpy as np

        rng = np.random.default_rng(2026)
        # Construct sharp code tokens (low tail mass) and flattened high-temp EOS tokens (high tail mass)
        logits = rng.normal(0.0, 1.0, size=(2, 4, 64)).astype(np.float64)
        logits[..., :4] += 10.0  # sharp code distributions -> tiny tail mass at tau=1.0
        eos_positions = np.array([[False, False, False, True], [False, False, False, True]], dtype=np.bool_)
        mask = np.array([[1.0, 1.0, 1.0, 1.0], [0.0, 1.0, 1.0, 1.0]], dtype=np.float64)

        cache_t1 = distillation.extract_teacher_topk_cache(logits, top_k=8, temperature=1.0)
        summary = distillation.validate_sparse_teacher_cache(
            cache_t1,
            expected_temperature=1.0,
            vocab_size=64,
            mask=mask,
            eos_positions=eos_positions,
            max_code_p95_tail_mass=0.05,
            max_eos_p95_tail_mass=0.05,
        )
        self.assertTrue(summary["valid"])
        self.assertFalse(summary["legacyMode"])
        self.assertEqual(summary["codeTailMass"]["count"], 5)
        self.assertEqual(summary["eosTailMass"]["count"], 2)
        self.assertLess(summary["maxProbSumError"], 1e-12)
        self.assertLess(summary["codeTailMass"]["p95"], 0.05)
        self.assertLess(summary["eosTailMass"]["p95"], 0.05)

        # Temperature mismatch rejected loudly
        with self.assertRaises(distillation.Rejection) as raised:
            distillation.validate_sparse_teacher_cache(cache_t1, expected_temperature=1.5, vocab_size=64)
        self.assertEqual(raised.exception.code, "sparse_cache_temperature_mismatch")

        # kd_loss also refuses temperature mismatch on sparse cache
        with self.assertRaises(distillation.Rejection) as raised:
            distillation.kd_loss(logits, cache_t1, mask, temperature=1.5)
        self.assertEqual(raised.exception.code, "sparse_cache_temperature_mismatch")

        # Shape mismatch, duplicate ids, and probability-sum corruption rejected loudly
        bad_shape = {**cache_t1, "topk_probs": cache_t1["topk_probs"][..., :-1]}
        with self.assertRaises(distillation.Rejection) as raised:
            distillation.validate_sparse_teacher_cache(bad_shape, expected_temperature=1.0, vocab_size=64)
        self.assertEqual(raised.exception.code, "sparse_cache_shape_mismatch")

        dup_ids = cache_t1["topk_ids"].copy()
        dup_ids[0, 0, 1] = dup_ids[0, 0, 0]
        with self.assertRaises(distillation.Rejection) as raised:
            distillation.validate_sparse_teacher_cache({**cache_t1, "topk_ids": dup_ids}, expected_temperature=1.0, vocab_size=64)
        self.assertEqual(raised.exception.code, "sparse_cache_duplicate_support")

        bad_sum = {**cache_t1, "tail_mass": cache_t1["tail_mass"] + 0.25}
        with self.assertRaises(distillation.Rejection) as raised:
            distillation.validate_sparse_teacher_cache(bad_sum, expected_temperature=1.0, vocab_size=64)
        self.assertEqual(raised.exception.code, "sparse_cache_prob_sum_error")

        # High temperature flattens EOS into tail bucket and fails separate EOS p95 tail-mass gate
        flat_eos_logits = logits.copy()
        flat_eos_logits[:, 3, :] = 0.0  # uniform over 64 -> top-8 keeps 12.5%, tail=87.5%
        cache_flat_eos = distillation.extract_teacher_topk_cache(flat_eos_logits, top_k=8, temperature=1.5)
        with self.assertRaises(distillation.Rejection) as raised:
            distillation.validate_sparse_teacher_cache(
                cache_flat_eos,
                expected_temperature=1.5,
                vocab_size=64,
                mask=mask,
                eos_positions=eos_positions,
                max_code_p95_tail_mass=0.25,
                max_eos_p95_tail_mass=0.10,
            )
        self.assertEqual(raised.exception.code, "sparse_cache_eos_tail_mass_exceeded")

        # Explicit legacy compatibility (omitting tail_mass)
        legacy = {"topk_ids": cache_t1["topk_ids"], "topk_probs": cache_t1["topk_probs"], "temperature": 1.0}
        legacy_ok = distillation.validate_sparse_teacher_cache(legacy, expected_temperature=1.0, vocab_size=64, allow_legacy_without_tail=True)
        self.assertTrue(legacy_ok["legacyMode"])
        with self.assertRaises(distillation.Rejection) as raised:
            distillation.validate_sparse_teacher_cache(legacy, expected_temperature=1.0, vocab_size=64, allow_legacy_without_tail=False)
        self.assertEqual(raised.exception.code, "sparse_cache_missing_tail_mass")

        # Pure-CPU NumPy collation validates consistency across batch caches
        c1 = distillation.extract_teacher_topk_cache(logits[:1, :2, :], top_k=8, temperature=1.0)
        c2 = distillation.extract_teacher_topk_cache(logits[1:2, :3, :], top_k=8, temperature=1.0)
        collated = distillation.collate_sparse_teacher_caches([c1, c2], width=4)
        self.assertEqual(collated["topk_ids"].shape, (2, 4, 8))
        self.assertEqual(collated["tail_mass"].shape, (2, 4))
        c_wrong_temp = distillation.extract_teacher_topk_cache(logits[1:2, :3, :], top_k=8, temperature=1.5)
        with self.assertRaises(distillation.Rejection) as raised:
            distillation.collate_sparse_teacher_caches([c1, c_wrong_temp], width=4)
        self.assertEqual(raised.exception.code, "sparse_cache_temperature_mismatch")

    def test_teacher_memory_policy_applies_clears_and_restores_without_gpu(self):
        class FakeBackend:
            def __init__(self):
                self.cache_limit = 999
                self.wired_limit = 8888
                self.cache_calls = []
                self.wired_calls = []
                self.clears = 0

            def set_cache_limit(self, limit):
                prev = self.cache_limit
                self.cache_limit = limit
                self.cache_calls.append(limit)
                return prev

            def set_wired_limit(self, limit):
                prev = self.wired_limit
                self.wired_limit = limit
                self.wired_calls.append(limit)
                return prev

            def clear_cache(self):
                self.clears += 1

        backend = FakeBackend()
        policy = distillation.TeacherMemoryPolicy.from_config(
            {"cacheLimitBytes": 4 * 1024**3, "wiredLimitBytes": 64 * 1024**3, "clearEvery": 3, "runGc": True}
        )
        policy.apply(backend)
        self.assertEqual(backend.cache_limit, 4 * 1024**3)
        self.assertEqual(backend.wired_limit, 64 * 1024**3)
        flushed = [policy.on_step(backend) for _ in range(7)]
        self.assertEqual(flushed, [False, False, True, False, False, True, False])
        self.assertEqual(backend.clears, 2)
        policy.restore(backend)
        self.assertEqual(backend.cache_limit, 999)
        self.assertEqual(backend.wired_limit, 8888)
        self.assertEqual(backend.clears, 3)
        stats = policy.stats()
        self.assertEqual(stats["scoredViews"], 7)
        self.assertEqual(stats["cacheClears"], 3)
        self.assertEqual(stats["gcRuns"], 2)

        with self.assertRaises(ValueError):
            distillation.TeacherMemoryPolicy(cache_limit_bytes=128, wired_limit_bytes=64)
        with self.assertRaises(ValueError):
            distillation.TeacherMemoryPolicy(clear_every=0)


if __name__ == "__main__":
    unittest.main()
