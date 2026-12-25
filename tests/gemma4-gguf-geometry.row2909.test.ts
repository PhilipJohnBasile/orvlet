// Row 2909 (specs/orvlet-engine-gguf-gemma4-and-humanizer.md): gemma4 GGUF header geometry,
// exact hybrid iSWA + shared-KV pricing across E2B/12B/26B-A4B/31B, and honest fit verdicts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ggufKvCacheBytes,
  isGgufKvCacheGeometry,
  parseGgufTensorIndex,
  summarizeGgufExpertGeometry,
} from "../packages/shared/src/gguf-geometry.ts";
import { planModelRun } from "../packages/shared/src/model-run-plan.ts";
import { readLibraryModelFits } from "../packages/shared/src/node/local-model-library-fit-node.ts";

const GIB = 1024 ** 3;

function writer() {
  const bytes: number[] = [];
  const u8 = (value: number) => bytes.push(value & 0xff);
  const u32 = (value: number) => {
    const buffer = new DataView(new ArrayBuffer(4));
    buffer.setUint32(0, value, true);
    bytes.push(...new Uint8Array(buffer.buffer));
  };
  const f32 = (value: number) => {
    const buffer = new DataView(new ArrayBuffer(4));
    buffer.setFloat32(0, value, true);
    bytes.push(...new Uint8Array(buffer.buffer));
  };
  const u64 = (value: number) => {
    const buffer = new DataView(new ArrayBuffer(8));
    buffer.setBigUint64(0, BigInt(value), true);
    bytes.push(...new Uint8Array(buffer.buffer));
  };
  const text = (value: string) => {
    const encoded = new TextEncoder().encode(value);
    u64(encoded.length);
    bytes.push(...encoded);
  };
  return {
    bytes,
    u8,
    u32,
    f32,
    u64,
    text,
    tensor(name: string, dims: number[], offset: number) {
      text(name);
      u32(dims.length);
      for (const dimension of dims) u64(dimension);
      u32(0); // F32
      u64(offset);
    },
  };
}

type GgufField =
  | { kind: "str"; value: string }
  | { kind: "u32"; value: number }
  | { kind: "f32"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "u32arr"; value: readonly number[] }
  | { kind: "boolarr"; value: readonly boolean[] };

function gemma4Header(overrides: Readonly<Record<string, GgufField | undefined>> = {}) {
  const base: Record<string, GgufField | undefined> = {
    "general.architecture": { kind: "str", value: "gemma4" },
    "gemma4.block_count": { kind: "u32", value: 6 },
    "gemma4.embedding_length": { kind: "u32", value: 2816 },
    "gemma4.context_length": { kind: "u32", value: 262144 },
    "gemma4.feed_forward_length": { kind: "u32", value: 2112 },
    "gemma4.attention.head_count": { kind: "u32", value: 16 },
    "gemma4.attention.head_count_kv": { kind: "u32arr", value: [8, 8, 8, 8, 8, 2] },
    "gemma4.attention.key_length": { kind: "u32", value: 512 },
    "gemma4.attention.value_length": { kind: "u32", value: 512 },
    "gemma4.attention.key_length_swa": { kind: "u32", value: 256 },
    "gemma4.attention.value_length_swa": { kind: "u32", value: 256 },
    "gemma4.attention.sliding_window": { kind: "u32", value: 1024 },
    "gemma4.attention.sliding_window_pattern": { kind: "boolarr", value: [true, true, true, true, true, false] },
    "gemma4.attention.shared_kv_layers": { kind: "u32", value: 0 },
    "gemma4.attention.layer_norm_rms_epsilon": { kind: "f32", value: 1e-6 },
    "gemma4.expert_count": { kind: "u32", value: 128 },
    "gemma4.expert_used_count": { kind: "u32", value: 8 },
    "gemma4.expert_feed_forward_length": { kind: "u32", value: 704 },
    ...overrides,
  };
  const entries = Object.entries(base).filter((pair): pair is [string, GgufField] => pair[1] !== undefined);
  const out = writer();
  out.u32(0x46554747);
  out.u32(3);
  out.u64(2);
  out.u64(entries.length);
  for (const [key, field] of entries) {
    out.text(key);
    switch (field.kind) {
      case "str":
        out.u32(8);
        out.text(field.value);
        break;
      case "u32":
        out.u32(4);
        out.u32(field.value);
        break;
      case "f32":
        out.u32(6);
        out.f32(field.value);
        break;
      case "bool":
        out.u32(7);
        out.u8(field.value ? 1 : 0);
        break;
      case "u32arr":
        out.u32(9);
        out.u32(4);
        out.u64(field.value.length);
        for (const item of field.value) out.u32(item);
        break;
      case "boolarr":
        out.u32(9);
        out.u32(7);
        out.u64(field.value.length);
        for (const item of field.value) out.u8(item ? 1 : 0);
        break;
    }
  }
  out.tensor("blk.0.ffn_gate_up_exps.weight", [16], 0);
  out.tensor("blk.0.ffn_gate.weight", [16], 1024);
  const dataStart = Math.ceil(out.bytes.length / 32) * 32;
  return parseGgufTensorIndex(Uint8Array.from(out.bytes), dataStart + 1536);
}

test("gemma4 GGUF header computes exact hybrid iSWA + shared-KV pricing", () => {
  const moe = gemma4Header();
  assert.equal(moe.complete, true);
  assert.equal(moe.architecture, "gemma4");
  assert.deepEqual(moe.kvCache, {
    architecture: "gemma4",
    bytesPerToken: 4096,
    contextTokens: 262144,
    slidingWindowBytesPerToken: 40960,
    slidingWindowSize: 1024,
  });
  assert.equal(isGgufKvCacheGeometry(moe.kvCache), true);
  // At 32K: full = 4096 * 32768; SWA = 40960 * pad256(1024 + 512) = 40960 * 1536.
  assert.equal(ggufKvCacheBytes(moe.kvCache!, 32768), 4096 * 32768 + 40960 * 1536);

  const summary = summarizeGgufExpertGeometry([moe, { complete: true, dataStart: 0, tensors: [] }]);
  assert.deepEqual(summary.kvCache, moe.kvCache);
  assert.equal(summary.routedExpertBytes, 1024);
  assert.equal(summary.denseBytes, 512);
  assert.equal(summary.expertLayers, 1);

  // Conflicting shard sliding window invalidates KV cache instead of silently merging.
  const conflicting = gemma4Header({ "gemma4.attention.sliding_window": { kind: "u32", value: 512 } });
  assert.equal(summarizeGgufExpertGeometry([moe, conflicting]).kvCache, null);

  // Scalar head_count_kv + shared_kv_layers + array feed_forward_length (E2B layout).
  const e2b = gemma4Header({
    "gemma4.block_count": { kind: "u32", value: 6 },
    "gemma4.context_length": { kind: "u32", value: 131072 },
    "gemma4.feed_forward_length": { kind: "u32arr", value: [6144, 6144, 6144, 6144, 12288, 12288] },
    "gemma4.attention.head_count": { kind: "u32", value: 8 },
    "gemma4.attention.head_count_kv": { kind: "u32", value: 1 },
    "gemma4.attention.sliding_window": { kind: "u32", value: 512 },
    "gemma4.attention.sliding_window_pattern": { kind: "boolarr", value: [true, true, true, false, true, false] },
    "gemma4.attention.shared_kv_layers": { kind: "u32", value: 2 },
    "gemma4.expert_count": undefined,
    "gemma4.expert_used_count": undefined,
    "gemma4.expert_feed_forward_length": undefined,
  });
  assert.deepEqual(e2b.kvCache, {
    architecture: "gemma4",
    bytesPerToken: 2048,
    contextTokens: 131072,
    slidingWindowBytesPerToken: 3072,
    slidingWindowSize: 512,
  });
  assert.equal(ggufKvCacheBytes(e2b.kvCache!, 32768), 2048 * 32768 + 3072 * 1024);
});

test("malformed gemma4 headers fail closed with kvCache === null", () => {
  const invalidCases: Array<Readonly<Record<string, GgufField | undefined>>> = [
    { "gemma4.attention.sliding_window_pattern": undefined },
    { "gemma4.attention.sliding_window_pattern": { kind: "boolarr", value: [false, false, false, false, false, false] } },
    { "gemma4.attention.sliding_window_pattern": { kind: "boolarr", value: [true, true, true, true, true, true] } },
    { "gemma4.attention.shared_kv_layers": { kind: "u32", value: 5 } },
    {
      "gemma4.attention.sliding_window_pattern": { kind: "boolarr", value: [true, true, false, true, false, true] },
      "gemma4.attention.shared_kv_layers": { kind: "u32", value: 2 },
    },
    { "gemma4.attention.head_count_kv": undefined },
    { "gemma4.attention.head_count_kv": { kind: "u32arr", value: [8, 8, 3, 8, 8, 2] } },
    { "gemma4.attention.value_length": { kind: "u32", value: 256 } },
    { "gemma4.attention.value_length_swa": { kind: "u32", value: 128 } },
    { "gemma4.attention.layer_norm_rms_epsilon": { kind: "f32", value: 0 } },
    { "gemma4.feed_forward_length": undefined },
    { "gemma4.expert_used_count": { kind: "u32", value: 256 } },
    { "gemma4.expert_feed_forward_length": undefined },
  ];
  for (const overrides of invalidCases) {
    assert.equal(gemma4Header(overrides).kvCache, null, JSON.stringify(overrides));
  }
});

test("all 4 real on-disk Gemma 4 GGUF header prefixes match exact iSWA geometry", async (t) => {
  const modelsRoot = process.env.ORVLET_LOCAL_MODELS_DIR ?? "";
  const targets = [
    {
      path: modelsRoot ? `${modelsRoot}/ggml-org--gemma-4-E2B-it-GGUF/gemma-4-E2B-it-Q4_0.gguf` : "",
      kvCache: {
        architecture: "gemma4",
        bytesPerToken: 6144,
        contextTokens: 131072,
        slidingWindowBytesPerToken: 12288,
        slidingWindowSize: 512,
      },
      expected32K: 6144 * 32768 + 12288 * 1024,
      expertLayers: 0,
    },
    {
      path: modelsRoot ? `${modelsRoot}/ggml-org--gemma-4-12B-it-GGUF/gemma-4-12B-it-Q4_0.gguf` : "",
      kvCache: {
        architecture: "gemma4",
        bytesPerToken: 16384,
        contextTokens: 262144,
        slidingWindowBytesPerToken: 327680,
        slidingWindowSize: 1024,
      },
      expected32K: 16384 * 32768 + 327680 * 1536,
      expertLayers: 0,
    },
    {
      path: modelsRoot ? `${modelsRoot}/ggml-org--gemma-4-26B-A4B-it-GGUF/gemma-4-26B-A4B-it-Q4_0.gguf` : "",
      kvCache: {
        architecture: "gemma4",
        bytesPerToken: 20480,
        contextTokens: 262144,
        slidingWindowBytesPerToken: 204800,
        slidingWindowSize: 1024,
      },
      expected32K: 20480 * 32768 + 204800 * 1536,
      expertLayers: 30,
    },
    {
      path: modelsRoot ? `${modelsRoot}/ggml-org--gemma-4-31B-it-GGUF/gemma-4-31B-it-Q4_0.gguf` : "",
      kvCache: {
        architecture: "gemma4",
        bytesPerToken: 81920,
        contextTokens: 262144,
        slidingWindowBytesPerToken: 819200,
        slidingWindowSize: 1024,
      },
      expected32K: 81920 * 32768 + 819200 * 1536,
      expertLayers: 0,
    },
  ];
  const installed = targets.filter((item) => Boolean(item.path) && existsSync(item.path));
  if (installed.length === 0) {
    t.skip("No Gemma 4 GGUF checkpoints installed on this machine");
    return;
  }
  for (const item of installed) {
    const info = await stat(item.path);
    const prefixBytes = Math.min(info.size, 16 * 1024 * 1024);
    const handle = await open(item.path, "r");
    try {
      const buffer = Buffer.allocUnsafe(prefixBytes);
      const { bytesRead } = await handle.read(buffer, 0, prefixBytes, 0);
      const index = parseGgufTensorIndex(buffer.subarray(0, bytesRead), info.size);
      assert.equal(index.complete, true, item.path);
      assert.equal(index.architecture, "gemma4", item.path);
      assert.deepEqual(index.kvCache, item.kvCache, item.path);
      assert.equal(ggufKvCacheBytes(index.kvCache!, 32768), item.expected32K, item.path);
      const summary = summarizeGgufExpertGeometry([index]);
      assert.equal(summary.expertLayers, item.expertLayers, item.path);
    } finally {
      await handle.close();
    }
  }
});

test("honest Gemma 4 GGUF fit plans and MLX library fit estimation", async () => {
  const mac16 = { totalMemoryBytes: 16 * GIB, budgetBytes: 11 * GIB, freeDiskBytes: 200 * GIB };
  // Gemma 4 26B-A4B Q4_0 (~14.6 GB) cannot fit resident on a 16 GB Mac, so it streams routed experts.
  const moePlan = planModelRun(
    {
      repositoryId: "ggml-org/gemma-4-26B-A4B-it-GGUF",
      mixtureOfExperts: true,
      streamingRoute: "gguf-moe",
      variants: [{
        name: "gemma-4-26B-A4B-it-Q4_0.gguf",
        format: "gguf",
        quantization: "Q4_0",
        totalBytes: 14_618_145_824,
        denseBytes: 2_300_000_000,
        routedExpertBytes: 12_318_145_824,
        largestLayerExpertBytes: 415_000_000,
        contextTokens: 32_768,
        kvBytes: 20480 * 32768 + 204800 * 1536,
      }],
    },
    mac16,
  );
  assert.equal(moePlan.residency, "streaming-routed-experts");
  assert.equal(moePlan.streamsExpertsFromSsd, true);

  // Local MLX library fit prices Gemma 4 26B-A4B using its 5 full + 25 sliding layers, not 30 full layers.
  const home = await mkdtemp(join(tmpdir(), "orvlet-gemma4-fit-"));
  try {
    const dir = join(home, ".orvlet", "models", "gemma-4-26b-a4b");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        model_type: "gemma4",
        text_config: {
          model_type: "gemma4_text",
          num_hidden_layers: 30,
          num_kv_shared_layers: 0,
          num_attention_heads: 16,
          num_key_value_heads: 8,
          num_global_key_value_heads: 2,
          head_dim: 256,
          global_head_dim: 512,
          hidden_size: 2816,
          sliding_window: 1024,
          layer_types: Array.from({ length: 30 }, (_, i) => ((i + 1) % 6 === 0 ? "full_attention" : "sliding_attention")),
          max_position_embeddings: 262144,
        },
      }),
    );
    const weights = join(dir, "model.safetensors");
    await writeFile(weights, "");
    await truncate(weights, 15 * GIB);
    const fits = await readLibraryModelFits({ ORVLET_DATA_BASE_DIR: home, ORVLET_DESKTOP_HOME_DIR: home }, 64 * GIB);
    const entry = fits.find((item) => item.id === "gemma-4-26b-a4b");
    assert.ok(entry);
    assert.equal(entry.estimate.level, "fits");
    // 5 full * 2 * 512 * 4 * 8192 + 25 sliding * 8 * 256 * 4 * (1024 + 512) = 167,772,160 + 314,572,800 = 482,344,960 B
    assert.equal(entry.estimate.kvCacheBytes, 20480 * 8192 + 204800 * 1536);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
