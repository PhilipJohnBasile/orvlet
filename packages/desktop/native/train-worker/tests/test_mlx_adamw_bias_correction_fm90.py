# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Pure-CPU AST & mock tests enforcing FM #90: MLX Adam/AdamW must pass bias_correction=True."""

from __future__ import annotations

import ast
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

WORKER_DIR = Path(__file__).resolve().parents[1]

MLX_ADAMW_WORKERS = (
    "orvlet_temporal_adapter.py",
    "orvlet_quant_recovery_row2197.py",
    "orvlet_depth_compression_row2000.py",
    "orvlet_pruning_row1561.py",
    "orvlet_kl_recovery_worker.py",
    "orvlet_pretrain_row1564.py",
    "orvlet_shortlist_drafter.py",
)


def _adamw_calls_missing_bias_correction(path: Path) -> list[int]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    missing: list[int] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        is_adamw = (
            (isinstance(func, ast.Name) and func.id == "AdamW")
            or (isinstance(func, ast.Attribute) and func.attr == "AdamW")
        )
        if not is_adamw:
            continue
        has_bias_true = any(
            kw.arg == "bias_correction"
            and isinstance(kw.value, ast.Constant)
            and kw.value.value is True
            for kw in node.keywords
        )
        if not has_bias_true:
            missing.append(node.lineno)
    return missing


class MlxAdamWBiasCorrectionTests(unittest.TestCase):
    def test_all_standalone_mlx_adamw_workers_enable_bias_correction(self) -> None:
        for filename in MLX_ADAMW_WORKERS:
            path = WORKER_DIR / filename
            self.assertTrue(path.is_file(), f"Missing worker {filename}")
            missing = _adamw_calls_missing_bias_correction(path)
            self.assertEqual(
                missing,
                [],
                f"{filename} has MLX AdamW call(s) missing bias_correction=True at lines {missing}",
            )

    def test_build_optimizer_defaults_bias_correction_true_for_adam_and_adamw(self) -> None:
        recorded: list[tuple[str, dict[str, object]]] = []

        def make_ctor(name: str):
            def ctor(**kwargs):
                recorded.append((name, kwargs))
                return {"optimizer": name, "kwargs": kwargs}

            return ctor

        fake_optim = types.ModuleType("mlx.optimizers")
        fake_optim.Adam = make_ctor("adam")
        fake_optim.AdamW = make_ctor("adamw")
        fake_optim.Muon = make_ctor("muon")
        fake_optim.SGD = make_ctor("sgd")
        fake_optim.Adafactor = make_ctor("adafactor")

        fake_mlx = types.ModuleType("mlx")
        fake_mlx.optimizers = fake_optim

        fake_tuner_utils = types.ModuleType("mlx_lm.tuner.utils")
        fake_tuner_utils.build_schedule = lambda s: s

        fake_tuner = types.ModuleType("mlx_lm.tuner")
        fake_tuner.utils = fake_tuner_utils

        fake_mlx_lm = types.ModuleType("mlx_lm")
        fake_mlx_lm.tuner = fake_tuner

        if str(WORKER_DIR) not in sys.path:
            sys.path.insert(0, str(WORKER_DIR))
        import orvlet_gradient_training

        with mock.patch.dict(
            sys.modules,
            {
                "mlx": fake_mlx,
                "mlx.optimizers": fake_optim,
                "mlx_lm": fake_mlx_lm,
                "mlx_lm.tuner": fake_tuner,
                "mlx_lm.tuner.utils": fake_tuner_utils,
            },
        ):
            for opt_name in ("adam", "adamw"):
                args = types.SimpleNamespace(
                    optimizer=opt_name,
                    optimizer_config={},
                    lr_schedule=None,
                    learning_rate=3e-5,
                )
                built = orvlet_gradient_training.build_optimizer(args)
                self.assertEqual(built["optimizer"], opt_name)
                self.assertIs(built["kwargs"]["bias_correction"], True)

            # Respect explicit caller override without mutating the input config dict.
            explicit_cfg = {"adamw": {"bias_correction": False, "weight_decay": 0.01}}
            args_explicit = types.SimpleNamespace(
                optimizer="adamw",
                optimizer_config=explicit_cfg,
                lr_schedule=None,
                learning_rate=1e-4,
            )
            built_explicit = orvlet_gradient_training.build_optimizer(args_explicit)
            self.assertIs(built_explicit["kwargs"]["bias_correction"], False)
            self.assertEqual(explicit_cfg["adamw"], {"bias_correction": False, "weight_decay": 0.01})

            # Non-Adam optimizers do not receive bias_correction.
            args_sgd = types.SimpleNamespace(
                optimizer="sgd",
                optimizer_config={},
                lr_schedule=None,
                learning_rate=1e-2,
            )
            built_sgd = orvlet_gradient_training.build_optimizer(args_sgd)
            self.assertNotIn("bias_correction", built_sgd["kwargs"])


if __name__ == "__main__":
    unittest.main()
