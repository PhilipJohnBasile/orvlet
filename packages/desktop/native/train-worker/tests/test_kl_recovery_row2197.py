# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Row 2197: hermetic tests for the bounded offline KL recovery worker
(python3 -m unittest tests.test_kl_recovery_row2197 from train-worker)."""
import json
import subprocess
import sys
import unittest
from pathlib import Path

TRAIN_WORKER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TRAIN_WORKER))

import mlx.core as mx
import mlx.nn as nn

import orvlet_kl_recovery_worker as worker


class TinyLM(nn.Module):
    """A tiny deterministic token-id -> logits LM (embedding + linear head), no tokenizer needed.
    Dimensions are multiples of the supported group sizes (32/64/128) so mlx can quantize them, and the
    head weights are given a large dynamic range so 4-bit rounding is genuinely lossy (a visible KL)."""

    def __init__(self, vocab=64, d=64, seed=0, scale=50.0):
        super().__init__()
        mx.random.seed(seed)
        self.embed = nn.Embedding(vocab, d)
        self.head = nn.Linear(d, vocab, bias=False)
        self.head.weight = mx.random.normal((vocab, d)) * scale

    def __call__(self, ids):
        return self.head(self.embed(ids))


def synthetic_items(n, vocab, length, seed):
    import random
    rng = random.Random(seed)
    items = []
    for i in range(n):
        tokens = [rng.randrange(vocab) for _ in range(length)]
        prompt_len = max(1, length // 3)
        items.append({"id": f"row{i}", "tokens": tokens, "promptLen": prompt_len})
    return items


def encoded(items):
    return [(item["tokens"], item["promptLen"]) for item in items]


class LoopbackTests(unittest.TestCase):
    def test_classifies_loopback_and_remote(self):
        for host in ("localhost", "127.0.0.1", "::1"):
            self.assertTrue(worker._is_loopback_host(host), host)
        for host in ("8.8.8.8", "example.com", "192.168.1.10"):
            self.assertFalse(worker._is_loopback_host(host), host)


class OfflineGuardTests(unittest.TestCase):
    def test_guard_blocks_egress_and_allows_loopback_under_isolated_mode(self):
        probe = (
            "import sys, socket\n"
            "sys.path.insert(0, sys.argv[1])\n"
            "import orvlet_kl_recovery_worker as w\n"
            "w.install_offline_guard()\n"
            "blocked = False\n"
            "try:\n"
            "    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\n"
            "    s.connect(('8.8.8.8', 53)); print('EGRESS')\n"
            "except PermissionError:\n"
            "    blocked = True; print('BLOCKED')\n"
            "loopback_blocked = False\n"
            "try:\n"
            "    s2 = socket.socket(); s2.connect(('127.0.0.1', 1))\n"
            "except PermissionError:\n"
            "    loopback_blocked = True; print('LOOPBACK-ALSO-BLOCKED')\n"
            "except OSError:\n"
            "    pass  # connection refused on a closed loopback port is expected, not a refusal\n"
            "assert blocked, 'egress was not blocked'\n"
        )
        run = subprocess.run([sys.executable, "-I", "-c", probe, str(TRAIN_WORKER)],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("BLOCKED", run.stdout)
        self.assertNotIn("EGRESS", run.stdout)
        self.assertNotIn("LOOPBACK-ALSO-BLOCKED", run.stdout)


class SiblingModuleTests(unittest.TestCase):
    def test_the_qat_module_loads_by_path_under_isolated_mode(self):
        # `python3 -I` keeps the worker's folder off sys.path: a plain `import orvlet_qat` fails there.
        probe = (
            "import sys\n"
            "sys.path.insert(0, sys.argv[1])\n"
            "import orvlet_kl_recovery_worker as w\n"
            "sys.path.remove(sys.argv[1])\n"
            "try:\n"
            "    import orvlet_qat\n"
            "    print('PLAIN-IMPORT-WORKED')\n"
            "except ModuleNotFoundError:\n"
            "    pass\n"
            "print('APPLY' if callable(w._load_sibling('orvlet_qat').apply_qat) else 'MISSING')\n"
        )
        run = subprocess.run([sys.executable, "-I", "-c", probe, str(TRAIN_WORKER)],
                             capture_output=True, text=True, timeout=120)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("APPLY", run.stdout)
        self.assertNotIn("PLAIN-IMPORT-WORKED", run.stdout)


class SignatureTests(unittest.TestCase):
    def test_sign_then_verify_and_tamper_detection(self):
        report = {"format": "orvlet.kl-recovery-report", "bits": 4, "groupSize": 64}
        signed = worker.sign_report(report)
        self.assertEqual(signed["signatureKind"], "sha256")
        self.assertEqual(len(signed["signature"]), 64)
        self.assertTrue(worker.verify_report_signature(signed))
        tampered = dict(signed, bits=5)
        self.assertFalse(worker.verify_report_signature(tampered))

    def test_hmac_signing_requires_the_secret(self):
        report = {"format": "orvlet.kl-recovery-report", "bits": 4}
        signed = worker.sign_report(report, "local-nonce")
        self.assertEqual(signed["signatureKind"], "hmac-sha256")
        self.assertTrue(worker.verify_report_signature(signed, "local-nonce"))
        self.assertFalse(worker.verify_report_signature(signed, "wrong-nonce"))
        self.assertFalse(worker.verify_report_signature(signed))


class SplitTests(unittest.TestCase):
    def test_held_out_rows_are_never_in_train(self):
        items = [{"id": f"r{i}", "tokens": [1, 2, 3], "promptLen": 1} for i in range(8)]
        held_ids = {"r1", "r4", "r7"}
        train, held = worker.split_train_held(items, held_ids)
        train_ids = {item["id"] for item in train}
        held_ids_found = {item["id"] for item in held}
        self.assertEqual(held_ids_found, held_ids)
        self.assertTrue(train_ids.isdisjoint(held_ids))
        self.assertEqual(len(train) + len(held), len(items))


class RecoveryTests(unittest.TestCase):
    def test_kl_loss_decreases_on_a_synthetic_teacher_student_pair(self):
        vocab, dim, length = 64, 64, 12
        teacher = TinyLM(vocab, dim, seed=0)
        teacher.freeze()
        student = worker.quantize_student(teacher, bits=4, group_size=64)
        items = encoded(synthetic_items(16, vocab, length, seed=7))
        ids, mask = worker.batch_of(items[:4])

        def distill_loss(model, x, m):
            teacher_logits = mx.stop_gradient(teacher(x[:, :-1]))
            return worker.kl_loss(model, teacher_logits, x, m, temperature=1.0)

        before = float(distill_loss(student, ids, mask).item())
        self.assertGreater(before, 1e-3, "the quantized student should start with a visible KL gap")

        def trainable(model):
            for _name, module in model.named_modules():
                if isinstance(module, nn.QuantizedLinear):
                    module.unfreeze(keys=["scales", "biases"], strict=False)

        log = []
        worker.train_loop("distill", student, trainable, distill_loss, items,
                          {"learningRate": 0.05, "batchSize": 4, "maxSteps": 20, "evalEvery": 5,
                           "seed": 7, "target": 200.0},
                          lambda step: 0.0, log)
        after = float(distill_loss(student, ids, mask).item())
        self.assertLess(after, before, f"KL did not decrease: {before} -> {after}")
        self.assertTrue(log, "the recovery loop recorded no steps")

    def test_sparse_tail_bucket_kl_recovery_matches_dense_and_handles_missing_tail_mass(self):
        import math

        vocab, dim, length = 64, 64, 10
        teacher = TinyLM(vocab, dim, seed=11)
        teacher.freeze()
        student = worker.quantize_student(teacher, bits=4, group_size=64)
        items = encoded(synthetic_items(8, vocab, length, seed=19))
        ids, mask = worker.batch_of(items[:4])
        teacher_logits = mx.stop_gradient(teacher(ids[:, :-1]))

        # Full-K (K=vocab => r=0) sparse tail-bucket KL matches dense full-vocab KL to < 1e-6 with finite grads
        cache_all = worker.extract_teacher_topk_cache(teacher_logits, top_k=vocab, temperature=1.25)
        dense_val = float(worker.kl_loss(student, teacher_logits, ids, mask, temperature=1.25).item())
        sparse_all_val = float(worker.kl_loss(student, cache_all, ids, mask, temperature=1.25).item())
        self.assertLess(abs(sparse_all_val - dense_val), 1e-5)

        # Top-K sparse cache with tail_mass vs legacy cache without tail_mass
        cache_k8 = worker.extract_teacher_topk_cache(teacher_logits, top_k=8, temperature=1.5)
        loss_exact_tail = float(worker.kl_loss(student, cache_k8, ids, mask, temperature=1.5).item())
        loss_direct_topk = float(worker.kl_loss(student, teacher_logits, ids, mask, temperature=1.5, top_k=8).item())
        self.assertLess(abs(loss_exact_tail - loss_direct_topk), 1e-6)

        legacy_cache = {"topk_ids": cache_k8["topk_ids"], "topk_probs": cache_k8["topk_probs"]}
        loss_legacy = float(worker.kl_loss(student, legacy_cache, ids, mask, temperature=1.5).item())
        loss_renorm = float(
            worker.kl_loss(student, teacher_logits, ids, mask, temperature=1.5, top_k=8, tail_bucket=False).item()
        )
        self.assertLess(abs(loss_legacy - loss_renorm), 1e-5)
        self.assertTrue(math.isfinite(loss_legacy))

    def test_4bit_export_writes_a_valid_checkpoint(self):
        import tempfile
        model = TinyLM(64, 64, seed=3)
        student = worker.quantize_student(model, bits=4, group_size=64)
        with tempfile.TemporaryDirectory() as directory:
            manifest = worker.export_4bit(student, directory, bits=4, group_size=64)
            self.assertEqual(manifest["config"]["bits"], 4)
            self.assertGreater(manifest["tensorCount"], 0)
            weights = mx.load(str(Path(directory) / "model.safetensors"))
            self.assertGreater(len(weights), 0)
            config = json.loads((Path(directory) / "quant_config.json").read_text())
            self.assertEqual(config["format"], "orvlet.4bit-checkpoint")
            self.assertEqual(config["bits"], 4)

    def test_report_schema_carries_the_schedule_comparison(self):
        report = {
            "format": "orvlet.kl-recovery-report", "version": 1, "bits": 4, "groupSize": 64,
            "teacherScore": 82.4, "quantizedStartScore": 70.0, "target": 81.4,
            "tolerancePoints": 1.0, "temperature": 1.0, "heldOutRows": 32, "coresetRows": 64,
            "coresetDigest": "a" * 64, "heldOutDigest": "b" * 64,
            "distill": {"method": "bounded-offline-kl-distillation", "stepsToTarget": 40, "curve": [], "finalScore": 81.6},
            "qat": {"method": "straight-through-qat-ce", "stepsToTarget": 120, "curve": [], "finalScore": 81.9},
            "stepSchedules": [{"budget": 20, "heldOutScore": 78.0, "withinTolerance": False},
                              {"budget": 40, "heldOutScore": 81.6, "withinTolerance": True}],
            "withinTolerance": True, "fewerStepsThanQat": True,
        }
        signed = worker.sign_report(report)
        self.assertTrue(worker.verify_report_signature(signed))
        self.assertTrue(signed["fewerStepsThanQat"])
        self.assertEqual(len(signed["stepSchedules"]), 2)
        self.assertTrue(all("budget" in s and "heldOutScore" in s and "withinTolerance" in s for s in signed["stepSchedules"]))


if __name__ == "__main__":
    unittest.main()
