# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Continued pretraining (row 2801): packing, held-out split and replay mixing math, with no model."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import orvlet_pretrain_mix as pm


class PackingTests(unittest.TestCase):
    def test_blocks_are_exact_length_disjoint_and_keep_order(self):
        blocks = pm.pack_blocks([[1, 2, 3], [4, 5, 6, 7]], 4, 0)
        # stream: 1 2 3 0 4 5 6 7 0 -> two blocks, tail [0] dropped
        self.assertEqual(blocks, [[1, 2, 3, 0], [4, 5, 6, 7]])

    def test_short_only_data_is_kept_when_two_tokens(self):
        self.assertEqual(pm.pack_blocks([[5]], 8, 0), [[5, 0]])
        with self.assertRaises(ValueError):
            pm.pack_blocks([], 8, 0)
        with self.assertRaises(ValueError):
            pm.pack_blocks([[1]], 1, 0)

    def test_split_holds_out_rounded_share_never_all_and_is_deterministic(self):
        blocks = [[i, i] for i in range(20)]
        train, held = pm.split_blocks(blocks, 0.1, 3)
        self.assertEqual((len(train), len(held)), (18, 2))
        self.assertFalse([b for b in held if b in train])
        self.assertEqual(pm.split_blocks(blocks, 0.1, 3), (train, held))
        self.assertNotEqual(pm.split_blocks(blocks, 0.1, 4)[1], held)
        self.assertEqual(len(pm.split_blocks(blocks[:2], 0.5, 1)[1]), 1)
        self.assertEqual(pm.split_blocks(blocks[:1], 0.5, 1), (blocks[:1], []))
        self.assertEqual(len(pm.split_blocks(blocks[:3], 0.5, 1)[1]), 2)  # round(1.5)=2 but capped at n-1 = 2
        self.assertEqual(len(pm.split_blocks(blocks[:2], 0.05, 1)[1]), 1)  # at least one


class ReplayTests(unittest.TestCase):
    def test_replay_count_makes_replay_the_requested_share(self):
        self.assertEqual(pm.replay_count(80, 0.2), 20)
        self.assertEqual(pm.replay_count(50, 0.5), 50)
        self.assertEqual(pm.replay_count(10, 0.0), 0)
        self.assertEqual(pm.replay_count(7, 0.3), 3)

    def test_mix_share_composition_and_determinism(self):
        domain = [[1, i] for i in range(80)]
        replay = [[2, i] for i in range(30)]
        mixed, added = pm.mix_replay(domain, replay, 0.2, 5)
        self.assertEqual((len(mixed), added), (100, 20))
        self.assertEqual(sum(1 for b in mixed if b[0] == 2), 20)
        self.assertEqual(len({tuple(b) for b in mixed if b[0] == 2}), 20)  # no repeats while the pool suffices
        self.assertEqual(sum(1 for b in mixed if b[0] == 1), 80)
        self.assertEqual(pm.mix_replay(domain, replay, 0.2, 5), (mixed, added))
        self.assertNotEqual([b for b in mixed[:10]], domain[:10])  # shuffled

    def test_small_pool_cycles_and_reports_actual_share(self):
        domain = [[1, i] for i in range(40)]
        mixed, added = pm.mix_replay(domain, [[2, 0], [2, 1]], 0.5, 1)
        self.assertEqual(added, 40)
        self.assertEqual(len(mixed), 80)

    def test_zero_share_and_empty_pool(self):
        domain = [[1, i] for i in range(5)]
        self.assertEqual(pm.mix_replay(domain, [], 0.0, 1)[1], 0)
        with self.assertRaises(ValueError):
            pm.mix_replay(domain, [], 0.2, 1)


class ValidationAndFilesTests(unittest.TestCase):
    base = {"method": "sft", "fineTuneType": "lora", "pretrain": {"replayShare": 0.2, "replayFile": "r.txt"}}

    def test_validation_refusals(self):
        self.assertEqual(pm.validate_pretrain(self.base), (0.2, 0.1))
        bad = lambda **kw: self.assertRaises(ValueError, pm.validate_pretrain, {**self.base, **kw})
        bad(method="dpo")
        bad(fineTuneType="full")
        bad(sequencePacking=True)
        bad(pretrain={"replayShare": 0.6, "replayFile": "r"})
        bad(pretrain={"replayShare": 0.2})
        bad(pretrain={"replayShare": 0.0, "heldOutShare": 0.01})
        self.assertEqual(pm.validate_pretrain({**self.base, "pretrain": {"replayShare": 0}}), (0.0, 0.1))

    def test_collect_documents(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "b.txt").write_text("beta")
            (root / "a.md").write_text("alpha")
            (root / "x.bin").write_bytes(b"\xff\xfe")
            (root / "rows.jsonl").write_text('{"text":"one"}\n\n{"text":"two"}\n{"other":1}\n')
            self.assertEqual(pm.collect_documents(root), ["alpha", "beta", "one", "two"])
            (root / "bad.txt").write_bytes(b"\xff\xfe\xfa")
            with self.assertRaises(ValueError):
                pm.collect_documents(root)
            with self.assertRaises(ValueError):
                pm.collect_documents(root / "missing")
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                pm.collect_documents(d)

    def test_report_changes_and_none_handling(self):
        class D:  # minimal stand-in for PretrainData
            length, requested_share, domain_train, replay_added, actual_share = 64, 0.2, 8, 2, 0.2
            domain_held, replay_held = [1], []

        report = pm.build_report(D, {"domain": 3.0, "replay": None}, {"domain": 2.0, "replay": None})
        self.assertEqual(report["domainLossChange"], -1.0)
        self.assertIsNone(report["replayLossChange"])
        self.assertIn("-1.0000", pm.summary_line(report))
        self.assertIn("n/a", pm.summary_line(report))


class TinyModelTests(unittest.TestCase):
    """PretrainData and held-out loss against a tiny random llama and a byte tokenizer (the real-model run is separate)."""

    class ByteTokenizer:
        eos_token_id = 1

        def encode(self, text, add_special_tokens=False):
            return [2 + (b % 60) for b in text.encode("utf-8")]

    def test_prepare_evaluate_and_train_lowers_domain_loss(self):
        try:
            import mlx.core as mx
            import mlx.nn as nn
            import mlx.optimizers as optim
            from mlx_lm.models.llama import Model, ModelArgs
            from mlx_lm.tuner.trainer import default_loss
        except ImportError:
            self.skipTest("mlx is not installed")
        # This machine's Anaconda MPICH aborts mx.distributed.init(); a one-process group is equivalent for evaluation.
        class Solo:
            def rank(self):
                return 0

            def size(self):
                return 1

        saved = (mx.distributed.init, mx.distributed.all_sum)
        mx.distributed.init = lambda *a, **k: Solo()
        mx.distributed.all_sum = lambda x, *a, **k: x
        self.addCleanup(lambda: (setattr(mx.distributed, "init", saved[0]), setattr(mx.distributed, "all_sum", saved[1])))
        with tempfile.TemporaryDirectory() as d:
            domain, replay = Path(d, "domain"), Path(d, "replay.txt")
            domain.mkdir()
            (domain / "a.txt").write_text("the harbor master logged the tide. " * 60)
            replay.write_text("water boils at one hundred degrees. " * 60)
            hp = {"method": "sft", "fineTuneType": "lora", "pretrain": {"replayShare": 0.25, "replayFile": str(replay), "heldOutShare": 0.2}}
            data = pm.PretrainData(hp, str(domain), self.ByteTokenizer(), 64, 3)
            self.assertTrue(all(len(data.train[i]) == 64 for i in range(len(data.train))))
            self.assertEqual(data.replay_added, pm.replay_count(data.domain_train, 0.25))
            self.assertGreaterEqual(len(data.domain_held), 1)
            self.assertGreaterEqual(len(data.replay_held), 1)
            mx.random.seed(0)
            model = Model(ModelArgs(model_type="llama", hidden_size=32, num_hidden_layers=2, intermediate_size=64,
                                    num_attention_heads=4, num_key_value_heads=4, rms_norm_eps=1e-5, vocab_size=64))
            mx.eval(model.parameters())
            before = pm.evaluate_sets(model, data, 2)
            self.assertGreater(before["domain"], 3.0)  # near ln(64) for an untrained model
            tokens = mx.array([data.train[i] for i in range(min(4, len(data.train)))])
            lengths = mx.array([[0, 64]] * tokens.shape[0])
            model.train()
            optimizer = optim.Adam(learning_rate=3e-3)
            grad = nn.value_and_grad(model, lambda m: default_loss(m, tokens, lengths)[0])
            for _ in range(40):
                value, grads = grad(model)
                optimizer.update(model, grads)
                mx.eval(model.parameters(), optimizer.state, value)
            after = pm.evaluate_sets(model, data, 2)
            report = pm.build_report(data, before, after)
            self.assertLess(after["domain"], before["domain"])
            self.assertIsNotNone(report["replayLossChange"])


if __name__ == "__main__":
    unittest.main()
