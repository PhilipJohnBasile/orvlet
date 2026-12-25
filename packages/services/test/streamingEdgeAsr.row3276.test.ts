// Run with: pnpm exec tsx --test packages/services/test/streamingEdgeAsr.row3276.test.ts
// Ledger row #3276: Sub-100ms cache-aware streaming edge ASR (Moonshine Streaming and
// NVIDIA Nemotron-3.5-ASR-Streaming-0.6B) with incremental 16 kHz mono PCM16 feeding.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createStreamingEdgeAsrSession,
  discoverStreamingEdgeAsrModels,
  validateStreamingChunkLatencyMs,
  type StreamingAsrEngineAdapter,
  type StreamingAsrEvent,
} from "../src/local-speech/streamingEdgeAsr.js";
import {
  buildOfflineStreamingAsrEnv,
  createStreamingEdgeAsrWorkerEngine,
  resolveStreamingAsrWorkerRuntime,
} from "../src/local-speech/streamingEdgeAsrWorker.js";

test("#3276 Streaming Edge ASR: chunk latency validation, discovery, and missing-dependency refusals", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-streaming-asr-disc-"));
  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    await mkdir(dataRoot, { recursive: true });
    await mkdir(modelsDir, { recursive: true });

    // Per-model chunkLatencyMs validation (80..1120).
    const m80 = validateStreamingChunkLatencyMs("moonshine-streaming-small", 80);
    assert.deepEqual(m80, { ok: true, chunkLatencyMs: 80, chunkSamples: 1_280, chunkBytes: 2_560 });
    assert.equal(validateStreamingChunkLatencyMs("moonshine-streaming-small", 240).ok, true);
    assert.equal(validateStreamingChunkLatencyMs("moonshine-streaming-small", 40).ok, false);
    assert.equal(validateStreamingChunkLatencyMs("moonshine-streaming-small", 1200).ok, false);
    assert.equal(validateStreamingChunkLatencyMs("nemotron-3.5-asr-streaming-0.6b", 160).ok, true);
    assert.deepEqual(validateStreamingChunkLatencyMs("nemotron-3.5-asr-streaming-0.6b", 320), {
      ok: true,
      chunkLatencyMs: 320,
      chunkSamples: 5_120,
      chunkBytes: 10_240,
    });
    assert.equal(validateStreamingChunkLatencyMs("nemotron-3.5-asr-streaming-0.6b", 560).ok, true);
    const badNemo = validateStreamingChunkLatencyMs("nemotron-3.5-asr-streaming-0.6b", 240);
    assert.equal(badNemo.ok, false);
    if (!badNemo.ok) assert.equal(badNemo.code, "invalid-chunk-latency");

    // Absent checkpoint refuses with model-missing.
    const missingModel = await createStreamingEdgeAsrSession({
      modelId: "moonshine-streaming-small",
      chunkLatencyMs: 80,
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
    });
    assert.equal(missingModel.ok, false);
    if (!missingModel.ok) assert.equal(missingModel.code, "model-missing");

    // Place Moonshine Streaming Small & Nemotron-3.5-ASR-Streaming-0.6B folders on disk.
    const moonDir = join(modelsDir, "moonshine-ai--moonshine-streaming-small");
    await mkdir(moonDir, { recursive: true });
    await writeFile(join(moonDir, "config.json"), JSON.stringify({ model_type: "moonshine_streaming" }));
    await writeFile(join(moonDir, "model.safetensors"), Buffer.alloc(1024));

    const nemoDir = join(modelsDir, "nvidia--nemotron-3.5-asr-streaming-0.6b");
    await mkdir(nemoDir, { recursive: true });
    await writeFile(join(nemoDir, "config.json"), JSON.stringify({ model_type: "nemotron3_5_asr", architectures: ["Nemotron3_5AsrForRNNT"] }));
    await writeFile(join(nemoDir, "model.safetensors"), Buffer.alloc(1024));
    await writeFile(join(nemoDir, "model.nemo"), Buffer.alloc(2048));
    await writeFile(join(nemoDir, "model.q8_0.gguf"), Buffer.alloc(512));

    const disc = await discoverStreamingEdgeAsrModels({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 32 * 1024 ** 3);
    assert.equal(disc.models.find((m) => m.modelId === "moonshine-streaming-small")?.installed, true);
    const nemoDisc = disc.models.find((m) => m.modelId === "nemotron-3.5-asr-streaming-0.6b");
    assert.equal(nemoDisc?.installed, true);
    assert.equal(nemoDisc?.license.id, "openmdw-1.1");
    assert.equal(nemoDisc?.license.name, "OpenMDW-1.1");
    assert.equal(nemoDisc?.selectedRepresentation, "safetensors");
    // Prices only the selected representation (1024 B safetensors), NOT 1024 + 2048 + 512.
    assert.equal(nemoDisc?.weightsBytes, 1024);

    const discGguf = await discoverStreamingEdgeAsrModels(
      { modelsDirectory: modelsDir, representation: "gguf" },
      dataRoot,
      { HOME: root },
      32 * 1024 ** 3,
    );
    assert.equal(discGguf.models.find((m) => m.modelId === "nemotron-3.5-asr-streaming-0.6b")?.weightsBytes, 512);
    assert.equal(disc.models.find((m) => m.modelId === "moonshine-streaming-tiny")?.installed, false);

    // Checkpoint present but no streaming engine runtime -> missing-dependency (never fakes transcripts).
    const noEngine = await createStreamingEdgeAsrSession({
      modelId: "nemotron-3.5-asr-streaming-0.6b",
      chunkLatencyMs: 160,
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
    });
    assert.equal(noEngine.ok, false);
    if (!noEngine.ok) assert.equal(noEngine.code, "missing-dependency");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#3276 Streaming Edge ASR: strictly incremental cache-aware PCM16 stream with zero reprocessed audio", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-streaming-asr-pcm-"));
  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    await mkdir(dataRoot, { recursive: true });

    const moonDir = join(modelsDir, "moonshine-ai--moonshine-streaming-small");
    await mkdir(moonDir, { recursive: true });
    await writeFile(join(moonDir, "config.json"), JSON.stringify({ model_type: "moonshine_streaming" }));
    await writeFile(join(moonDir, "model.safetensors"), Buffer.alloc(1024));

    const nemoDir = join(modelsDir, "nvidia--nemotron-3.5-asr-streaming-0.6b");
    await mkdir(nemoDir, { recursive: true });
    await writeFile(join(nemoDir, "config.json"), JSON.stringify({ model_type: "nemotron_fastconformer" }));
    await writeFile(join(nemoDir, "model.nemo"), Buffer.alloc(2048));

    for (const [modelId, latencyMs] of [
      ["moonshine-streaming-small", 80],
      ["nemotron-3.5-asr-streaming-0.6b", 160],
    ] as const) {
      const totalSamples = 6_000; // 375 ms @ 16 kHz -> multiple chunks plus uneven final tail
      const sourcePcm = new Uint8Array(totalSamples * 2);
      for (let i = 0; i < sourcePcm.length; i += 1) sourcePcm[i] = (i * 31 + 7) & 0xff;

      const receivedChunks: Uint8Array[] = [];
      let disposed = false;
      let clockMs = 10_000;
      const events: StreamingAsrEvent[] = [];

      const engine: StreamingAsrEngineAdapter<{ stepCount: number; seenSamples: number }> = {
        async init() {
          return { stepCount: 0, seenSamples: 0 };
        },
        async step(req) {
          assert.equal(req.startSample, req.cacheState.seenSamples, "engine must never reprocess prior PCM samples");
          assert.equal(req.pcm16Chunk.byteLength, (req.endSample - req.startSample) * 2);
          receivedChunks.push(req.pcm16Chunk);
          clockMs += 18;
          const next = { stepCount: req.cacheState.stepCount + 1, seenSamples: req.endSample };
          const words = ["local", "streaming", "edge", "asr", "ready"];
          const text = words.slice(0, Math.min(words.length, next.stepCount)).join(" ");
          return { nextCacheState: next, partialText: text, ...(req.isFinal ? { finalizedText: `${text}.` } : {}) };
        },
        dispose() {
          disposed = true;
        },
      };

      const opened = await createStreamingEdgeAsrSession({
        modelId,
        chunkLatencyMs: latencyMs,
        discovery: { modelsDirectory: modelsDir },
        dataRoot,
        engine,
        onEvent: (event) => events.push(event),
        nowMs: () => clockMs,
      });
      assert.equal(opened.ok, true, JSON.stringify(opened));
      if (!opened.ok) continue;

      // Odd-byte PCM frames are rejected before advancing cursor.
      await assert.rejects(() => opened.session.feedPcm16(new Uint8Array([1, 2, 3])), /invalid-pcm-frame/u);

      // Feed sourcePcm in uneven frame sizes (640B, 1920B, 3000B, remainder).
      const cuts = [0, 640, 2_560, 5_560, sourcePcm.byteLength];
      for (let i = 0; i < cuts.length - 1; i += 1) {
        await opened.session.feedPcm16(sourcePcm.subarray(cuts[i]!, cuts[i + 1]!));
      }
      const finalized = await opened.session.flushAndFinalize();
      assert.equal(disposed, true);
      assert.equal(finalized.telemetry.reprocessedBytes, 0);
      assert.equal(finalized.telemetry.cacheCursorSamples, totalSamples);
      assert.equal(finalized.telemetry.totalSubmittedBytes, sourcePcm.byteLength);
      assert.ok(finalized.telemetry.timeToFirstPartialMs !== null && finalized.telemetry.timeToFirstPartialMs < 200);
      assert.ok(finalized.partials.length >= 2);
      assert.ok(finalized.text.endsWith("."));
      assert.ok(events.some((e) => e.type === "partial"));
      assert.ok(events.some((e) => e.type === "final"));

      // Reconstructed chunks match sourcePcm byte-for-byte -> strictly zero overlap, zero reprocessed bytes.
      assert.deepEqual(new Uint8Array(Buffer.concat(receivedChunks)), sourcePcm);
      for (let i = 1; i < finalized.telemetry.dispatchedSpans.length; i += 1) {
        assert.equal(
          finalized.telemetry.dispatchedSpans[i]!.startSample,
          finalized.telemetry.dispatchedSpans[i - 1]!.endSample,
        );
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#3276 Streaming Edge ASR: serialized feed/finalize, real backend telemetry, and fail-closed cursor semantics", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-streaming-asr-ser-"));
  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    await mkdir(dataRoot, { recursive: true });
    const nemoDir = join(modelsDir, "nvidia--nemotron-3.5-asr-streaming-0.6b");
    await mkdir(nemoDir, { recursive: true });
    await writeFile(join(nemoDir, "config.json"), JSON.stringify({ model_type: "nemotron3_5_asr" }));
    await writeFile(join(nemoDir, "model.safetensors"), Buffer.alloc(1024));

    // 1. Concurrent feedPcm16 + flushAndFinalize calls serialize strictly and aggregate backend telemetry.
    let activeSteps = 0;
    let maxConcurrentSteps = 0;
    const serEngine: StreamingAsrEngineAdapter<{ step: number }> = {
      async init() {
        return { step: 0 };
      },
      async step(req) {
        activeSteps += 1;
        maxConcurrentSteps = Math.max(maxConcurrentSteps, activeSteps);
        await new Promise((r) => setTimeout(r, 15));
        activeSteps -= 1;
        return {
          nextCacheState: { step: req.cacheState.step + 1 },
          partialText: `step-${req.sequence}`,
          reprocessedBytes: req.sequence === 2 ? 128 : 0,
          processedSamples: req.endSample - req.startSample,
          cacheFramesReused: req.sequence === 1 ? 0 : 4,
          ...(req.isFinal ? { finalizedText: `done-${req.sequence}` } : {}),
        };
      },
    };
    const opened = await createStreamingEdgeAsrSession({
      modelId: "nemotron-3.5-asr-streaming-0.6b",
      chunkLatencyMs: 80,
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      engine: serEngine,
    });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;

    const chunk = new Uint8Array(2_560); // 80ms = 1,280 samples
    const p1 = opened.session.feedPcm16(chunk);
    const p2 = opened.session.feedPcm16(chunk);
    const p3 = opened.session.flushAndFinalize();
    const [, , fin] = await Promise.all([p1, p2, p3]);
    assert.equal(maxConcurrentSteps, 1, "feed/finalize must serialize engine.step calls");
    assert.equal(fin.telemetry.reprocessedBytes, 128);
    assert.equal(fin.telemetry.processedSamples, 2_560);
    assert.equal(fin.telemetry.cacheFramesReused, 8);
    assert.equal(fin.text, "done-3");

    // 2. Step failure leaves cursor at last committed span, disposes engine, and rejects subsequent feeds.
    let disposedOnFail = false;
    const failEngine: StreamingAsrEngineAdapter<number> = {
      async init() {
        return 0;
      },
      async step(req) {
        if (req.sequence === 2) throw new Error("simulated backend failure");
        return { nextCacheState: req.sequence, partialText: "ok" };
      },
      dispose() {
        disposedOnFail = true;
      },
    };
    const failing = await createStreamingEdgeAsrSession({
      modelId: "nemotron-3.5-asr-streaming-0.6b",
      chunkLatencyMs: 80,
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      engine: failEngine,
    });
    assert.equal(failing.ok, true);
    if (!failing.ok) return;

    await failing.session.feedPcm16(new Uint8Array(2_560));
    assert.equal(failing.session.telemetry().cacheCursorSamples, 1_280);
    await assert.rejects(() => failing.session.feedPcm16(new Uint8Array(2_560)), /simulated backend failure/u);
    assert.equal(disposedOnFail, true);
    assert.equal(failing.session.telemetry().cacheCursorSamples, 1_280, "failed step must never advance cursor");
    assert.equal(failing.session.telemetry().dispatchedSpans.length, 1);
    await assert.rejects(() => failing.session.flushAndFinalize(), /simulated backend failure/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#3276 hardening: empty config rejection, symlinked shards, real Python worker protocol, offline guard, and process-group kill", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-streaming-asr-worker-"));
  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    await mkdir(dataRoot, { recursive: true });
    await mkdir(modelsDir, { recursive: true });

    // 1. Offline env strips all proxy vars (including NO_PROXY/no_proxy) and NODE_OPTIONS.
    const cleanEnv = buildOfflineStreamingAsrEnv({
      PATH: "/usr/bin",
      HTTP_PROXY: "http://proxy:8080",
      HTTPS_PROXY: "https://proxy:8443",
      ALL_PROXY: "socks5://proxy:1080",
      NO_PROXY: "*",
      no_proxy: "localhost",
      NODE_OPTIONS: "--require /bad.js",
    });
    assert.equal(cleanEnv.HF_HUB_OFFLINE, "1");
    assert.equal(cleanEnv.TRANSFORMERS_OFFLINE, "1");
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_OPTIONS"]) {
      assert.equal(cleanEnv[k], undefined);
    }

    // 2. Empty {} config.json is rejected; symlinked .safetensors shards are discovered and sized.
    const badMoonDir = join(modelsDir, "moonshine-ai--moonshine-streaming-small");
    await mkdir(badMoonDir, { recursive: true });
    await writeFile(join(badMoonDir, "config.json"), "{}");
    await writeFile(join(badMoonDir, "model.safetensors"), Buffer.alloc(1024));
    assert.equal(
      (await discoverStreamingEdgeAsrModels({ modelsDirectory: modelsDir }, dataRoot, { HOME: root })).models.find((m) => m.modelId === "moonshine-streaming-small")?.installed,
      false,
    );

    const shardTarget = join(root, "moon-weights.safetensors");
    await writeFile(shardTarget, Buffer.alloc(4096));
    await writeFile(join(badMoonDir, "config.json"), JSON.stringify({ model_type: "moonshine_streaming" }));
    await rm(join(badMoonDir, "model.safetensors"));
    await symlink(shardTarget, join(badMoonDir, "model.safetensors"));

    const nemoDir = join(modelsDir, "nvidia--nemotron-3.5-asr-streaming-0.6b");
    await mkdir(nemoDir, { recursive: true });
    await writeFile(join(nemoDir, "config.json"), JSON.stringify({ model_type: "nemotron3_5_asr" }));
    await symlink(shardTarget, join(nemoDir, "model.safetensors"));

    const disc = await discoverStreamingEdgeAsrModels({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 32 * 1024 ** 3);
    const moonCkpt = disc.models.find((m) => m.modelId === "moonshine-streaming-small");
    assert.equal(moonCkpt?.installed, true);
    assert.ok((moonCkpt?.weightsBytes ?? 0) >= 4096);

    // 3. Hermetic subprocess test against real orvlet_streaming_asr.py over stdio NDJSON.
    const fakeSite = join(root, "fake-site");
    const grandchildPidFile = join(root, "grandchild.pid");
    await mkdir(join(fakeSite, "torch"), { recursive: true });
    await mkdir(join(fakeSite, "transformers/models/nemotron3_5_asr"), { recursive: true });
    await mkdir(join(fakeSite, "transformers/models/nemotron_asr_streaming"), { recursive: true });
    await mkdir(join(fakeSite, "transformers/models/moonshine_streaming"), { recursive: true });

    await writeFile(
      join(fakeSite, "numpy.py"),
      `import struct
float32 = "float32"
class ndarray:
    def __init__(self, data):
        self._data = list(data)
    @property
    def size(self): return len(self._data)
    def astype(self, _): return self
    def __truediv__(self, d): return ndarray([x / d for x in self._data])
    def __getitem__(self, s): return ndarray(self._data[s])
    def __len__(self): return len(self._data)
    def __iter__(self): return iter(self._data)
def zeros(n, dtype=None): return ndarray([0.0] * int(n))
def frombuffer(buf, dtype=None):
    return ndarray(struct.unpack("<" + "h" * (len(buf) // 2), buf))
def concatenate(arrs):
    out = []
    for a in arrs: out.extend(a._data)
    return ndarray(out)
def linspace(a, b, n): return ndarray([a + (b - a) * i / max(1, n - 1) for i in range(int(n))])
def array(x): return ndarray(x)
def where(c, a, b): return a
def log(x): return ndarray([0.0])
def maximum(a, b): return a
def minimum(a, b): return a
def diff(x): return ndarray([1.0] * max(1, len(x) - 1))
`,
    );
    await writeFile(
      join(fakeSite, "torch/__init__.py"),
      `import contextlib
float32 = "float32"
bfloat16 = "bfloat16"
long = "long"
class _Backends:
    class mps:
        @staticmethod
        def is_available(): return False
backends = _Backends()
class Tensor:
    def __init__(self, shape, data=None):
        self.shape = tuple(shape)
        self._data = data
    def to(self, *a, **k): return self
    def detach(self): return self
    def clamp(self, min=None, max=None): return self
    def clone(self): raise AssertionError("Moonshine worker must not clone full_hidden")
    def transpose(self, a, b):
        s = list(self.shape); s[a], s[b] = s[b], s[a]
        return Tensor(tuple(s))
    def view(self, *s): return Tensor(tuple(s))
    def __add__(self, other): return self
    def __getitem__(self, idx):
        dims = list(self.shape)
        if isinstance(idx, tuple):
            for ax, sl in enumerate(idx):
                if isinstance(sl, slice):
                    start = sl.start or 0
                    stop = dims[ax] if sl.stop is None else (dims[ax] + sl.stop if sl.stop < 0 else sl.stop)
                    start = max(0, dims[ax] + start if start < 0 else start)
                    dims[ax] = max(0, min(dims[ax], stop) - start)
        return Tensor(tuple(dims))
def zeros(shape, dtype=None, device=None): return Tensor(shape)
def arange(start, end=None, device=None):
    n = start if end is None else max(0, end - start)
    return Tensor((n,))
def cat(tensors, dim=0):
    dims = list(tensors[0].shape)
    dims[dim] = sum(t.shape[dim] for t in tensors)
    return Tensor(tuple(dims))
def tensor(data, dtype=None, device=None): return Tensor((1, 1))
def no_grad(): return contextlib.nullcontext()
def hann_window(n, periodic=False): return Tensor((n,))
def from_numpy(arr): return Tensor((1, len(arr)))
`,
    );
    await writeFile(
      join(fakeSite, "transformers/__init__.py"),
      `print("STDOUT_NOISE_ON_IMPORT")
class AutoProcessor:
    @classmethod
    def from_pretrained(cls, *a, **k):
        print("STDOUT_NOISE_FROM_PROCESSOR")
        return cls()
    def __call__(self, audio, sampling_rate=16000, return_tensors="pt"):
        import torch
        n = len(audio)
        return {"input_values": torch.zeros((1, n)), "attention_mask": torch.zeros((1, n))}
    def batch_decode(self, ids, skip_special_tokens=True):
        return [f"moonshine frames={ids[0][0]}"]
class AutoTokenizer:
    @classmethod
    def from_pretrained(cls, *a, **k): return cls()
class _CrossAttn:
    def __init__(self, enc_dim):
        self.head_dim = 8
        class Cfg: num_key_value_heads = 2
        self.config = Cfg()
        self.k_proj = lambda x: _Proj((x.shape[0], x.shape[1], 16))
        self.v_proj = lambda x: _Proj((x.shape[0], x.shape[1], 16))
def _Proj(shape):
    import torch
    return torch.Tensor(shape)
class _DecLayer:
    def __init__(self, enc_dim): self.encoder_attn = _CrossAttn(enc_dim)
class _Decoder:
    def __init__(self):
        self.pos_emb = lambda ids: __import__("torch").Tensor((ids.shape[0], 16))
        self.proj = lambda x: x
        self.layers = [_DecLayer(16), _DecLayer(16)]
class _Encoder:
    def __call__(self, input_values=None, attention_mask=None):
        import torch
        toks = max(1, int(input_values.shape[1]) // 320)
        class Out: pass
        o = Out(); o.last_hidden_state = torch.zeros((1, toks, 16)); o.attention_mask = None
        return o
class MoonshineStreamingForConditionalGeneration:
    @classmethod
    def from_pretrained(cls, *a, **k): return cls()
    def to(self, d): return self
    def eval(self):
        class Cfg:
            max_position_embeddings = 512
            num_attention_heads = 2
            class encoder_config: hidden_size = 16
        self.config = Cfg()
        class Inner: pass
        self.model = Inner()
        self.model.encoder = _Encoder()
        self.model.decoder = _Decoder()
        return self
    def generate(self, encoder_outputs=None, past_key_values=None, max_new_tokens=16):
        import os, socket, subprocess, time
        print("STDOUT_NOISE_DURING_GENERATE")
        assert past_key_values is not None and past_key_values.is_updated.get(0) is True
        if os.environ.get("FAKE_TEST_NET") == "connect":
            socket.socket(socket.AF_INET, socket.SOCK_STREAM).connect(("93.184.216.34", 80))
        if os.environ.get("FAKE_TEST_NET") == "dns":
            socket.getaddrinfo("example.com", 443)
        if os.environ.get("FAKE_SPAWN_HANG") == "1":
            p = subprocess.Popen(["sleep", "30"])
            open(${JSON.stringify(grandchildPidFile)}, "w").write(str(p.pid))
            time.sleep(30)
        frames = past_key_values.cross_attention_cache.layers[0].keys.shape[2]
        return [[frames]]
`,
    );
    await writeFile(
      join(fakeSite, "transformers/cache_utils.py"),
      `class _CacheLayer:
    def __init__(self, k, v): self.keys = k; self.values = v
class DynamicCache:
    def __init__(self, config=None): self.layers = {}
    def update(self, k, v, idx): self.layers[idx] = _CacheLayer(k, v); return k, v
class EncoderDecoderCache:
    def __init__(self, self_c, cross_c):
        self.self_attention_cache = self_c
        self.cross_attention_cache = cross_c
        self.is_updated = {}
`,
    );
    await writeFile(
      join(fakeSite, "transformers/models/moonshine_streaming/modeling_moonshine_streaming.py"),
      `class MoonshineStreamingEncoderModelOutput:\n    def __init__(self, last_hidden_state=None, attention_mask=None): self.last_hidden_state = last_hidden_state; self.attention_mask = attention_mask\n`,
    );
    await writeFile(join(fakeSite, "transformers/models/__init__.py"), "");
    await writeFile(join(fakeSite, "transformers/models/nemotron3_5_asr/__init__.py"), "");
    await writeFile(join(fakeSite, "transformers/models/nemotron3_5_asr/generation_nemotron3_5_asr.py"), "class Nemotron3_5AsrRNNTDecoderCache: pass\n");
    await writeFile(join(fakeSite, "transformers/models/nemotron_asr_streaming/__init__.py"), "");
    await writeFile(join(fakeSite, "transformers/models/nemotron_asr_streaming/modeling_nemotron_asr_streaming.py"), "class NemotronAsrStreamingEncoderCausalConvPaddingCache: pass\n");
    await writeFile(join(fakeSite, "transformers/models/moonshine_streaming/__init__.py"), "");

    const workerScriptPath = fileURLToPath(new URL("../../desktop/native/train-worker/orvlet_streaming_asr.py", import.meta.url));
    const pyBoot = join(root, "boot-worker.py");
    await writeFile(
      pyBoot,
      `import sys, runpy\nsys.path.insert(0, ${JSON.stringify(fakeSite)})\nsys.argv = [${JSON.stringify(workerScriptPath)}] + sys.argv[1:]\nrunpy.run_path(${JSON.stringify(workerScriptPath)}, run_name="__main__")\n`,
    );
    const pyLauncher = join(root, "fake-python");
    await writeFile(
      pyLauncher,
      `#!/bin/sh\nset -e\nwhile [ $# -gt 0 ]; do\n  case "$1" in\n    -E|-s|-B|-I) shift ;;\n    *) break ;;\n  esac\ndone\nshift || true\nexec /usr/bin/python3 -I ${JSON.stringify(pyBoot)} "$@"\n`,
    );
    await chmod(pyLauncher, 0o755);

    const runtime = await resolveStreamingAsrWorkerRuntime({
      dataRoot,
      pythonPath: pyLauncher,
      workerScriptPath,
      env: { ...process.env, HTTP_PROXY: "http://proxy:8080", NODE_OPTIONS: "--require /bad" },
    });
    assert.ok(runtime);

    // Moonshine multi-step run over real Session + Worker + orvlet_streaming_asr.py (verifies incremental caching, audio eviction, stdout->stderr isolation).
    const opened = await createStreamingEdgeAsrSession({
      modelId: "moonshine-streaming-small",
      chunkLatencyMs: 640,
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      engine: createStreamingEdgeAsrWorkerEngine(runtime!),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    if (opened.ok) {
      // 3 chunks x 640ms (=1.92s = 96 frames total) forces frozen cross-attention K/V commit & audio eviction!
      const chunkBytes = 10_240 * 2;
      await opened.session.feedPcm16(new Uint8Array(chunkBytes));
      await opened.session.feedPcm16(new Uint8Array(chunkBytes));
      const fin = await opened.session.flushAndFinalize();
      assert.match(fin.text, /^moonshine frames=\d+/u);
      assert.ok(fin.telemetry.cacheFramesReused > 0, "expected committed frozen cross-attention frames to be reused");
    }

    // Chunk below chunkLatencyMs buffers cleanly without premature decode; completing the chunk triggers decode.
    const subChunkEng = createStreamingEdgeAsrWorkerEngine(runtime!);
    const subState = await subChunkEng.init({ modelId: "moonshine-streaming-small", modelDir: badMoonDir, chunkLatencyMs: 160, sampleRate: 16_000 });
    const buffered = await subChunkEng.step({ sequence: 1, startSample: 0, endSample: 640, pcm16Chunk: new Uint8Array(1280), isFinal: false, cacheState: subState });
    assert.equal(buffered.reprocessedBytes, 0);
    const decoded = await subChunkEng.step({ sequence: 2, startSample: 640, endSample: 2560, pcm16Chunk: new Uint8Array(3840), isFinal: true, cacheState: subState });
    assert.match(decoded.partialText ?? "", /^moonshine frames=\d+/u);
    await subChunkEng.dispose?.(subState);

    // Worker offline audit hook blocks non-loopback connect and DNS getaddrinfo cleanly.
    for (const mode of ["connect", "dns"] as const) {
      const rt = await resolveStreamingAsrWorkerRuntime({
        dataRoot,
        pythonPath: pyLauncher,
        workerScriptPath,
        env: { ...process.env, FAKE_TEST_NET: mode },
      });
      const eng = createStreamingEdgeAsrWorkerEngine(rt!);
      const state = await eng.init({ modelId: "moonshine-streaming-small", modelDir: badMoonDir, chunkLatencyMs: 160, sampleRate: 16_000 });
      await assert.rejects(
        () => eng.step({ sequence: 1, startSample: 0, endSample: 2560, pcm16Chunk: new Uint8Array(5120), isFinal: true, cacheState: state }),
        /network-refused/u,
      );
      await eng.dispose?.(state);
    }

    // Abort kills the entire child process group (grandchild `sleep 30` is terminated).
    const hangRt = await resolveStreamingAsrWorkerRuntime({
      dataRoot,
      pythonPath: pyLauncher,
      workerScriptPath,
      env: { ...process.env, FAKE_SPAWN_HANG: "1" },
    });
    const hangEng = createStreamingEdgeAsrWorkerEngine(hangRt!);
    const hangState = await hangEng.init({ modelId: "moonshine-streaming-small", modelDir: badMoonDir, chunkLatencyMs: 160, sampleRate: 16_000 });
    const ac = new AbortController();
    const stepPromise = hangEng.step({ sequence: 1, startSample: 0, endSample: 2560, pcm16Chunk: new Uint8Array(5120), isFinal: false, cacheState: hangState }, ac.signal);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const pidText = await import("node:fs/promises").then((fs) => fs.readFile(grandchildPidFile, "utf8").catch(() => ""));
      if (/^\d+$/u.test(pidText.trim())) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const grandchildPid = Number((await import("node:fs/promises").then((fs) => fs.readFile(grandchildPidFile, "utf8"))).trim());
    ac.abort();
    await assert.rejects(() => stepPromise, /cancelled/u);
    await hangEng.dispose?.(hangState);
    let alive = true;
    const killWaitDeadline = Date.now() + 2_000;
    while (Date.now() < killWaitDeadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 30));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, "abort must terminate the entire worker process group including grandchildren");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
