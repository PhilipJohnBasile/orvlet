#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Hermetic unit and worker protocol tests for CPU-only int4 Nemotron Streaming ASR (AX-12b, arXiv:2604.14493)."""

import base64
import importlib.util
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[1]
ASR_WORKER = REPO_ROOT / "packages" / "services" / "src" / "local-speech" / "orvlet_nemotron_cpu_int4_asr.py"


def load_asr_module():
    spec = importlib.util.spec_from_file_location("orvlet_nemotron_cpu_int4_asr", str(ASR_WORKER))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def write_fake_torch_and_transformers(site_dir: Path) -> None:
    (site_dir / "torch" / "nn").mkdir(parents=True, exist_ok=True)
    (site_dir / "transformers" / "models" / "nemotron3_5_asr").mkdir(parents=True, exist_ok=True)
    (site_dir / "transformers" / "models" / "nemotron_asr_streaming").mkdir(parents=True, exist_ok=True)

    (site_dir / "torch" / "__init__.py").write_text(
        """import contextlib
import numpy as np

float32 = "float32"
long = "long"

class device:
    def __init__(self, name="cpu"):
        if str(name) != "cpu":
            raise AssertionError(f"MPS/CUDA forbidden in cpu-int4 worker, got {name!r}")
        self.type = "cpu"
    def __repr__(self):
        return "device('cpu')"

class _Mps:
    @staticmethod
    def is_available():
        raise AssertionError("Worker must never query MPS availability when devicePolicy=cpu-int4")

class backends:
    mps = _Mps()

class Tensor:
    def __init__(self, arr, dev="cpu"):
        self._arr = np.asarray(arr, dtype=np.float32)
        self.device = device(dev)
    @property
    def shape(self):
        return self._arr.shape
    def detach(self):
        return self
    def to(self, *args, **kwargs):
        dev = kwargs.get("device")
        if dev is None and args and isinstance(args[0], (str, device)) and args[0] not in ("float32", "long"):
            dev = args[0]
        if dev is not None and str(dev) not in ("cpu", "device('cpu')"):
            raise AssertionError(f"Non-CPU device requested: {dev!r}")
        return self
    def numpy(self):
        return self._arr
    def pow(self, p):
        return Tensor(self._arr ** p)
    def sum(self, dim=-1):
        return Tensor(np.sum(self._arr, axis=dim))
    def permute(self, *dims):
        return Tensor(np.transpose(self._arr, dims))
    def squeeze(self, axis):
        return Tensor(np.squeeze(self._arr, axis=axis))
    def argmax(self, axis=-1):
        return Tensor(np.argmax(self._arr, axis=axis))
    def item(self):
        return float(self._arr.reshape(-1)[0])
    def __getitem__(self, idx):
        return Tensor(self._arr[idx])
    def __matmul__(self, other):
        return Tensor(self._arr @ other._arr)
    def __add__(self, other):
        val = other._arr if isinstance(other, Tensor) else other
        return Tensor(self._arr + val)

def zeros(shape, dtype=None, device=None):
    return Tensor(np.zeros(shape, dtype=np.float32))

def tensor(data, dtype=None, device=None):
    return Tensor(np.asarray(data, dtype=np.float32))

def from_numpy(arr):
    return Tensor(arr)

def hann_window(n, periodic=False):
    return Tensor(np.hanning(n).astype(np.float32))

def cat(tensors, dim=0):
    return Tensor(np.concatenate([t._arr for t in tensors], axis=dim))

def log(x):
    return Tensor(np.log(np.maximum(x._arr, 1e-12)))

def stft(seg, n_fft, hop_length=160, win_length=400, window=None, return_complex=True, pad_mode="constant", center=False):
    n = seg.shape[1]
    frames = max(1, (n - n_fft) // hop_length + 1)
    return Tensor(np.ones((1, n_fft // 2 + 1, frames, 2), dtype=np.float32))

def view_as_real(t):
    return t

def no_grad():
    return contextlib.nullcontext()
""",
        encoding="utf-8",
    )

    (site_dir / "torch" / "nn" / "__init__.py").write_text(
        """import numpy as np
import torch

class _Functional:
    @staticmethod
    def linear(x, weight, bias=None):
        out = x._arr @ weight._arr.T
        if bias is not None:
            out = out + bias._arr
        return torch.Tensor(out)
    @staticmethod
    def pad(x, pad):
        return torch.Tensor(np.pad(x._arr, ((0, 0), (0, pad[3]), (0, 0))))

functional = _Functional()

class Module:
    def named_children(self):
        for k, v in self.__dict__.items():
            if isinstance(v, Module):
                yield k, v

class Linear(Module):
    def __init__(self, in_f, out_f, seed=1):
        rng = np.random.default_rng(seed)
        self.weight = torch.Tensor(rng.normal(0.0, 0.2, size=(out_f, in_f)).astype(np.float32))
        self.bias = torch.Tensor(np.zeros(out_f, dtype=np.float32))
""",
        encoding="utf-8",
    )

    (site_dir / "transformers" / "__init__.py").write_text(
        """import torch
import torch.nn as nn

print("NOISY_TRANSFORMERS_IMPORT_STDOUT")

class AutoTokenizer:
    @classmethod
    def from_pretrained(cls, *a, **k):
        return cls()
    def decode(self, tokens, skip_special_tokens=True):
        return " ".join(f"tok{t}" for t in tokens)

class _EncCfg:
    subsampling_factor = 4

class _Cfg:
    encoder_config = _EncCfg()
    blank_token_id = 0

class _Enc:
    config = _EncCfg()

class Nemotron3_5AsrForRNNT(nn.Module):
    def __init__(self):
        self.config = _Cfg()
        self.encoder = _Enc()
        self.max_symbols_per_step = 2
        self.proj1 = nn.Linear(128, 64, seed=11)
        self.proj2 = nn.Linear(64, 32, seed=22)
        self._step_counter = 0

    @classmethod
    def from_pretrained(cls, *a, **k):
        return cls()

    def to(self, dev):
        if str(dev) != "cpu" and str(dev) != "device('cpu')":
            raise AssertionError(f"Expected CPU device, got {dev!r}")
        return self

    def eval(self):
        return self

    def get_audio_features(self, input_features=None, past_key_values=None, padding_cache=None, use_cache=True, num_lookahead_tokens=1, prompt_ids=None, output_attention_mask=False):
        print("NOISY_FORWARD_STDOUT")
        past_key_values.seq_len += int(input_features.shape[1])
        x = torch.Tensor(input_features._arr.reshape(-1, 128)[:1, :])
        h = self.proj1.forward(x)
        _ = self.proj2.forward(h)
        class Out:
            pass
        o = Out()
        o.pooler_output = torch.zeros((1, 2, 16))
        return o

    def decoder(self, last_token, cache=None):
        return torch.zeros((1, 1, 16))

    def joint(self, encoder_hidden_states=None, decoder_hidden_states=None):
        import numpy as np
        self._step_counter += 1
        logits = np.zeros((1, 1, 1, 8), dtype=np.float32)
        # Emit non-blank token every odd call, blank on even call so decode terminates cleanly.
        if self._step_counter % 2 == 1:
            logits[0, 0, 0, min(7, 1 + (self._step_counter // 2) % 5)] = 10.0
        else:
            logits[0, 0, 0, 0] = 10.0
        return torch.Tensor(logits)
""",
        encoding="utf-8",
    )

    (site_dir / "transformers" / "cache_utils.py").write_text(
        """class DynamicCache:
    def __init__(self, config=None):
        self.seq_len = 0
    def get_seq_length(self):
        return self.seq_len
""",
        encoding="utf-8",
    )
    (site_dir / "transformers" / "models" / "__init__.py").write_text("", encoding="utf-8")
    (site_dir / "transformers" / "models" / "nemotron3_5_asr" / "__init__.py").write_text("", encoding="utf-8")
    (site_dir / "transformers" / "models" / "nemotron3_5_asr" / "generation_nemotron3_5_asr.py").write_text(
        "class Nemotron3_5AsrRNNTDecoderCache:\n    def __init__(self, cfg=None): pass\n",
        encoding="utf-8",
    )
    (site_dir / "transformers" / "models" / "nemotron_asr_streaming" / "__init__.py").write_text("", encoding="utf-8")
    (site_dir / "transformers" / "models" / "nemotron_asr_streaming" / "modeling_nemotron_asr_streaming.py").write_text(
        "class NemotronAsrStreamingEncoderCausalConvPaddingCache:\n    pass\n",
        encoding="utf-8",
    )


class NemotronCpuInt4AsrTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="orvlet-nemotron-int4-py-"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_offline_guard_and_cpu_env_under_isolated_python(self) -> None:
        probe = f"""
import importlib.util, os, socket
spec = importlib.util.spec_from_file_location("asr", {str(ASR_WORKER)!r})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
assert os.environ.get("CUDA_VISIBLE_DEVICES") == ""
assert os.environ.get("ORVLET_DISABLE_MPS") == "1"
assert os.environ.get("HF_HUB_OFFLINE") == "1"
assert os.environ.get("TRANSFORMERS_OFFLINE") == "1"
for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_OPTIONS"):
    assert k not in os.environ
blocked = False
try:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.connect(("8.8.8.8", 443))
    finally:
        s.close()
except PermissionError:
    blocked = True
assert blocked
dns_blocked = False
try:
    socket.getaddrinfo("huggingface.co", 443)
except PermissionError:
    dns_blocked = True
assert dns_blocked
print("INT4_OFFLINE_OK")
"""
        env = dict(os.environ)
        env.update(
            CUDA_VISIBLE_DEVICES="0",
            HTTP_PROXY="http://127.0.0.1:9999",
            HTTPS_PROXY="http://127.0.0.1:9999",
            NODE_OPTIONS="--inspect",
        )
        proc = subprocess.run([sys.executable, "-I", "-c", probe], env=env, capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("INT4_OFFLINE_OK", proc.stdout)

    def test_symmetric_group32_int4_packing_compression_and_accuracy(self) -> None:
        mod = load_asr_module()
        rng = np.random.default_rng(260414493)
        for shape in ((128, 256), (64, 96), (33, 50)):
            w = rng.normal(0.0, 0.25, size=shape).astype(np.float32)
            packed = mod.pack_symmetric_int4_group32(w, group_size=32)
            restored = mod.dequantize_symmetric_int4_group32(packed)
            self.assertEqual(restored.shape, shape)
            if shape[1] % 32 == 0:
                self.assertGreaterEqual(packed["compressionRatio"], 3.5)
            rel_rmse = float(np.linalg.norm(restored - w) / np.linalg.norm(w))
            self.assertLess(rel_rmse, 0.12)

            x = rng.normal(0.0, 1.0, size=(4, shape[1])).astype(np.float32)
            ref_y = x @ w.T
            q_y = mod.int4_group32_matmul(x, packed)
            rel_out_err = float(np.linalg.norm(q_y - ref_y) / np.linalg.norm(ref_y))
            self.assertLess(rel_out_err, 0.12)

    def test_incremental_ring_buffer_reports_zero_reprocessed_bytes(self) -> None:
        mod = load_asr_module()
        ring = mod.IncrementalRingAudioState(n_fft=512, hop_length=160, capacity=2048)
        pcm = (np.sin(np.linspace(0, 20, 3200)) * 12000).astype("<i2").tobytes()
        total_samples = 0
        window_count = 0
        for offset in (0, 300, 1500, 4100, len(pcm)):
            if offset == 0:
                prev = 0
                continue
            chunk = pcm[prev:offset]
            prev = offset
            seg, n = ring.push_pcm16_for_window(chunk, is_final=(offset == len(pcm)))
            total_samples += n
            if seg is not None:
                window_count += 1
        self.assertEqual(total_samples, 3200)
        self.assertEqual(ring.reprocessed_bytes, 0)
        self.assertGreaterEqual(window_count, 2)

    def test_ndjson_worker_runs_cpu_only_int4_with_zero_gpu_and_missing_dep_guard(self) -> None:
        fake_site = self.tmp / "fake-site"
        write_fake_torch_and_transformers(fake_site)
        model_dir = self.tmp / "nvidia--nemotron-3.5-asr-streaming-0.6b"
        model_dir.mkdir()
        (model_dir / "config.json").write_text(json.dumps({"model_type": "nemotron3_5_asr"}), encoding="utf-8")
        (model_dir / "processor_config.json").write_text(json.dumps({"prompt_dictionary": {"auto": 101, "en": 102}}), encoding="utf-8")

        boot = self.tmp / "boot.py"
        boot.write_text(
            f"import sys, runpy\nsys.path.insert(0, {str(fake_site)!r})\nsys.argv = [{str(ASR_WORKER)!r}]\nrunpy.run_path({str(ASR_WORKER)!r}, run_name='__main__')\n",
            encoding="utf-8",
        )

        pcm_chunk = base64.b64encode((np.ones(2560, dtype="<i2") * 500).tobytes()).decode("ascii")
        cmds = "\n".join(
            [
                json.dumps({"id": 1, "op": "init", "devicePolicy": "cpu-int4", "modelId": "nemotron-3.5-asr-streaming-0.6b", "modelDir": str(model_dir), "chunkLatencyMs": 160, "language": "en"}),
                json.dumps({"id": 2, "op": "step", "sequence": 1, "startSample": 0, "endSample": 2560, "isFinal": False, "pcm16Base64": pcm_chunk}),
                json.dumps({"id": 3, "op": "step", "sequence": 2, "startSample": 2560, "endSample": 5120, "isFinal": True, "pcm16Base64": pcm_chunk}),
                json.dumps({"id": 4, "op": "dispose"}),
            ]
        ) + "\n"
        proc = subprocess.run([sys.executable, "-I", str(boot)], input=cmds, capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        lines = [json.loads(line) for line in proc.stdout.strip().splitlines()]
        self.assertEqual(len(lines), 4, proc.stdout)
        init_resp, step1, step2, disp = lines
        self.assertTrue(init_resp["ok"])
        self.assertEqual(init_resp["device"], "cpu-int4")
        self.assertEqual(init_resp["gpuMemoryBytes"], 0)
        self.assertGreater(init_resp["peakRssBytes"], 0)
        self.assertEqual(init_resp["quantization"]["scheme"], "symmetric-int4")
        self.assertEqual(init_resp["quantization"]["groupSize"], 32)
        self.assertEqual(init_resp["quantization"]["quantizedLayers"], 2)
        self.assertGreaterEqual(init_resp["quantization"]["compressionRatio"], 3.5)

        self.assertTrue(step1["ok"])
        self.assertEqual(step1["device"], "cpu-int4")
        self.assertEqual(step1["gpuMemoryBytes"], 0)
        self.assertEqual(step1["reprocessedBytes"], 0)
        self.assertEqual(step1["processedSamples"], 2560)

        self.assertTrue(step2["ok"])
        self.assertEqual(step2["device"], "cpu-int4")
        self.assertEqual(step2["gpuMemoryBytes"], 0)
        self.assertEqual(step2["reprocessedBytes"], 0)
        self.assertGreater(step2["cacheFramesReused"], 0)
        self.assertIn("finalizedText", step2)
        self.assertTrue(disp["ok"])

        # Real python3 -I without fake torch returns structured missing-dependency error cleanly.
        miss_cmd = json.dumps({"id": 1, "op": "init", "devicePolicy": "cpu-int4", "modelId": "nemotron-3.5-asr-streaming-0.6b", "modelDir": str(model_dir), "chunkLatencyMs": 160}) + "\n"
        miss_proc = subprocess.run([sys.executable, "-I", str(ASR_WORKER)], input=miss_cmd, capture_output=True, text=True, check=False)
        self.assertEqual(miss_proc.returncode, 0)
        miss_resp = json.loads(miss_proc.stdout.strip().splitlines()[0])
        self.assertEqual(miss_resp["ok"], False)
        self.assertEqual(miss_resp["errorCode"], "missing-dependency")


if __name__ == "__main__":
    unittest.main()
