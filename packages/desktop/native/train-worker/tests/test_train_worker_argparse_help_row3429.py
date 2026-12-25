# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Exercise reviewed worker help paths without loading model or trainer dependencies."""

import argparse
import ast
from pathlib import Path
import subprocess
import sys
import unittest


WORKER = Path(__file__).resolve().parents[1]

# Each path constructs its parser and exits on --help before dispatch. The
# decision evaluator imports its standard-library-only format helper first.
SAFE_HELP_COMMANDS = {
    "orvlet_audio_train_v153_row1558": ("probe", "inspect-audio", "train", "evaluate", "fuse"),
    "orvlet_chatml_input_audit": ("chatml", "kflash"),
    "orvlet_context_extend": (),
    "orvlet_decision_eval_row1431": (),
    "orvlet_difficulty_band": (),
    "orvlet_diffusion_lora_torch": (),
    "orvlet_layer_prune": (),
    "orvlet_layer_stack": (),
    "orvlet_merge": (),
    "orvlet_merge_search": ("search", "replay"),
    "orvlet_mlx_audio": (
        "tts", "stt", "listen", "listen-stream", "roundtrip", "job", "job-transcribe", "transcribe", "job-listen",
    ),
    "orvlet_mlx_vision": ("describe", "ocr", "detect", "embed", "job-search", "job-ocr", "job"),
    "orvlet_quant_merge": (),
    "orvlet_vocab_edit": ("extend", "transplant"),
}
STDLIB_HELP_RUNNER = """
import runpy
import sys

class RefusedHelpImport(BaseException):
    pass

class HelpImportGuard:
    def find_spec(self, fullname, path=None, target=None):
        if fullname.partition(".")[0] not in sys.stdlib_module_names and fullname != "orvlet_decision":
            raise RefusedHelpImport("Unexpected help-path import: " + fullname)
        return None

worker_root, sys.argv = sys.argv[1], sys.argv[2:]
sys.path.insert(0, worker_root)
sys.meta_path.insert(0, HelpImportGuard())
runpy.run_path(sys.argv[0], run_name="__main__")
"""


def format_literal_help(method, help_text):
    parser = argparse.ArgumentParser(prog="worker-help-fixture")
    if method == "add_argument":
        parser.add_argument(
            "--example", help=help_text, choices=("sample",), default="sample",
        )
    else:
        parser.add_subparsers().add_parser("example", help=help_text)
    return parser.format_help()


class TrainWorkerArgparseHelpTest(unittest.TestCase):
    def test_percentage_negative_and_positive_controls(self):
        with self.assertRaises(ValueError):
            format_literal_help("add_argument", "Use 10% disjoint examples.")
        self.assertIn("Use 10% disjoint examples.", format_literal_help("add_argument", "Use 10%% disjoint examples."))

    def test_literal_worker_help_formats_with_real_argparse(self):
        found = 0
        for path in sorted(WORKER.glob("orvlet_*.py")):
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
                    continue
                method = node.func.attr
                if method not in ("add_argument", "add_parser"):
                    continue
                for keyword in node.keywords:
                    if (keyword.arg == "help" and isinstance(keyword.value, ast.Constant)
                            and isinstance(keyword.value.value, str)):
                        found += 1
                        with self.subTest(module=path.name, line=node.lineno):
                            format_literal_help(method, keyword.value.value)
        self.assertGreater(found, 0, "No literal argparse help fields were exercised.")

    def test_reviewed_workers_show_help_before_backend_dispatch(self):
        for module, commands in SAFE_HELP_COMMANDS.items():
            script = WORKER / f"{module}.py"
            for command in ((), *((name,) for name in commands)):
                with self.subTest(module=module, command=command):
                    process = subprocess.run(
                        [sys.executable, "-I", "-S", "-B", "-c", STDLIB_HELP_RUNNER, str(WORKER),
                         str(script), *command, "--help"],
                        capture_output=True,
                        text=True,
                        timeout=5,
                        check=False,
                    )
                    self.assertEqual(process.returncode, 0, process.stderr)
                    self.assertTrue(process.stdout.startswith("usage:"), process.stdout)
                    self.assertEqual(process.stderr, "")


if __name__ == "__main__":
    unittest.main()
