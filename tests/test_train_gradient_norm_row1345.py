import importlib.util
import math
import sys
import types
import unittest
from unittest.mock import patch
from pathlib import Path


MODULE_PATH = Path(__file__).parents[1] / "packages/desktop/native/train-worker/orvlet_gradient_training.py"
SPEC = importlib.util.spec_from_file_location("orvlet_gradient_training", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class FakeArray:
    def __init__(self, value):
        self.value = value

    def astype(self, _dtype):
        return self

    def __mul__(self, other):
        return FakeArray(self.value * other.value)

    def __add__(self, other):
        return FakeArray(self.value + (other.value if isinstance(other, FakeArray) else other))

    def __radd__(self, other):
        return self.__add__(other)

    def __truediv__(self, divisor):
        return FakeArray(self.value / divisor)

    def item(self):
        return self.value


class FakeMx:
    float32 = object()

    @staticmethod
    def array(value, dtype=None):
        del dtype
        return FakeArray(value)

    @staticmethod
    def sum(value):
        return value

    @staticmethod
    def sqrt(value):
        return FakeArray(math.sqrt(value.value))

    @staticmethod
    def compile(function=None, **_kwargs):
        return function

    @staticmethod
    def eval(*_values):
        return None

    @staticmethod
    def get_cache_memory():
        return 0

    @staticmethod
    def clear_cache():
        return None

    @staticmethod
    def get_peak_memory():
        return 1_000_000


class FakeModel:
    state = {}

    @staticmethod
    def train():
        return None


class FakeOptimizer:
    state = {}
    learning_rate = FakeArray(0.001)

    def __init__(self):
        self.updated_gradients = None

    def update(self, _model, gradients):
        self.updated_gradients = gradients


class FakeWorld:
    @staticmethod
    def size():
        return 1

    @staticmethod
    def rank():
        return 0


def flatten(values):
    return [(str(index), value) for index, value in enumerate(values)]


class GradientNormTests(unittest.TestCase):
    def test_global_l2_norm_uses_all_gradient_leaves(self):
        result = MODULE.gradient_l2_norm(
            [FakeArray(3.0), FakeArray(4.0)],
            mx_module=FakeMx,
            flatten=flatten,
        )
        self.assertEqual(result.value, 5.0)

    def test_empty_gradient_tree_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "no trainable gradients"):
            MODULE.gradient_l2_norm([], mx_module=FakeMx, flatten=flatten)

    def test_training_loop_reports_the_gradient_given_to_optimizer_without_another_backward_pass(self):
        mlx = types.ModuleType("mlx")
        mx = types.ModuleType("mlx.core")
        for name in ("array", "sum", "sqrt", "compile", "eval", "get_cache_memory", "clear_cache", "get_peak_memory"):
            setattr(mx, name, getattr(FakeMx, name))
        mx.float32 = FakeMx.float32
        mx.cpu = object()
        mx.metal = types.SimpleNamespace(is_available=lambda: False)
        mx.distributed = types.SimpleNamespace(
            init=lambda: FakeWorld(),
            all_sum=lambda value, stream=None: value,
        )
        mx.random = types.SimpleNamespace(state={})
        mlx.core = mx

        nn = types.ModuleType("mlx.nn")
        gradient_calls = [0]

        def value_and_grad(_model, _loss):
            def run(*_batch):
                gradient_calls[0] += 1
                return (
                    (FakeArray(2.0), FakeArray(12.0)),
                    {"left": FakeArray(3.0), "right": FakeArray(4.0)},
                )

            return run

        nn.value_and_grad = value_and_grad
        nn_utils = types.ModuleType("mlx.nn.utils")
        nn_utils.average_gradients = lambda gradients: gradients
        nn.utils = nn_utils
        mlx.nn = nn

        mlx_utils = types.ModuleType("mlx.utils")
        mlx_utils.tree_flatten = lambda tree: list(tree.items())
        mlx_utils.tree_map = lambda function, first, second=None: {
            key: function(value, second[key]) if second is not None else function(value)
            for key, value in first.items()
        }

        trainer = types.ModuleType("mlx_lm.tuner.trainer")
        trainer.default_loss = lambda *_args: None
        trainer.evaluate = lambda **_kwargs: 0.0
        trainer.grad_checkpoint = lambda _layer: None
        trainer.iterate_batches = lambda **_kwargs: []
        fake_modules = {
            "mlx": mlx,
            "mlx.core": mx,
            "mlx.nn": nn,
            "mlx.nn.utils": nn_utils,
            "mlx.utils": mlx_utils,
            "mlx_lm": types.ModuleType("mlx_lm"),
            "mlx_lm.tuner": types.ModuleType("mlx_lm.tuner"),
            "mlx_lm.tuner.trainer": trainer,
        }
        arguments = types.SimpleNamespace(
            grad_checkpoint=False,
            grad_accumulation_steps=1,
            iters=1,
            steps_per_eval=1,
            steps_per_report=1,
            clear_cache_threshold=0,
            batch_size=1,
            val_batches=1,
            max_seq_length=8,
        )
        optimizer = FakeOptimizer()
        reports = []
        callback = types.SimpleNamespace(on_train_loss_report=reports.append)

        with patch.dict(sys.modules, fake_modules):
            MODULE.train_with_gradient_norm(
                model=FakeModel(),
                optimizer=optimizer,
                train_dataset=[1],
                args=arguments,
                loss=lambda *_args: None,
                iterate_batches=lambda **_kwargs: [("batch",)],
                training_callback=callback,
            )

        self.assertEqual(reports[0]["gradient_norm"], 5.0)
        self.assertEqual(
            {key: value.value for key, value in optimizer.updated_gradients.items()},
            {"left": 3.0, "right": 4.0},
        )
        self.assertEqual(gradient_calls[0], 1)


if __name__ == "__main__":
    unittest.main()
