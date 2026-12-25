# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Exercise the gradient-aware loop's update/report ordering without MLX or model weights."""

import math
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch


WORKER = Path(__file__).resolve().parent
sys.path.insert(0, str(WORKER))

from orvlet_gradient_training import gradient_l2_norm, train_with_gradient_norm


class Scalar:
    def __init__(self, value):
        self.value = float(value)

    def __add__(self, other):
        return Scalar(self.value + scalar_value(other))

    __radd__ = __add__

    def __truediv__(self, other):
        return Scalar(self.value / scalar_value(other))

    def item(self):
        return self.value

    def __float__(self):
        return self.value


class Tensor:
    def __init__(self, values):
        self.values = tuple(float(value) for value in values)

    def astype(self, _dtype):
        return self

    def __add__(self, other):
        return Tensor(left + right for left, right in zip(self.values, other.values))

    def __mul__(self, other):
        return Tensor(left * right for left, right in zip(self.values, other.values))

    def __truediv__(self, divisor):
        return Tensor(value / scalar_value(divisor) for value in self.values)


def scalar_value(value):
    return value.value if isinstance(value, Scalar) else float(value)


def tree_flatten(tree):
    return list(tree.items())


def tree_map(function, *trees):
    first = trees[0]
    return {key: function(*(tree[key] for tree in trees)) for key in first}


class GradientTrainingTests(unittest.TestCase):
    def test_gradient_l2_norm_combines_all_trainable_leaves(self):
        mx = types.SimpleNamespace(
            float32="float32",
            array=lambda value, dtype=None: Scalar(value),
            sum=lambda tensor: Scalar(sum(value for value in tensor.values)),
            sqrt=lambda scalar: Scalar(math.sqrt(scalar.value)),
        )
        norm = gradient_l2_norm(
            {"left": Tensor([3, 4]), "right": Tensor([12])},
            mx_module=mx,
            flatten=tree_flatten,
        )
        self.assertEqual(norm.item(), 13.0)

    def test_reports_latest_applied_update_norm_with_its_real_iteration(self):
        updates = []
        reports = []

        class World:
            def size(self):
                return 1

        class Model:
            state = {}
            layers = []

            def train(self):
                pass

        class Optimizer:
            state = {}
            learning_rate = Scalar(0.001)

            def update(self, _model, gradients):
                updates.append(gradients["weight"].values)

        mx_core = types.ModuleType("mlx.core")
        mx_core.float32 = "float32"
        mx_core.metal = types.SimpleNamespace(is_available=lambda: False)
        mx_core.distributed = types.SimpleNamespace(
            init=lambda: World(),
            all_sum=lambda value, stream=None: value,
        )
        mx_core.random = types.SimpleNamespace(state={})
        mx_core.cpu = object()
        mx_core.compile = lambda function=None, **_kwargs: function if function is not None else lambda inner: inner
        mx_core.array = lambda value, dtype=None: Scalar(value)
        mx_core.sum = lambda tensor: Scalar(sum(value for value in tensor.values))
        mx_core.sqrt = lambda scalar: Scalar(math.sqrt(scalar.value))
        mx_core.eval = lambda *values: None
        mx_core.get_cache_memory = lambda: 0
        mx_core.get_peak_memory = lambda: 4_000_000_000
        mx_core.clear_cache = lambda: None

        mlx = types.ModuleType("mlx")
        mlx.__path__ = []
        mlx.core = mx_core
        mlx_nn = types.ModuleType("mlx.nn")

        def value_and_grad(_model, _loss):
            def evaluate(_model, step):
                return (Scalar(step), Scalar(1)), {"weight": Tensor([step, 1])}

            return evaluate

        mlx_nn.value_and_grad = value_and_grad
        mlx_utils = types.ModuleType("mlx.utils")
        mlx_utils.tree_flatten = tree_flatten
        mlx_utils.tree_map = tree_map
        mlx_nn_utils = types.ModuleType("mlx.nn.utils")
        mlx_nn_utils.average_gradients = lambda gradients: gradients
        trainer = types.ModuleType("mlx_lm.tuner.trainer")
        trainer.default_loss = lambda *_args: None
        trainer.evaluate = lambda **_kwargs: Scalar(0)
        trainer.grad_checkpoint = lambda _layer: None
        trainer.iterate_batches = lambda **_kwargs: ()
        mlx_lm = types.ModuleType("mlx_lm")
        mlx_lm.__path__ = []
        mlx_lm_tuner = types.ModuleType("mlx_lm.tuner")
        mlx_lm_tuner.__path__ = []

        modules = {
            "mlx": mlx,
            "mlx.core": mx_core,
            "mlx.nn": mlx_nn,
            "mlx.nn.utils": mlx_nn_utils,
            "mlx.utils": mlx_utils,
            "mlx_lm": mlx_lm,
            "mlx_lm.tuner": mlx_lm_tuner,
            "mlx_lm.tuner.trainer": trainer,
        }
        mx_core.nn = mlx_nn
        args = types.SimpleNamespace(
            grad_checkpoint=False,
            grad_accumulation_steps=3,
            iters=6,
            batch_size=1,
            max_seq_length=8,
            steps_per_eval=100,
            val_batches=1,
            clear_cache_threshold=1_000_000,
            steps_per_report=2,
        )

        class Callback:
            def on_train_loss_report(self, info):
                reports.append(info)

            def on_val_loss_report(self, _info):
                pass

        with patch.dict(sys.modules, modules):
            train_with_gradient_norm(
                model=Model(),
                optimizer=Optimizer(),
                train_dataset=[1],
                args=args,
                loss=lambda *_args: None,
                iterate_batches=lambda **_kwargs: ((step,) for step in range(1, 7)),
                training_callback=Callback(),
            )

        self.assertEqual([report["iteration"] for report in reports], [2, 4, 6])
        self.assertNotIn("gradient_norm", reports[0], "iteration 2 did not apply an optimizer update")
        self.assertEqual(reports[1]["gradient_norm_iteration"], 3)
        self.assertAlmostEqual(reports[1]["gradient_norm"], math.sqrt(5))
        self.assertEqual(reports[2]["gradient_norm_iteration"], 6)
        self.assertAlmostEqual(reports[2]["gradient_norm"], math.sqrt(26))
        self.assertEqual(updates, [(2.0, 1.0), (5.0, 1.0)])


def _real_mlx_available():
    try:
        import mlx.core  # noqa: F401
        import mlx.nn  # noqa: F401
        import mlx.optimizers  # noqa: F401
        return True
    except Exception:
        return False


@unittest.skipUnless(_real_mlx_available(), "real MLX is not installed")
class RealMlxGradientAccumulationTests(unittest.TestCase):
    """Fake-MLX tests cannot see mx.compile structure errors; this runs the real library."""

    def _train(self, accumulation_steps, iters=6):
        import mlx.core as mx
        import mlx.nn as nn
        import mlx.optimizers as optim

        trainer = types.ModuleType("mlx_lm.tuner.trainer")
        trainer.default_loss = None
        trainer.evaluate = lambda **_kwargs: 0
        trainer.grad_checkpoint = lambda _layer: None
        trainer.iterate_batches = None
        parents = {name: types.ModuleType(name) for name in ("mlx_lm", "mlx_lm.tuner")}
        for module in parents.values():
            module.__path__ = []

        class Model(nn.Module):
            def __init__(self):
                super().__init__()
                self.linear = nn.Linear(4, 4)
                self.layers = [self.linear]

            def __call__(self, value):
                return self.linear(value)

        def loss(model, inputs, targets):
            return ((model(inputs) - targets) ** 2).mean(), mx.array(inputs.shape[0])

        def batches(**_kwargs):
            while True:
                yield mx.random.normal((2, 4)), mx.random.normal((2, 4))

        reports = []

        class Callback:
            def on_train_loss_report(self, info):
                reports.append(info)

            def on_val_loss_report(self, _info):
                pass

        args = types.SimpleNamespace(
            grad_checkpoint=False,
            grad_accumulation_steps=accumulation_steps,
            iters=iters,
            batch_size=2,
            max_seq_length=8,
            steps_per_eval=100,
            val_batches=1,
            clear_cache_threshold=10**12,
            steps_per_report=2,
        )
        model = Model()
        mx.eval(model.parameters())
        before = model.linear.weight.tolist()
        with patch.dict(
            sys.modules,
            {**parents, "mlx_lm.tuner.trainer": trainer},
        ):
            train_with_gradient_norm(
                model=model,
                optimizer=optim.SGD(0.1),
                train_dataset=[1],
                args=args,
                loss=loss,
                iterate_batches=batches,
                training_callback=Callback(),
            )
        return reports, before, model.linear.weight.tolist()

    def test_accumulation_steps_above_one_train_without_crashing(self):
        for steps in (1, 2, 3):
            with self.subTest(grad_accumulation_steps=steps):
                reports, before, after = self._train(steps)
                self.assertEqual([report["iteration"] for report in reports], [2, 4, 6])
                self.assertNotEqual(before, after, "the optimizer applied no update")
                applied = [r["gradient_norm_iteration"] for r in reports if "gradient_norm" in r]
                self.assertTrue(applied, "no applied update reported a gradient norm")
                self.assertTrue(all(iteration % steps == 0 for iteration in applied))


if __name__ == "__main__":
    unittest.main()
