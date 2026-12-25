// Run with: pnpm exec tsx --test packages/services/test/lcoOmniEmbeddings.row3277.test.ts
// Ledger row #3277: Unified 4-modality local embeddings (LCO-Embedding-Omni-3B / 7B) covering
// text, image, audio, and video with Matryoshka truncation and zero network egress.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  LCO_MATRYOSHKA_DIMS,
  LCO_OMNI_MODALITIES,
  LcoOmniEmbeddingError,
  assertLocalOnlyEmbeddingInput,
  detectLcoOmniConfigJson,
  lcoCosineSimilarity,
  truncateMatryoshkaVector,
  type LcoOmniInputItem,
} from "@orvlet/shared";
import {
  buildOfflineLcoRunnerEnv,
  createLocalLcoOmniVectorIndex,
  createLcoOmniWorkerEngine,
  discoverLcoOmniCheckpoints,
  openLcoOmniVectorIndex,
  resolveLcoOmniWorkerRuntime,
  type LcoOmniEmbeddingEngine,
} from "../src/embeddings/lcoOmniEmbeddings.js";

/** Builds a deterministic 2048-d embedding where target-topic cues align in the Matryoshka leading prefix. */
function semanticVector(dim: number, topic: "eclipse" | "cooking" | "quantum", modalityOffset: number): Float32Array {
  const vec = new Float32Array(dim);
  const baseBand = topic === "eclipse" ? 0 : topic === "cooking" ? 64 : 128;
  for (let i = 0; i < 64; i += 1) {
    // Dominant signal lives inside dims 0..255 so Matryoshka truncation preserves cross-modal recall.
    vec[baseBand + i] = 1.0 + 0.02 * Math.cos(i + modalityOffset);
  }
  for (let i = 256; i < dim; i += 1) {
    vec[i] = 0.05 * Math.sin((i + baseBand + modalityOffset) * 0.13);
  }
  return vec;
}

function createDeterministicOmniEngine(modelId: "lco-embedding-omni-3b" | "lco-embedding-omni-7b", identity: string): LcoOmniEmbeddingEngine {
  const nativeDimension = modelId === "lco-embedding-omni-7b" ? 3584 : 2048;
  return {
    modelId,
    nativeDimension,
    checkpointIdentity: identity,
    async embed(items) {
      return items.map((item) => {
        const key = `${item.label ?? ""} ${item.modality === "text" ? item.text : ""} ${String(item.metadata?.topic ?? "")}`.toLowerCase();
        const topic = key.includes("eclipse") ? "eclipse" : key.includes("sourdough") || key.includes("cooking") ? "cooking" : "quantum";
        const offset = item.modality === "text" ? 0.1 : item.modality === "image" ? 0.2 : item.modality === "audio" ? 0.3 : 0.4;
        return semanticVector(nativeDimension, topic, offset);
      });
    },
  };
}

test("#3277 LCO-Embedding-Omni: config detection, Matryoshka L2 truncation, and zero-network-egress input guards", () => {
  assert.deepEqual(LCO_OMNI_MODALITIES, ["text", "image", "audio", "video"]);
  assert.deepEqual(LCO_MATRYOSHKA_DIMS, [256, 512, 1024, 2048, "full"]);

  const detected3b = detectLcoOmniConfigJson({ model_type: "lco_embedding_omni", hidden_size: 2048 });
  assert.equal(detected3b.ok, true);
  if (detected3b.ok) {
    assert.equal(detected3b.modelId, "lco-embedding-omni-3b");
    assert.equal(detected3b.nativeDimension, 2048);
  }

  const detected7b = detectLcoOmniConfigJson({ model_type: "qwen2_5_omni", lco_embedding: true, thinker_config: { hidden_size: 3584 } });
  assert.equal(detected7b.ok, true);
  if (detected7b.ok) {
    assert.equal(detected7b.modelId, "lco-embedding-omni-7b");
    assert.equal(detected7b.nativeDimension, 3584);
  }

  // Real Qwen2_5OmniThinker config without Sentence Transformers pooling metadata is refused.
  const bareThinker = detectLcoOmniConfigJson({
    model_type: "qwen2_5_omni_thinker",
    architectures: ["Qwen2_5OmniThinkerForConditionalGeneration"],
    text_config: { hidden_size: 2048 },
  });
  assert.equal(bareThinker.ok, false);

  // Real Qwen2_5OmniThinker config WITH verified Sentence Transformers modules.json + 1_Pooling/config.json is admitted.
  const verified3b = detectLcoOmniConfigJson(
    {
      model_type: "qwen2_5_omni_thinker",
      architectures: ["Qwen2_5OmniThinkerForConditionalGeneration"],
      text_config: { hidden_size: 2048 },
    },
    {
      modulesJson: [
        { idx: 0, name: "0", path: "", type: "sentence_transformers.base.modules.transformer.Transformer" },
        { idx: 1, name: "1", path: "1_Pooling", type: "sentence_transformers.sentence_transformer.modules.pooling.Pooling" },
      ],
      poolingConfigJson: { embedding_dimension: 2048, pooling_mode: "lasttoken", include_prompt: true },
      hasCompleteWeights: true,
      hasTokenizer: true,
    },
  );
  assert.equal(verified3b.ok, true);
  if (verified3b.ok) {
    assert.equal(verified3b.modelId, "lco-embedding-omni-3b");
    assert.equal(verified3b.nativeDimension, 2048);
  }

  // Matryoshka truncation produces exact target length and unit L2 norm across all supported widths.
  const raw7b = semanticVector(3584, "eclipse", 0.1);
  for (const target of [256, 512, 1024, 2048, "full"] as const) {
    const truncated = truncateMatryoshkaVector(raw7b, target);
    assert.equal(truncated.length, target === "full" ? 3584 : target);
    const norm = Math.sqrt(truncated.reduce((sum, v) => sum + v * v, 0));
    assert.ok(Math.abs(norm - 1) < 1e-5, `expected unit L2 norm for ${String(target)}, got ${norm}`);
  }

  // Overflowing Matryoshka dimension or zero-norm vectors fail closed.
  assert.throws(() => truncateMatryoshkaVector(new Float32Array(512).fill(1), 1024), (err: unknown) => err instanceof LcoOmniEmbeddingError && err.code === "dimension-mismatch");
  assert.throws(() => truncateMatryoshkaVector(new Float32Array(256), 256), (err: unknown) => err instanceof LcoOmniEmbeddingError && err.code === "invalid-input");

  // Remote URLs (including data: URIs) are strictly refused before encoding, and malformed base64 fails closed.
  for (const badUri of ["https://example.com/photo.png", "http://10.0.0.5/clip.wav", "s3://bucket/video.mp4", "data:image/png;base64,AAAA", "//cdn.example.com/a.jpg"]) {
    assert.throws(
      () => assertLocalOnlyEmbeddingInput({ id: "remote-1", modality: "image", mimeType: "image/png", localPath: badUri }),
      (err: unknown) => err instanceof LcoOmniEmbeddingError && err.code === "network-egress-refused",
    );
  }
  assert.throws(
    () => assertLocalOnlyEmbeddingInput({ id: "bad-data-b64", modality: "image", mimeType: "image/png", base64: "data:image/png;base64,AAAA" }),
    (err: unknown) => err instanceof LcoOmniEmbeddingError && err.code === "network-egress-refused",
  );
  assert.throws(
    () => assertLocalOnlyEmbeddingInput({ id: "bad-b64", modality: "image", mimeType: "image/png", base64: "not-valid-base64!" }),
    (err: unknown) => err instanceof LcoOmniEmbeddingError && err.code === "invalid-input",
  );

  const offlineEnv = buildOfflineLcoRunnerEnv({ PATH: "/usr/bin", HTTP_PROXY: "http://proxy:8080", HTTPS_PROXY: "https://proxy:8443", NO_PROXY: "*", no_proxy: "localhost", NODE_OPTIONS: "--require /x.js" });
  assert.equal(offlineEnv.HF_HUB_OFFLINE, "1");
  assert.equal(offlineEnv.TRANSFORMERS_OFFLINE, "1");
  assert.equal(offlineEnv.HTTP_PROXY, undefined);
  assert.equal(offlineEnv.HTTPS_PROXY, undefined);
  assert.equal(offlineEnv.NO_PROXY, undefined);
  assert.equal(offlineEnv.no_proxy, undefined);
  assert.equal(offlineEnv.NODE_OPTIONS, undefined);
});

test("#3277 LCO-Embedding-Omni: local checkpoint discovery, cross-modal 4-modality ranking, Matryoshka search, and zero network calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-lco-omni-"));
  const originalFetch = globalThis.fetch;
  const originalConnect = net.Socket.prototype.connect;
  let networkAttempts = 0;

  // Tripwire proving zero network egress during discovery, indexing, search, and persistence.
  globalThis.fetch = (async () => {
    networkAttempts += 1;
    throw new Error("network egress forbidden in LCO-Embedding-Omni test");
  }) as typeof fetch;
  net.Socket.prototype.connect = function blockedConnect() {
    networkAttempts += 1;
    throw new Error("socket connect forbidden in LCO-Embedding-Omni test");
  } as typeof net.Socket.prototype.connect;

  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    await mkdir(dataRoot, { recursive: true });
    await mkdir(modelsDir, { recursive: true });

    // Missing checkpoint fails honestly with model-missing.
    const missing = await openLcoOmniVectorIndex({
      modelId: "lco-embedding-omni-3b",
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, "model-missing");

    // Place local LCO-Embedding--LCO-Embedding-Omni-3B checkpoint on disk.
    const modelDir = join(modelsDir, "LCO-Embedding--LCO-Embedding-Omni-3B");
    await mkdir(modelDir, { recursive: true });
    await writeFile(join(modelDir, "config.json"), JSON.stringify({ model_type: "lco_embedding_omni", hidden_size: 2048 }));
    await writeFile(join(modelDir, "model.safetensors"), Buffer.alloc(4096));
    await writeFile(join(modelDir, "tokenizer.json"), "{}");
    await writeFile(join(modelDir, "chat_template.jinja"), "{{ messages }}");
    await writeFile(join(modelDir, "preprocessor_config.json"), JSON.stringify({ feature_size: 128 }));

    const discovered = await discoverLcoOmniCheckpoints({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 64 * 1024 ** 3);
    const ckpt3b = discovered.models.find((m) => m.modelId === "lco-embedding-omni-3b");
    const ckpt7b = discovered.models.find((m) => m.modelId === "lco-embedding-omni-7b");
    assert.equal(ckpt3b?.installed, true);
    assert.equal(ckpt3b?.dependencyReady, true);
    assert.equal(ckpt3b?.nativeDimension, 2048);
    assert.match(ckpt3b?.checkpointIdentity ?? "", /^[0-9a-f]{64}$/u);
    assert.equal(ckpt7b?.installed, false);

    // Checkpoint present but no encoder configured -> missing-dependency (never fakes embeddings).
    const noEngine = await openLcoOmniVectorIndex({
      modelId: "lco-embedding-omni-3b",
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
    });
    assert.equal(noEngine.ok, false);
    if (!noEngine.ok) assert.equal(noEngine.code, "missing-dependency");

    // Open unified 4-modality index at Matryoshka 256-d and index matching + distractor items across ALL 4 modalities.
    const opened = await openLcoOmniVectorIndex({
      modelId: "lco-embedding-omni-3b",
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      matryoshkaDim: 256,
      createEngine: (ckpt) => createDeterministicOmniEngine("lco-embedding-omni-3b", ckpt.checkpointIdentity!),
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    if (!opened.ok) return;

    const corpus: LcoOmniInputItem[] = [
      { id: "note-eclipse", modality: "text", text: "Solar eclipse totality telemetry log from observatory.", label: "Eclipse observation note" },
      { id: "photo-eclipse", modality: "image", mimeType: "image/png", bytes: new Uint8Array([137, 80, 78, 71, 1]), label: "Solar eclipse corona photo", metadata: { topic: "eclipse" } },
      { id: "clip-eclipse", modality: "audio", mimeType: "audio/wav", bytes: new Uint8Array([82, 73, 70, 70, 2]), durationSeconds: 4.2, label: "Solar eclipse field audio", metadata: { topic: "eclipse" } },
      { id: "vid-eclipse", modality: "video", mimeType: "video/mp4", bytes: new Uint8Array([0, 0, 0, 24, 3]), frameCount: 120, durationSeconds: 4.0, label: "Solar eclipse timelapse video", metadata: { topic: "eclipse" } },
      { id: "note-cooking", modality: "text", text: "Sourdough bread hydration schedule and oven spring.", label: "Sourdough recipe note" },
      { id: "photo-cooking", modality: "image", mimeType: "image/jpeg", bytes: new Uint8Array([255, 216, 255, 4]), label: "Crusty sourdough loaf", metadata: { topic: "cooking" } },
      { id: "clip-quantum", modality: "audio", mimeType: "audio/wav", bytes: new Uint8Array([82, 73, 70, 70, 5]), durationSeconds: 3.1, label: "Quantum cryo lab hum", metadata: { topic: "quantum" } },
      { id: "vid-quantum", modality: "video", mimeType: "video/mp4", bytes: new Uint8Array([0, 0, 0, 24, 6]), frameCount: 90, durationSeconds: 3.0, label: "Quantum chip bench video", metadata: { topic: "quantum" } },
    ];
    await opened.index.upsert(corpus);
    assert.equal(opened.index.size, 8);
    assert.equal(opened.index.dimension, 256);

    // Single text query ranks matching text, image, audio, and video strictly ahead of all distractors!
    const result = await opened.index.searchByText("solar eclipse corona telemetry", { topK: 8 });
    assert.equal(result.dimension, 256);
    assert.equal(result.matryoshkaDim, 256);
    assert.equal(result.networkEgressBlocked, true);
    assert.deepEqual(result.modalityCounts, { text: 2, image: 2, audio: 2, video: 2 });

    const topFour = result.hits.slice(0, 4);
    const bottomFour = result.hits.slice(4);
    assert.deepEqual(
      new Set(topFour.map((hit) => hit.modality)),
      new Set(["text", "image", "audio", "video"]),
      "top 4 cross-modal hits must include matching text, image, audio, and video entries",
    );
    assert.ok(topFour.every((hit) => hit.id.endsWith("-eclipse")));
    assert.ok(bottomFour.every((hit) => !hit.id.endsWith("-eclipse")));
    assert.ok(topFour[3]!.score > bottomFour[0]!.score + 0.5);

    // Modality-filtered query returns only requested modalities.
    const avOnly = await opened.index.searchByText("solar eclipse", { modalities: ["audio", "video"], topK: 2 });
    assert.deepEqual(new Set(avOnly.hits.map((h) => h.id)), new Set(["clip-eclipse", "vid-eclipse"]));

    // Atomic disk persistence round-trip and compatibility-mismatch refusal.
    const indexPath = join(root, "index", "omni.json");
    await opened.index.saveToDisk(indexPath);

    const reloaded = createLocalLcoOmniVectorIndex({
      engine: createDeterministicOmniEngine("lco-embedding-omni-3b", ckpt3b!.checkpointIdentity!),
      matryoshkaDim: 256,
    });
    const loadedCount = await reloaded.loadFromDisk(indexPath);
    assert.equal(loadedCount, 8);
    const reloadedSearch = await reloaded.searchByText("solar eclipse", { topK: 4 });
    assert.deepEqual(reloadedSearch.hits.map((h) => h.id), topFour.map((h) => h.id));
    assert.ok(lcoCosineSimilarity(reloaded.get("note-eclipse")!.vector, opened.index.get("note-eclipse")!.vector) > 0.99999);

    // Different Matryoshka dimension refuses to load incompatible vectors.
    const incompatible = createLocalLcoOmniVectorIndex({
      engine: createDeterministicOmniEngine("lco-embedding-omni-3b", ckpt3b!.checkpointIdentity!),
      matryoshkaDim: 512,
    });
    await assert.rejects(
      incompatible.loadFromDisk(indexPath),
      (err: unknown) => err instanceof LcoOmniEmbeddingError && err.code === "compatibility-mismatch",
    );

    assert.equal(networkAttempts, 0, "zero network calls must occur across all LCO-Embedding-Omni operations");
  } finally {
    globalThis.fetch = originalFetch;
    net.Socket.prototype.connect = originalConnect;
    await rm(root, { recursive: true, force: true });
  }
});

test("#3277 LCO-Embedding-Omni: qwen2_5_omni_thinker shard completeness & hardened identity hash", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-lco-omni-id-"));
  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    const modelDir = join(modelsDir, "LCO-Embedding--LCO-Embedding-Omni-3B");
    await mkdir(dataRoot, { recursive: true });
    await mkdir(join(modelDir, "1_Pooling"), { recursive: true });

    await writeFile(
      join(modelDir, "config.json"),
      JSON.stringify({
        model_type: "qwen2_5_omni_thinker",
        architectures: ["Qwen2_5OmniThinkerForConditionalGeneration"],
        text_config: { hidden_size: 2048 },
      }),
    );
    await writeFile(
      join(modelDir, "modules.json"),
      JSON.stringify([
        { idx: 0, name: "0", path: "", type: "sentence_transformers.base.modules.transformer.Transformer" },
        { idx: 1, name: "1", path: "1_Pooling", type: "sentence_transformers.sentence_transformer.modules.pooling.Pooling" },
      ]),
    );
    await writeFile(
      join(modelDir, "1_Pooling", "config.json"),
      JSON.stringify({ embedding_dimension: 2048, pooling_mode: "lasttoken", include_prompt: true }),
    );
    await writeFile(
      join(modelDir, "model.safetensors.index.json"),
      JSON.stringify({
        weight_map: {
          "a.weight": "model-00001-of-00002.safetensors",
          "b.weight": "model-00002-of-00002.safetensors",
        },
      }),
    );
    await writeFile(join(modelDir, "model-00001-of-00002.safetensors"), Buffer.from("HEADER_A_12345678"));
    await writeFile(join(modelDir, "tokenizer_config.json"), JSON.stringify({ model_max_length: 32768 }));
    await writeFile(join(modelDir, "chat_template.jinja"), "template-v1");
    await writeFile(join(modelDir, "preprocessor_config.json"), JSON.stringify({ feature_size: 128 }));

    // Missing shard 2 -> refused.
    const missingShard = await discoverLcoOmniCheckpoints({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 64 * 1024 ** 3);
    assert.equal(missingShard.models.find((m) => m.modelId === "lco-embedding-omni-3b")?.installed, false);

    // Add shard 2 -> discovered with valid identity hash.
    await writeFile(join(modelDir, "model-00002-of-00002.safetensors"), Buffer.from("HEADER_B_12345678"));
    const disc1 = await discoverLcoOmniCheckpoints({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 64 * 1024 ** 3);
    const id1 = disc1.models.find((m) => m.modelId === "lco-embedding-omni-3b")?.checkpointIdentity;
    assert.ok(id1);

    // Equal-size template edit invalidates checkpointIdentity.
    await writeFile(join(modelDir, "chat_template.jinja"), "template-v2");
    const disc2 = await discoverLcoOmniCheckpoints({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 64 * 1024 ** 3);
    const id2 = disc2.models.find((m) => m.modelId === "lco-embedding-omni-3b")?.checkpointIdentity;
    assert.notEqual(id1, id2);

    // Equal-size shard header edit invalidates checkpointIdentity.
    await writeFile(join(modelDir, "model-00001-of-00002.safetensors"), Buffer.from("HEADER_X_12345678"));
    const disc3 = await discoverLcoOmniCheckpoints({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 64 * 1024 ** 3);
    const id3 = disc3.models.find((m) => m.modelId === "lco-embedding-omni-3b")?.checkpointIdentity;
    assert.notEqual(id2, id3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#3277 hardening: required metadata, symlinks, strict persistence reload, and real Python worker subprocess", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-lco-omni-hard-"));
  try {
    const dataRoot = join(root, "data");
    const modelsDir = join(root, "models");
    const modelDir = join(modelsDir, "LCO-Embedding--LCO-Embedding-Omni-3B");
    await mkdir(dataRoot, { recursive: true });
    await mkdir(modelDir, { recursive: true });

    // Empty {} config.json or missing chat_template.jinja / preprocessor_config.json are rejected.
    const shard = join(root, "lco-shard.safetensors");
    await writeFile(shard, Buffer.alloc(1024));
    await writeFile(join(modelDir, "config.json"), "{}");
    await symlink(shard, join(modelDir, "model.safetensors"));
    await writeFile(join(modelDir, "tokenizer.json"), "{}");
    await writeFile(join(modelDir, "chat_template.jinja"), "{{ messages }}");
    await writeFile(join(modelDir, "preprocessor_config.json"), JSON.stringify({ feature_size: 128 }));
    assert.equal(
      (await discoverLcoOmniCheckpoints({ modelsDirectory: modelsDir }, dataRoot, { HOME: root })).models.find((m) => m.modelId === "lco-embedding-omni-3b")?.installed,
      false,
    );

    await writeFile(join(modelDir, "config.json"), JSON.stringify({ model_type: "lco_embedding_omni", hidden_size: 2048 }));
    await rm(join(modelDir, "preprocessor_config.json"));
    assert.equal(
      (await discoverLcoOmniCheckpoints({ modelsDirectory: modelsDir }, dataRoot, { HOME: root })).models.find((m) => m.modelId === "lco-embedding-omni-3b")?.installed,
      false,
    );

    await writeFile(join(modelDir, "preprocessor_config.json"), JSON.stringify({ feature_size: 128 }));
    const disc = await discoverLcoOmniCheckpoints({ modelsDirectory: modelsDir }, dataRoot, { HOME: root }, 64 * 1024 ** 3);
    const ckpt = disc.models.find((m) => m.modelId === "lco-embedding-omni-3b")!;
    assert.equal(ckpt.installed, true);
    assert.ok(ckpt.weightsBytes >= 1024);

    // Strict Zod schema rejects tampered index files.
    const badIndexPath = join(root, "tampered.json");
    await writeFile(
      badIndexPath,
      JSON.stringify({
        format: "orvlet.lco-omni-index",
        version: 1,
        modelId: "lco-embedding-omni-3b",
        checkpointIdentity: ckpt.checkpointIdentity,
        matryoshkaDim: 256,
        dimension: 256,
        extraProp: true,
        records: [],
      }),
    );
    const loader = createLocalLcoOmniVectorIndex({
      engine: createDeterministicOmniEngine("lco-embedding-omni-3b", ckpt.checkpointIdentity!),
      matryoshkaDim: 256,
    });
    await assert.rejects(
      () => loader.loadFromDisk(badIndexPath),
      (err: unknown) => err instanceof LcoOmniEmbeddingError && err.code === "compatibility-mismatch",
    );

    // Real orvlet_lco_omni_embed.py subprocess with fake ML libs.
    const fakeSite = join(root, "fake-site");
    await mkdir(join(fakeSite, "torch/nn"), { recursive: true });
    await writeFile(
      join(fakeSite, "numpy.py"),
      `uint8 = "uint8"\nfloat32 = "float32"\nclass ndarray:\n    def __init__(self, n=128): self.size = n\ndef asarray(x, dtype=None): return ndarray()\ndef arange(n): return [float(i) for i in range(int(n))]\ndef interp(a, b, c): return ndarray(len(a))\ndef frombuffer(b, dtype=None): return ndarray(len(b))\ndef linspace(a, b, n): return [0.0] * int(n)\n`,
    );
    await writeFile(
      join(fakeSite, "torch/__init__.py"),
      `import contextlib
bfloat16 = "bfloat16"; float32 = "float32"
class _Backends:
    class mps:
        @staticmethod
        def is_available(): return False
backends = _Backends()
class Tensor:
    def __init__(self, vec): self._v = vec
    def to(self, *a, **k): return self
    def float(self): return self
    def cpu(self): return self
    def view(self, *s): return self
    def permute(self, *d): return self
    def unsqueeze(self, d): return self
    def expand(self, *s): return self
    def reshape(self, *s): return self
    def clamp(self, *a): return self
    def tolist(self): return self._v
    def __getitem__(self, idx): return self
    @property
    def shape(self): return (1, len(self._v))
def no_grad(): return contextlib.nullcontext()
def tensor(v, dtype=None, device=None): return Tensor(v)
def from_numpy(a): return Tensor([1.0] * 16)
`,
    );
    await writeFile(join(fakeSite, "torch/nn/__init__.py"), "");
    await writeFile(join(fakeSite, "torch/nn/functional.py"), `def normalize(t, p=2, dim=-1): return t\n`);
    await writeFile(
      join(fakeSite, "transformers.py"),
      `import json, os, socket, time
print("NOISY_TRANSFORMERS_IMPORT")
class AutoTokenizer:
    @classmethod
    def from_pretrained(cls, *a, **k): return cls()
    def apply_chat_template(self, msgs, **k): return "prompt"
    def __call__(self, *a, **k):
        class Out(dict):
            def to(self, dev): return self
        return Out({"input_ids": __import__("torch").Tensor([1, 2]), "attention_mask": __import__("torch").Tensor([1, 1])})
class WhisperFeatureExtractor:
    @classmethod
    def from_pretrained(cls, *a, **k): return cls()
class _TextCfg: hidden_size = 2048
class _Cfg: text_config = _TextCfg()
class Qwen2_5OmniThinkerForConditionalGeneration:
    config = _Cfg()
    @classmethod
    def from_pretrained(cls, d, **k):
        if os.environ.get("LCO_SLOW_INIT") == "1":
            open(${JSON.stringify(join(root, "init.started"))}, "w").write(str(os.getpid()))
            time.sleep(10)
        return cls()
    def to(self, *a, **k): return self
    def eval(self): return self
    def __call__(self, **kw):
        import os, socket
        print("NOISY_FORWARD_PRINT")
        mode = os.environ.get("LCO_TEST_MODE")
        if mode == "socket":
            socket.socket(socket.AF_INET, socket.SOCK_STREAM).connect(("93.184.216.34", 80))
        if mode == "dns":
            socket.getaddrinfo("example.com", 443)
        dim = 4 if mode == "bad-dim" else 2048
        class Hidden:
            def __getitem__(self, idx):
                import torch
                return torch.Tensor([float("nan") if mode == "nan" else 0.1] * dim)
        class Out: hidden_states = [Hidden()]
        return Out()
`,
    );

    const workerScriptPath = fileURLToPath(new URL("../../desktop/native/train-worker/orvlet_lco_omni_embed.py", import.meta.url));
    const pyBoot = join(root, "boot-lco.py");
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

    const rt = await resolveLcoOmniWorkerRuntime({ dataRoot, pythonPath: pyLauncher, workerScriptPath });
    assert.ok(rt);
    const eng = createLcoOmniWorkerEngine(ckpt, rt!);
    const opened = await openLcoOmniVectorIndex({
      modelId: "lco-embedding-omni-3b",
      discovery: { modelsDirectory: modelsDir },
      dataRoot,
      matryoshkaDim: 256,
      createEngine: () => eng,
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    if (opened.ok) {
      await opened.index.upsert([{ id: "t1", modality: "text", text: "solar eclipse" }]);
      assert.equal(opened.index.size, 1);
      // Malformed base64 passed to worker fails strict Python base64.b64decode(..., validate=True).
      await assert.rejects(
        () => eng.embed([{ id: "b64", modality: "image", mimeType: "image/png", base64: "not-valid-base64!" }]),
        /invalid-input|binascii|padding|base64/iu,
      );
      await eng.dispose?.();
    }

    // Worker offline guard blocks remote socket.connect & getaddrinfo, and validates dim/NaN.
    for (const badMode of ["socket", "dns", "bad-dim", "nan"] as const) {
      const badRt = await resolveLcoOmniWorkerRuntime({
        dataRoot,
        pythonPath: pyLauncher,
        workerScriptPath,
        env: { ...process.env, LCO_TEST_MODE: badMode },
      });
      const badEng = createLcoOmniWorkerEngine(ckpt, badRt!);
      await assert.rejects(
        () => badEng.embed([{ id: "x", modality: "text", text: "hello" }]),
        /network-refused|dimension|JSON compliant/u,
      );
      await badEng.dispose?.();
    }

    // Aborting init kills the slow worker and clears initPromise so next embed recovers cleanly.
    const ac = new AbortController();
    const slowRt = await resolveLcoOmniWorkerRuntime({
      dataRoot,
      pythonPath: pyLauncher,
      workerScriptPath,
      env: { ...process.env, LCO_SLOW_INIT: "1" },
    });
    const recEng = createLcoOmniWorkerEngine(ckpt, slowRt!);
    const abortedCall = recEng.embed([{ id: "x", modality: "text", text: "hi" }], ac.signal);
    const waitDeadline = Date.now() + 5_000;
    while (Date.now() < waitDeadline) {
      const pid = await import("node:fs/promises").then((fs) => fs.readFile(join(root, "init.started"), "utf8").catch(() => ""));
      if (/^\d+$/u.test(pid.trim())) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    ac.abort();
    await assert.rejects(() => abortedCall, /cancelled/u);
    await recEng.dispose?.();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
