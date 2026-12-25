// Row 2980 (specs/model-family-ling-row2980.md): bailingmoe3 GGUF header geometry, K-only MLA +
// KDA recurrent state accounting, and honest fit verdicts across the Ling 3.x family.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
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
  | { kind: "u32arr"; value: readonly number[] };

function bailingMoe3Header(overrides: Readonly<Record<string, GgufField | undefined>> = {}) {
  const base: Record<string, GgufField | undefined> = {
    "general.architecture": { kind: "str", value: "bailingmoe3" },
    "bailingmoe3.block_count": { kind: "u32", value: 24 },
    "bailingmoe3.embedding_length": { kind: "u32", value: 1536 },
    "bailingmoe3.context_length": { kind: "u32", value: 131072 },
    "bailingmoe3.attention.head_count": { kind: "u32", value: 16 },
    "bailingmoe3.attention.head_count_kv": {
      kind: "u32arr",
      value: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1],
    },
    "bailingmoe3.attention.key_length": { kind: "u32", value: 576 },
    "bailingmoe3.attention.value_length": { kind: "u32", value: 128 },
    "bailingmoe3.attention.key_length_mla": { kind: "u32", value: 192 },
    "bailingmoe3.attention.value_length_mla": { kind: "u32", value: 128 },
    "bailingmoe3.attention.kv_lora_rank": { kind: "u32", value: 512 },
    "bailingmoe3.rope.dimension_count": { kind: "u32", value: 64 },
    "bailingmoe3.kda.head_dim": { kind: "u32", value: 128 },
    "bailingmoe3.kda.safe_gate": { kind: "bool", value: true },
    "bailingmoe3.kda.gate_lower_bound": { kind: "f32", value: -5.0 },
    "bailingmoe3.ssm.conv_kernel": { kind: "u32", value: 4 },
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
    }
  }
  out.tensor("blk.1.ffn_gate_exps.weight", [16], 0);
  out.tensor("blk.1.ffn_gate_shexp.weight", [16], 1024);
  const dataStart = Math.ceil(out.bytes.length / 32) * 32;
  return parseGgufTensorIndex(Uint8Array.from(out.bytes), dataStart + 1536);
}

test("bailingmoe3 GGUF header computes exact K-only MLA KV and F32 KDA state", () => {
  const index = bailingMoe3Header();
  assert.equal(index.complete, true);
  assert.equal(index.architecture, "bailingmoe3");
  assert.deepEqual(index.kvCache, {
    architecture: "bailingmoe3",
    bytesPerToken: 6912,
    contextTokens: 131072,
    recurrentStateBytes: 20_201_472,
  });
  assert.equal(isGgufKvCacheGeometry(index.kvCache), true);

  const summary = summarizeGgufExpertGeometry([index, { complete: true, dataStart: 0, tensors: [] }]);
  assert.deepEqual(summary.kvCache, index.kvCache);
  assert.equal(summary.routedExpertBytes, 1024);
  assert.equal(summary.denseBytes, 512);
  assert.equal(summary.expertLayers, 1);

  // Conflicting shard metadata invalidates KV cache instead of silently merging.
  const conflicting = bailingMoe3Header({ "bailingmoe3.kda.gate_lower_bound": { kind: "f32", value: -4.0 } });
  assert.equal(summarizeGgufExpertGeometry([index, conflicting]).kvCache, null);
});

test("malformed bailingmoe3 headers fail closed with kvCache === null", () => {
  const invalidCases: Array<Readonly<Record<string, GgufField | undefined>>> = [
    { "bailingmoe3.attention.head_count_kv": undefined },
    { "bailingmoe3.attention.head_count_kv": { kind: "u32", value: 1 } },
    { "bailingmoe3.attention.head_count_kv": { kind: "u32arr", value: [0, 1] } },
    { "bailingmoe3.attention.head_count_kv": { kind: "u32arr", value: Array(24).fill(0) } },
    { "bailingmoe3.kda.safe_gate": { kind: "bool", value: false } },
    { "bailingmoe3.kda.gate_lower_bound": { kind: "f32", value: 0.0 } },
    { "bailingmoe3.kda.gate_lower_bound": { kind: "f32", value: 1.5 } },
    { "bailingmoe3.kda.gate_lower_bound": undefined },
    { "bailingmoe3.attention.key_length": { kind: "u32", value: 575 } },
    { "bailingmoe3.ssm.conv_kernel": { kind: "u32", value: 1 } },
    { "bailingmoe3.nextn_predict_layers": { kind: "u32", value: 2 } },
  ];
  for (const overrides of invalidCases) {
    assert.equal(bailingMoe3Header(overrides).kvCache, null, JSON.stringify(overrides));
  }
});

test("honest Ling 3.x family fit verdicts on a 128 GiB Mac", () => {
  // 128 GiB Mac (~96–100 GiB usable resident budget for weights + KV + runtime margin).
  const mac128 = { totalMemoryBytes: 128 * GIB, budgetBytes: 100 * GIB, freeDiskBytes: 1000 * GIB };

  // Ling-3.0-tiny Q8_0 (8.4 GB) fits comfortably resident.
  const tiny = planModelRun(
    {
      repositoryId: "inclusionAI/Ling-3.0-tiny-GGUF",
      mixtureOfExperts: true,
      streamingRoute: "gguf-moe",
      variants: [{
        name: "Ling-3.0-tiny-Q8_0.gguf",
        format: "gguf",
        quantization: "Q8_0",
        totalBytes: 8_408_187_808,
        denseBytes: 1_200_000_000,
        routedExpertBytes: 7_208_187_808,
        largestLayerExpertBytes: 315_000_000,
        contextTokens: 32_768,
        kvBytes: 6912 * 32_768 + 20_201_472,
      }],
    },
    mac128,
  );
  assert.equal(tiny.residency, "resident");

  const flashQ6Variant = {
    name: "Ling-3.0-flash-Q6_K.gguf",
    format: "gguf" as const,
    quantization: "Q6_K",
    totalBytes: 102 * GIB,
    denseBytes: 9 * GIB,
    routedExpertBytes: 93 * GIB,
    largestLayerExpertBytes: Math.round(2.4 * GIB),
    contextTokens: 32_768,
    kvBytes: 400 * 1024 * 1024,
  };

  // Ling-3.0-Flash: Q4_K_M (75.3 GB) is chosen resident on 128 GiB when Q6_K (102 GB) exceeds budget.
  const flash = planModelRun(
    {
      repositoryId: "AtomicChat/Ling-3.0-flash-GGUF",
      mixtureOfExperts: true,
      streamingRoute: "gguf-moe",
      variants: [
        {
          name: "Ling-3.0-flash-Q4_K_M.gguf",
          format: "gguf",
          quantization: "Q4_K_M",
          totalBytes: Math.round(75.3 * GIB),
          denseBytes: 7 * GIB,
          routedExpertBytes: Math.round(68.3 * GIB),
          largestLayerExpertBytes: 2 * GIB,
          contextTokens: 32_768,
          kvBytes: 400 * 1024 * 1024,
        },
        flashQ6Variant,
      ],
    },
    mac128,
  );
  assert.equal(flash.variant?.quantization, "Q4_K_M");
  assert.equal(flash.residency, "resident");

  // Selecting Q6_K alone honestly classifies it as streaming routed experts rather than resident.
  const flashQ6Only = planModelRun(
    {
      repositoryId: "AtomicChat/Ling-3.0-flash-GGUF",
      mixtureOfExperts: true,
      streamingRoute: "gguf-moe",
      variants: [flashQ6Variant],
    },
    mac128,
  );
  assert.equal(flashQ6Only.residency, "streaming-routed-experts");
  assert.equal(flashQ6Only.streamsExpertsFromSsd, true);

  // Ling-3.1-Flash IQ1_S (131 GB): cannot run resident on 128 GiB (without streaming route, or when dense floor exceeds budget).
  const ling31 = planModelRun(
    {
      repositoryId: "bartowski/Ling-3.1-flash-GGUF",
      mixtureOfExperts: true,
      variants: [{
        name: "Ling-3.1-flash-IQ1_S.gguf",
        format: "gguf",
        quantization: "IQ1_S",
        totalBytes: 131 * GIB,
        contextTokens: 32_768,
        kvBytes: 1 * GIB,
      }],
    },
    mac128,
  );
  assert.equal(ling31.residency, "cannot-run");
});

test("real Ling-3.0-tiny-Q8_0.gguf header prefix matches exact bailingmoe3 geometry", async (t) => {
  const modelsRoot = process.env.ORVLET_LOCAL_MODELS_DIR ?? "";
  const path = modelsRoot ? `${modelsRoot}/inclusionAI--Ling-3.0-tiny-GGUF/Ling-3.0-tiny-Q8_0.gguf` : "";
  if (!path || !existsSync(path)) {
    t.skip("Ling-3.0-tiny-Q8_0.gguf not installed on this machine");
    return;
  }
  const info = await stat(path);
  const prefixBytes = Math.min(info.size, 16 * 1024 * 1024);
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(prefixBytes);
    const { bytesRead } = await handle.read(buffer, 0, prefixBytes, 0);
    const index = parseGgufTensorIndex(buffer.subarray(0, bytesRead), info.size);
    assert.equal(index.complete, true);
    assert.equal(index.architecture, "bailingmoe3");
    assert.deepEqual(index.kvCache, {
      architecture: "bailingmoe3",
      bytesPerToken: 6912,
      contextTokens: 131072,
      recurrentStateBytes: 20_201_472,
    });
    const summary = summarizeGgufExpertGeometry([index]);
    assert.equal(summary.expertLayers, 23);
    assert.ok(summary.routedExpertBytes > 0);
    assert.ok(summary.denseBytes > 0);
  } finally {
    await handle.close();
  }
});

test("local-model-library-fit prices bailing_hybrid config.json using its MLA layer subset", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ling-fit-"));
  try {
    const dir = join(home, ".orvlet", "models", "Ling-3.0-tiny");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        model_type: "bailing_hybrid",
        num_hidden_layers: 24,
        layer_group_size: 4,
        num_attention_heads: 16,
        num_key_value_heads: 16,
        head_dim: 128,
        hidden_size: 1536,
        qk_nope_head_dim: 128,
        qk_rope_head_dim: 64,
        v_head_dim: 128,
        max_position_embeddings: 131072,
      }),
    );
    const weights = join(dir, "model.safetensors");
    await writeFile(weights, "");
    await truncate(weights, 15 * GIB);
    const fits = await readLibraryModelFits({ ORVLET_DATA_BASE_DIR: home, ORVLET_DESKTOP_HOME_DIR: home }, 128 * GIB);
    const entry = fits.find((item) => item.id === "Ling-3.0-tiny");
    assert.ok(entry);
    assert.equal(entry.estimate.level, "fits");
    // 6 MLA layers * 16 heads * (192 + 128) * 2 bytes/val = 61,440 B/tok * 8,192 assumed context = 503,316,480 B.
    assert.equal(entry.estimate.kvCacheBytes, 61_440 * 8192);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
