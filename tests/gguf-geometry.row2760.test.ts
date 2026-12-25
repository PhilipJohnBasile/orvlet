// Row 2760 (specs/model-run-plan.md): the GGUF header index reads dense and routed-expert bytes
// from tensor metadata only, computes sizes from the next tensor offset, and asks for more bytes
// when the prefix ends inside the header. Pure: no model file and no network.
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseGgufTensorIndex,
  summarizeGgufExpertGeometry,
} from "../packages/shared/src/gguf-geometry.ts";

function writer() {
  const bytes: number[] = [];
  const u32 = (value: number) => {
    const buffer = new DataView(new ArrayBuffer(4));
    buffer.setUint32(0, value, true);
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
    u32,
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

function sample(): { bytes: Uint8Array; fileSize: number } {
  const out = writer();
  out.u32(0x46554747);
  out.u32(3);
  out.u64(2);
  out.u64(1);
  out.text("general.alignment");
  out.u32(4);
  out.u32(32);
  out.tensor("blk.0.ffn_gate_exps.weight", [4, 8], 0);
  out.tensor("blk.0.attn_q.weight", [10], 100);
  const dataStart = Math.ceil(out.bytes.length / 32) * 32;
  return { bytes: Uint8Array.from(out.bytes), fileSize: dataStart + 150 };
}

test("dense and routed-expert bytes come from the tensor index, not from weights", () => {
  const { bytes, fileSize } = sample();
  const index = parseGgufTensorIndex(bytes, fileSize);
  assert.equal(index.complete, true);
  const geometry = summarizeGgufExpertGeometry([index]);
  assert.equal(geometry.denseBytes, 50);
  assert.equal(geometry.routedExpertBytes, 100);
  assert.equal(geometry.expertLayers, 1);
  assert.equal(geometry.largestLayerExpertBytes, 100);
});

test("a prefix that ends inside the header asks for more bytes", () => {
  const { bytes, fileSize } = sample();
  const partial = parseGgufTensorIndex(bytes.slice(0, 40), fileSize);
  assert.equal(partial.complete, false);
  assert.ok((partial.neededBytes ?? 0) > 40);
});

test("a non-GGUF file is refused instead of guessed", () => {
  assert.throws(() => parseGgufTensorIndex(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 8), /not a GGUF/u);
});

function cacheHeader(changes: Readonly<Record<string, number | readonly number[]>> = {}) {
  const out = writer(); const values = { "llama.block_count": 28, "llama.embedding_length": 1024,
    "llama.attention.head_count": 16, "llama.attention.head_count_kv": 8, "llama.attention.key_length": 128,
    "llama.attention.value_length": 128, "llama.context_length": 40960, ...changes };
  out.u32(0x46554747); out.u32(3); out.u64(0); out.u64(Object.keys(values).length + 1);
  out.text("general.architecture"); out.u32(8); out.text("llama");
  for (const [key, value] of Object.entries(values)) {
    out.text(key);
    if (Array.isArray(value)) { out.u32(9); out.u32(4); out.u64(value.length); for (const n of value) out.u32(n); }
    else { out.u32(4); out.u32(value as number); }
  }
  return parseGgufTensorIndex(Uint8Array.from(out.bytes), Math.ceil(out.bytes.length / 32) * 32);
}
test("header-only full-attention cache facts survive shard summary without acquiring weights", () => {
  const header = cacheHeader();
  assert.deepEqual(header.kvCache, { architecture: "llama", bytesPerToken: 114688, contextTokens: 40960 });
  assert.deepEqual(summarizeGgufExpertGeometry([header, { complete: true, dataStart: 0, tensors: [] }]).kvCache, header.kvCache);
  assert.equal(summarizeGgufExpertGeometry([header, { ...header, architecture: "other" }]).kvCache, null);
  assert.equal(summarizeGgufExpertGeometry([header, cacheHeader({ "llama.context_length": 8192 })]).kvCache, null);
  assert.equal(summarizeGgufExpertGeometry([header, cacheHeader({ "llama.block_count": 14, "llama.attention.head_count_kv": 16 })]).kvCache, null);
});
test("complex, malformed and array cache layouts remain unknown instead of becoming flat KV", () => {
  for (const changes of [{ "llama.attention.head_count_kv": [8, 0] }, { "llama.attention.sliding_window": 4096 },
    { "llama.attention.kv_lora_rank": 512 }, { "llama.ssm.state_size": 16 }, { "llama.nextn_predict_layers": 1 },
    { "llama.attention.key_length": [128] }, { "llama.attention.head_count_kv": 0 }]) {
    assert.equal(cacheHeader(changes).kvCache, null);
  }
});


test("the existing Mistral Large 4 one-latent-head cache contract is retained without admitting other MLA", async () => {
  const { declaredGgufKvCache } = await import("../packages/shared/src/gguf-kv-geometry.ts");
  const facts = { block_count: 72, embedding_length: 6144, context_length: 1048576,
    "attention.head_count": 64, "attention.head_count_kv": 1, "attention.key_length": 576,
    "attention.value_length": 512, "attention.kv_lora_rank": 512 };
  for (const architecture of ["mistral-large4", "mistral4", "deepseek2"]) {
    const metadata = Object.fromEntries(Object.entries(facts).map(([key, value]) => [architecture + "." + key, value]));
    const result = declaredGgufKvCache(architecture, metadata);
    if (architecture === "deepseek2") assert.equal(result, null);
    else assert.deepEqual(result, { architecture, bytesPerToken: 156672, contextTokens: 1048576 });
  }
});
