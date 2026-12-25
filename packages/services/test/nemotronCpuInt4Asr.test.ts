// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Service & worker tests for opt-in CPU-only int4 Nemotron Streaming ASR (AX-12b, arXiv:2604.14493).
// Run with: pnpm exec tsx --test packages/services/test/nemotronCpuInt4Asr.test.ts
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildCpuInt4OfflineEnv,
  createNemotronCpuInt4Session,
  dequantizeSymmetricInt4Group32,
  packSymmetricInt4Group32,
  resolveNemotronCpuInt4Runtime,
} from "../src/local-speech/nemotronCpuInt4Asr.js";

test("AX-12b symmetric group-32 int4 packing achieves >=3.5x size reduction vs FP16 with bounded reconstruction error", () => {
  const rows = 64;
  const cols = 128;
  const weights = new Float32Array(rows * cols);
  let seed = 1337;
  for (let i = 0; i < weights.length; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    weights[i] = ((seed / 4_294_967_296) * 2 - 1) * 0.5;
  }

  const packed = packSymmetricInt4Group32(weights, rows, cols);
  assert.equal(packed.groupSize, 32);
  assert.ok(packed.compressionRatio >= 3.5, `Expected >=3.5x compression vs FP16, got ${packed.compressionRatio}`);

  const restored = dequantizeSymmetricInt4Group32(packed);
  assert.equal(restored.length, weights.length);
  let errSq = 0;
  let refSq = 0;
  for (let i = 0; i < weights.length; i += 1) {
    const diff = restored[i]! - weights[i]!;
    errSq += diff * diff;
    refSq += weights[i]! * weights[i]!;
  }
  const relRmse = Math.sqrt(errSq / refSq);
  assert.ok(relRmse < 0.09, `Expected bounded relative RMSE < 0.09, got ${relRmse}`);
});

test("AX-12b CPU int4 session validates opt-in policy, checkpoint presence, and offline CPU env", async () => {
  const cleanEnv = buildCpuInt4OfflineEnv({
    PATH: "/usr/bin",
    CUDA_VISIBLE_DEVICES: "0,1",
    HTTP_PROXY: "http://proxy:8080",
    HTTPS_PROXY: "https://proxy:8443",
    ALL_PROXY: "socks5://proxy:1080",
    NO_PROXY: "*",
    NODE_OPTIONS: "--require /evil.js",
  });
  assert.equal(cleanEnv.CUDA_VISIBLE_DEVICES, "");
  assert.equal(cleanEnv.ORVLET_DISABLE_MPS, "1");
  assert.equal(cleanEnv.PYTORCH_ENABLE_MPS_FALLBACK, "0");
  assert.equal(cleanEnv.HF_HUB_OFFLINE, "1");
  assert.equal(cleanEnv.TRANSFORMERS_OFFLINE, "1");
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_OPTIONS"]) {
    assert.equal(cleanEnv[k], undefined);
  }

  const root = await mkdtemp(join(tmpdir(), "orvlet-nemotron-int4-val-"));
  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    await Promise.all([mkdir(dataRoot, { recursive: true }), mkdir(modelsDir, { recursive: true })]);

    const badPolicy = await createNemotronCpuInt4Session({
      devicePolicy: "mps" as unknown as "cpu-int4",
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
    });
    assert.equal(badPolicy.ok, false);
    if (!badPolicy.ok) assert.equal(badPolicy.code, "invalid-device-policy");

    const missing = await createNemotronCpuInt4Session({
      devicePolicy: "cpu-int4",
      chunkLatencyMs: 160,
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, "model-missing");

    const nemoDir = join(modelsDir, "nvidia--nemotron-3.5-asr-streaming-0.6b");
    await mkdir(nemoDir, { recursive: true });
    await writeFile(join(nemoDir, "config.json"), JSON.stringify({ model_type: "nemotron3_5_asr" }));
    await writeFile(join(nemoDir, "model.safetensors"), Buffer.alloc(1024));

    const badLatency = await createNemotronCpuInt4Session({
      devicePolicy: "cpu-int4",
      chunkLatencyMs: 240,
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
    });
    assert.equal(badLatency.ok, false);
    if (!badLatency.ok) assert.equal(badLatency.code, "invalid-chunk-latency");

    const noRuntime = await createNemotronCpuInt4Session({
      devicePolicy: "cpu-int4",
      chunkLatencyMs: 160,
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      engine: null,
    });
    assert.equal(noRuntime.ok, false);
    if (!noRuntime.ok) assert.equal(noRuntime.code, "missing-dependency");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("AX-12b hermetic worker subprocess enforces zero MPS/GPU usage, reprocessedBytes=0, peak RSS, and offline network block", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-nemotron-int4-worker-"));
  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    const fakeSite = join(root, "fake-site");
    await Promise.all([
      mkdir(dataRoot, { recursive: true }),
      mkdir(join(modelsDir, "nvidia--nemotron-3.5-asr-streaming-0.6b"), { recursive: true }),
      mkdir(join(fakeSite, "torch/nn"), { recursive: true }),
      mkdir(join(fakeSite, "transformers/models/nemotron3_5_asr"), { recursive: true }),
      mkdir(join(fakeSite, "transformers/models/nemotron_asr_streaming"), { recursive: true }),
    ]);

    const nemoDir = join(modelsDir, "nvidia--nemotron-3.5-asr-streaming-0.6b");
    await writeFile(join(nemoDir, "config.json"), JSON.stringify({ model_type: "nemotron3_5_asr" }));
    await writeFile(join(nemoDir, "processor_config.json"), JSON.stringify({ prompt_dictionary: { auto: 101, en: 102 } }));
    await writeFile(join(nemoDir, "model.safetensors"), Buffer.alloc(2048));

    // Mock torch/transformers asserting MPS is never touched and CPU int4 linear layers are quantized.
    await writeFile(
      join(fakeSite, "torch/__init__.py"),
      `import contextlib, numpy as np
float32 = "float32"
long = "long"
class device:
    def __init__(self, name="cpu"):
        if str(name) != "cpu": raise AssertionError(f"Non-CPU device forbidden: {name!r}")
        self.type = "cpu"
    def __repr__(self): return "cpu"
    def __str__(self): return "cpu"
class backends:
    class mps:
        @staticmethod
        def is_available(): raise AssertionError("MPS forbidden in cpu-int4 worker")
class Tensor:
    def __init__(self, arr): self._arr = np.asarray(arr, dtype=np.float32)
    @property
    def shape(self): return self._arr.shape
    def detach(self): return self
    def to(self, *args, **kwargs):
        dev = kwargs.get("device")
        if dev is None and args and isinstance(args[0], (str, device)) and args[0] not in ("float32", "long"):
            dev = args[0]
        if dev is not None and str(dev) not in ("cpu", "device('cpu')"):
            raise AssertionError(f"Non-CPU device requested: {dev!r}")
        return self
    def numpy(self): return self._arr
    def pow(self, p): return Tensor(self._arr ** p)
    def sum(self, dim=-1): return Tensor(np.sum(self._arr, axis=dim))
    def permute(self, *dims): return Tensor(np.transpose(self._arr, dims))
    def squeeze(self, axis): return Tensor(np.squeeze(self._arr, axis=axis))
    def argmax(self, axis=-1): return Tensor(np.argmax(self._arr, axis=axis))
    def item(self): return float(self._arr.reshape(-1)[0])
    def __getitem__(self, idx): return Tensor(self._arr[idx])
    def __matmul__(self, other): return Tensor(self._arr @ other._arr)
    def __add__(self, other): return Tensor(self._arr + (other._arr if isinstance(other, Tensor) else other))
def zeros(shape, dtype=None, device=None): return Tensor(np.zeros(shape, dtype=np.float32))
def tensor(data, dtype=None, device=None): return Tensor(np.asarray(data, dtype=np.float32))
def from_numpy(arr): return Tensor(arr)
def hann_window(n, periodic=False): return Tensor(np.hanning(n).astype(np.float32))
def cat(tensors, dim=0): return Tensor(np.concatenate([t._arr for t in tensors], axis=dim))
def log(x): return Tensor(np.log(np.maximum(x._arr, 1e-12)))
def stft(seg, n_fft, hop_length=160, win_length=400, window=None, return_complex=True, pad_mode="constant", center=False):
    frames = max(1, (seg.shape[1] - n_fft) // hop_length + 1)
    return Tensor(np.ones((1, n_fft // 2 + 1, frames, 2), dtype=np.float32))
def view_as_real(t): return t
def no_grad(): return contextlib.nullcontext()
`,
    );
    await writeFile(
      join(fakeSite, "torch/nn/__init__.py"),
      `import numpy as np, torch
class _F:
    @staticmethod
    def linear(x, w, b=None):
        out = x._arr @ w._arr.T
        return torch.Tensor(out if b is None else out + b._arr)
    @staticmethod
    def pad(x, pad): return torch.Tensor(np.pad(x._arr, ((0, 0), (0, pad[3]), (0, 0))))
functional = _F()
class Module:
    def named_children(self):
        for k, v in self.__dict__.items():
            if isinstance(v, Module): yield k, v
class Linear(Module):
    def __init__(self, i, o):
        self.weight = torch.Tensor(np.ones((o, i), dtype=np.float32) * 0.25)
        self.bias = torch.Tensor(np.zeros(o, dtype=np.float32))
`,
    );
    await writeFile(
      join(fakeSite, "transformers/__init__.py"),
      `import os, socket, numpy as np, torch, torch.nn as nn
class AutoTokenizer:
    @classmethod
    def from_pretrained(cls, *a, **k): return cls()
    def decode(self, tokens, skip_special_tokens=True): return " ".join(f"w{t}" for t in tokens)
class _EncCfg: subsampling_factor = 4
class _Enc: config = _EncCfg()
class _Cfg: encoder_config = _EncCfg(); blank_token_id = 0
class Nemotron3_5AsrForRNNT(nn.Module):
    def __init__(self):
        self.config = _Cfg(); self.encoder = _Enc(); self.max_symbols_per_step = 2
        self.proj = nn.Linear(128, 64); self._step = 0
    @classmethod
    def from_pretrained(cls, *a, **k): return cls()
    def to(self, dev):
        if str(dev) != "cpu": raise AssertionError(f"Expected cpu, got {dev!r}")
        return self
    def eval(self): return self
    def get_audio_features(self, input_features=None, past_key_values=None, **kw):
        if os.environ.get("FAKE_NET") == "1": socket.socket(socket.AF_INET, socket.SOCK_STREAM).connect(("8.8.8.8", 443))
        past_key_values.seq_len += int(input_features.shape[1])
        _ = self.proj.forward(torch.Tensor(input_features._arr.reshape(-1, 128)[:1, :]))
        class Out: pass
        o = Out(); o.pooler_output = torch.zeros((1, 2, 16)); return o
    def decoder(self, last_token, cache=None): return torch.zeros((1, 1, 16))
    def joint(self, **kw):
        self._step += 1
        arr = np.zeros((1, 1, 1, 8), dtype=np.float32)
        arr[0, 0, 0, 1 if self._step % 2 == 1 else 0] = 5.0
        return torch.Tensor(arr)
`,
    );
    await writeFile(join(fakeSite, "transformers/cache_utils.py"), "class DynamicCache:\n    def __init__(self, config=None): self.seq_len = 0\n    def get_seq_length(self): return self.seq_len\n");
    await writeFile(join(fakeSite, "transformers/models/__init__.py"), "");
    await writeFile(join(fakeSite, "transformers/models/nemotron3_5_asr/__init__.py"), "");
    await writeFile(join(fakeSite, "transformers/models/nemotron3_5_asr/generation_nemotron3_5_asr.py"), "class Nemotron3_5AsrRNNTDecoderCache:\n    def __init__(self, c=None): pass\n");
    await writeFile(join(fakeSite, "transformers/models/nemotron_asr_streaming/__init__.py"), "");
    await writeFile(join(fakeSite, "transformers/models/nemotron_asr_streaming/modeling_nemotron_asr_streaming.py"), "class NemotronAsrStreamingEncoderCausalConvPaddingCache: pass\n");

    const workerScriptPath = fileURLToPath(new URL("../src/local-speech/orvlet_nemotron_cpu_int4_asr.py", import.meta.url));
    const pyBoot = join(root, "boot.py");
    await writeFile(pyBoot, `import sys, runpy\nsys.path.insert(0, ${JSON.stringify(fakeSite)})\nsys.argv = [${JSON.stringify(workerScriptPath)}] + sys.argv[1:]\nrunpy.run_path(${JSON.stringify(workerScriptPath)}, run_name="__main__")\n`);
    const pyLauncher = join(root, "fake-python");
    const pyExec = process.env.PYTHON3_BIN ?? "/opt/anaconda3/bin/python3";
    await writeFile(pyLauncher, `#!/bin/sh\nset -e\nwhile [ $# -gt 0 ]; do\n  case "$1" in\n    -I|-E|-s|-B) shift ;;\n    *) break ;;\n  esac\ndone\nshift || true\nexec ${JSON.stringify(pyExec)} -I ${JSON.stringify(pyBoot)} "$@"\n`);
    await chmod(pyLauncher, 0o755);

    const runtime = await resolveNemotronCpuInt4Runtime({ dataRoot, pythonPath: pyLauncher, workerScriptPath });
    assert.ok(runtime);

    const opened = await createNemotronCpuInt4Session({
      devicePolicy: "cpu-int4",
      chunkLatencyMs: 160,
      language: "en",
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      pythonPath: pyLauncher,
      workerScriptPath,
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    if (!opened.ok) return;

    const pcm = new Uint8Array(6_400); // 200ms @ 16 kHz PCM16
    await opened.session.feedPcm16(pcm.subarray(0, 5_120));
    await opened.session.feedPcm16(pcm.subarray(5_120));
    const fin = await opened.session.flushAndFinalize();
    const tel = opened.cpuInt4Telemetry();
    assert.equal(tel.devicePolicy, "cpu-int4");
    assert.equal(tel.device, "cpu-int4");
    assert.equal(tel.gpuMemoryBytes, 0);
    assert.ok(tel.peakRssBytes > 0);
    assert.ok((tel.quantization?.compressionRatio ?? 0) >= 3.5);
    assert.equal(tel.streaming.reprocessedBytes, 0);
    assert.ok(tel.streaming.cacheFramesReused > 0);
    assert.ok(fin.text.length > 0);

    // Offline network refusal inside worker.
    const netBlocked = await createNemotronCpuInt4Session({
      devicePolicy: "cpu-int4",
      chunkLatencyMs: 160,
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      pythonPath: pyLauncher,
      workerScriptPath,
      env: { ...process.env, FAKE_NET: "1" },
    });
    assert.equal(netBlocked.ok, true);
    if (netBlocked.ok) {
      await assert.rejects(() => netBlocked.session.feedPcm16(new Uint8Array(5_120)), /network-refused/u);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
