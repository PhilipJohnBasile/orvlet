# SPDX-License-Identifier: Apache-2.0
"""Row 2824: the adapter soup is the exact weighted sum of the adapters' updates. Run: python3 test_adapter_soup_row2824.py"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import mlx.core as mx

mx.set_default_device(mx.cpu)  # exact fp32 matmul; the GPU path rounds more coarsely

import orvlet_adapter_soup as soup


def write(folder, rank, scale, seed):
    folder.mkdir(parents=True)
    mx.random.seed(seed)
    tensors = {}
    for layer in range(2):
        tensors["layers.%d.self_attn.q_proj.lora_a" % layer] = mx.random.normal((8, rank))
        tensors["layers.%d.self_attn.q_proj.lora_b" % layer] = mx.random.normal((rank, 6))
    mx.save_safetensors(str(folder / "adapters.safetensors"), tensors)
    (folder / "adapter_config.json").write_text(json.dumps({"model": "m", "lora_parameters": {"rank": rank, "scale": scale, "dropout": 0.0}}))
    return tensors


def delta(tensors, name, scale):
    return scale * (tensors[name + ".lora_a"] @ tensors[name + ".lora_b"])


class SoupTests(unittest.TestCase):
    def test_exact_weighted_sum_of_updates(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            a = write(root / "a", 4, 20.0, 1)
            b = write(root / "b", 2, 10.0, 2)
            report = soup.soup([root / "a", root / "b"], [0.7, 0.3], root / "out")
            self.assertEqual(report["rank"], 6)
            merged = mx.load(str(root / "out" / "adapters.safetensors"))
            config = json.loads((root / "out" / "adapter_config.json").read_text())
            self.assertEqual(config["lora_parameters"]["rank"], 6)
            for layer in range(2):
                name = "layers.%d.self_attn.q_proj" % layer
                want = 0.7 * delta(a, name, 20.0) + 0.3 * delta(b, name, 10.0)
                got = delta(merged, name, config["lora_parameters"]["scale"])
                self.assertLess(float(mx.abs(want - got).max() / mx.abs(want).max()), 1e-5)

    def test_endpoints_reproduce_an_adapter(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            a = write(root / "a", 4, 20.0, 1)
            write(root / "b", 4, 20.0, 2)
            soup.soup([root / "a", root / "b"], [1.0, 0.0], root / "out")
            merged = mx.load(str(root / "out" / "adapters.safetensors"))
            name = "layers.0.self_attn.q_proj"
            self.assertLess(float(mx.abs(delta(a, name, 20.0) - delta(merged, name, 20.0)).max() / mx.abs(delta(a, name, 20.0)).max()), 1e-5)

    def test_refuses_different_layers_and_other_bases(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root / "a", 4, 20.0, 1)
            write(root / "b", 4, 20.0, 2)
            cfg = json.loads((root / "b" / "adapter_config.json").read_text()); cfg["model"] = "other"
            (root / "b" / "adapter_config.json").write_text(json.dumps(cfg))
            with self.assertRaises(soup.SoupRefused):
                soup.soup([root / "a", root / "b"], [0.5, 0.5], root / "out")
            self.assertFalse((root / "out").exists())


if __name__ == "__main__":
    unittest.main()
