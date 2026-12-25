// Row 2985 (specs/model-family-laguna-row2985.md): Poolside Laguna GGUF header geometry,
// exact hybrid iSWA + M.1 all-full KV pricing, and MLX library fit parity.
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
  const i32 = (value: number) => {
    const buffer = new DataView(new ArrayBuffer(4));
    buffer.setInt32(0, value, true);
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
    i32,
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
  | { kind: "i32arr"; value: readonly number[] }
  | { kind: "boolarr"; value: readonly boolean[] };

function lagunaHeader(overrides: Readonly<Record<string, GgufField | undefined>> = {}) {
  const base: Record<string, GgufField | undefined> = {
    "general.architecture": { kind: "str", value: "laguna" },
    "laguna.block_count": { kind: "u32", value: 48 },
    "laguna.embedding_length": { kind: "u32", value: 3072 },
    "laguna.context_length": { kind: "u32", value: 1_048_576 },
    "laguna.feed_forward_length": { kind: "u32", value: 12288 },
    "laguna.attention.head_count": {
      kind: "i32arr",
      value: Array.from({ length: 48 }, (_, i) => (i % 4 === 0 ? 48 : 72)),
    },
    "laguna.attention.head_count_kv": { kind: "u32", value: 8 },
    "laguna.attention.key_length": { kind: "u32", value: 128 },
    "laguna.attention.value_length": { kind: "u32", value: 128 },
    "laguna.attention.sliding_window": { kind: "u32", value: 512 },
    "laguna.attention.layer_norm_rms_epsilon": { kind: "f32", value: 1e-6 },
    "laguna.leading_dense_block_count": { kind: "u32", value: 1 },
    "laguna.expert_count": { kind: "u32", value: 256 },
    "laguna.expert_used_count": { kind: "u32", value: 10 },
    "laguna.expert_feed_forward_length": { kind: "u32", value: 1024 },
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
      case "i32arr":
        out.u32(9);
        out.u32(5);
        out.u64(field.value.length);
        for (const item of field.value) out.i32(item);
        break;
      case "boolarr":
        out.u32(9);
        out.u32(7);
        out.u64(field.value.length);
        for (const item of field.value) out.u8(item ? 1 : 0);
        break;
    }
  }
  out.tensor("blk.1.ffn_gate_exps.weight", [16], 0);
  out.tensor("blk.0.ffn_gate.weight", [16], 2048);
  const dataStart = Math.ceil(out.bytes.length / 32) * 32;
  return parseGgufTensorIndex(Uint8Array.from(out.bytes), dataStart + 3072);
}

test("laguna GGUF header computes exact hybrid iSWA and all-full M.1 KV pricing", () => {
  const s21 = lagunaHeader();
  assert.equal(s21.complete, true);
  assert.equal(s21.architecture, "laguna");
  assert.deepEqual(s21.kvCache, {
    architecture: "laguna",
    bytesPerToken: 49_152,
    contextTokens: 1_048_576,
    slidingWindowBytesPerToken: 147_456,
    slidingWindowSize: 512,
  });
  assert.equal(isGgufKvCacheGeometry(s21.kvCache), true);
  assert.equal(ggufKvCacheBytes(s21.kvCache!, 32_768), 49_152 * 32_768 + 147_456 * 1_024);

  const summary = summarizeGgufExpertGeometry([s21]);
  assert.deepEqual(summary.kvCache, s21.kvCache);
  assert.equal(summary.routedExpertBytes, 2048);
  assert.equal(summary.denseBytes, 1024);
  assert.equal(summary.expertLayers, 1);

  // All-full M.1 layout (no sliding_window): all 48 layers grow with context.
  const m1 = lagunaHeader({ "laguna.attention.sliding_window": undefined });
  assert.deepEqual(m1.kvCache, {
    architecture: "laguna",
    bytesPerToken: 196_608,
    contextTokens: 1_048_576,
  });

  // Malformed headers fail closed to null.
  assert.equal(lagunaHeader({ "laguna.attention.value_length": { kind: "u32", value: 64 } }).kvCache, null);
  assert.equal(lagunaHeader({ "laguna.leading_dense_block_count": { kind: "u32", value: 48 } }).kvCache, null);
  assert.equal(lagunaHeader({ "laguna.attention.head_count_kv": { kind: "u32", value: 5 } }).kvCache, null);
});

test("readLibraryModelFits prices MLX laguna hybrid SWA folders accurately", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-laguna-fit-"));
  try {
    const modelDir = join(root, ".orvlet", "models", "Laguna-S-2.1-NVFP4-mlx");
    await mkdir(modelDir, { recursive: true });
    await writeFile(
      join(modelDir, "config.json"),
      JSON.stringify({
        model_type: "laguna",
        num_hidden_layers: 48,
        hidden_size: 3072,
        num_attention_heads: Array.from({ length: 48 }, (_, i) => (i % 4 === 0 ? 48 : 72)),
        num_key_value_heads: 8,
        head_dim: 128,
        sliding_window: 512,
        max_position_embeddings: 1_048_576,
      }),
    );
    const weightPath = join(modelDir, "model.safetensors");
    await writeFile(weightPath, Buffer.alloc(0));
    await truncate(weightPath, 71_900_000_000);

    const fits128 = await readLibraryModelFits({ ORVLET_DATA_BASE_DIR: root, ORVLET_DESKTOP_HOME_DIR: root }, 128 * GIB);
    const entry128 = fits128.find((item) => item.id === "Laguna-S-2.1-NVFP4-mlx");
    assert.ok(entry128);
    assert.equal(entry128.estimate.level, "fits");
    // 12 full layers * 8 kv * 128 dim * 4 * 8192 + 36 SWA layers * 8 kv * 128 dim * 4 * (512 + 512)
    assert.equal(entry128.estimate.kvCacheBytes, 49_152 * 8_192 + 147_456 * 1_024);

    const fits64 = await readLibraryModelFits({ ORVLET_DATA_BASE_DIR: root, ORVLET_DESKTOP_HOME_DIR: root }, 64 * GIB);
    const entry64 = fits64.find((item) => item.id === "Laguna-S-2.1-NVFP4-mlx");
    assert.ok(entry64);
    assert.equal(entry64.estimate.level, "too-large");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("on-disk laguna-s-2.1-Q4_K_M.gguf header parses exact hybrid iSWA and MoE geometry", async () => {
  const modelsRoot = process.env.ORVLET_LOCAL_MODELS_DIR ?? "";
  const path = modelsRoot ? `${modelsRoot}/poolside--Laguna-S-2.1-GGUF/laguna-s-2.1-Q4_K_M.gguf` : "";
  if (!path || !existsSync(path)) return;
  const info = await stat(path);
  const handle = await open(path, "r");
  try {
    const headerBytes = Buffer.alloc(4 * 1024 * 1024);
    const { bytesRead } = await handle.read(headerBytes, 0, headerBytes.length, 0);
    const parsed = parseGgufTensorIndex(new Uint8Array(headerBytes.buffer, 0, bytesRead), info.size);
    assert.equal(parsed.complete, true);
    assert.equal(parsed.architecture, "laguna");
    assert.deepEqual(parsed.kvCache, {
      architecture: "laguna",
      bytesPerToken: 49_152,
      contextTokens: 1_048_576,
      slidingWindowBytesPerToken: 147_456,
      slidingWindowSize: 512,
    });
    assert.equal(ggufKvCacheBytes(parsed.kvCache!, 32_768), 49_152 * 32_768 + 147_456 * 1_024);
    const summary = summarizeGgufExpertGeometry([parsed]);
    assert.equal(summary.expertLayers, 47);
    assert.ok(summary.routedExpertBytes > 70 * GIB);
    assert.ok(summary.denseBytes > 1 * GIB);
  } finally {
    await handle.close();
  }
});
