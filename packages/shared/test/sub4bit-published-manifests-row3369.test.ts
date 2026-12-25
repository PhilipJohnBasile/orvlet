// Run with: pnpm exec tsx --test packages/shared/test/sub4bit-published-manifests-row3369.test.ts
// Row 3369: admission of the manifest shapes Osaurus (JANGHT repack) and oMLX (oQh) publish
// (specs/council-r3-wave-a3-codecs-spec-arbitrator-and-lora.md, "Published manifests").
import assert from "node:assert/strict";
import test from "node:test";
import { admitErnie, planOqhBundle } from "../src/wave-a3/chatv2p3-and-sub4bit-manifests.js";

const geometry = {
  model_type: "ernie5_5_moe",
  num_hidden_layers: 43,
  first_k_dense_replace: 1,
  hybrid_mla_attention: "mqa_dsa",
  sliding_window: 128,
  index_topk: 2048,
  index_head_dim: 128,
  o_groups: 8,
  o_lora_rank: 1024,
  enable_hyper_connections: true,
  hc_mult: 4,
  hc_sinkhorn_iters: 20,
  max_position_embeddings: 1048576,
  moe_latent_size: 2048,
  moe_split_feature_routing: true,
  n_routed_experts: 512,
  n_shared_experts: 1,
  num_experts_per_tok: 10,
  scoring_func: "sigmoid",
  routed_scaling_factor: 3.0,
  routed_scaling_factor_learnable: true,
  hidden_act: "situ",
  activation_situ_beta: 4.0,
  activation_situ_linear_beta: 25.0,
  compress_ratios: Array.from({ length: 43 }, (_, i) => (i > 0 && i % 7 === 0 ? -2 : 128)),
};
// The fields a JANGHT repack's config.json carries in place of `quantization_config`.
const repack = {
  ...geometry,
  jangt: { code: "v2_halfbits", rotation: "hadamard128-signs", state_bits: 12, version: 1, outlier_columns: {} },
  quantization: {
    "model.layers.1.mlp.switch_mlp.down_proj": { kbits: 2, mode: "jangt" },
    "model.layers.1.mlp.switch_mlp.gate_proj": { bits: 2, mode: "jangtq2", rotation: "hadamard32" },
  },
};

test("a JANGHT repack passes geometry admission without the direct quantization descriptor", () => {
  assert.deepEqual(admitErnie(repack), { context: 1048576, dspark: false, quantization: "jangt-repack" });
  assert.throws(() => admitErnie({ ...repack, jangt: { ...repack.jangt, code: "v1" } }), /Unsupported trellis code/u);
  assert.throws(() => admitErnie({ ...repack, quantization: {} }), /Missing repack quantization map/u);
  assert.throws(() => admitErnie({ ...repack, n_routed_experts: 256 }), /Invalid n_routed_experts/u);
  // Neither descriptor: still refused.
  assert.throws(() => admitErnie(geometry));
});

const expert = (layer: number, name: string) => `language_model.model.layers.${layer}.mlp.switch_mlp.${name}_proj`;
const oqh = {
  model_type: "qwen4_exp",
  quantization: {
    group_size: 64,
    bits: 3,
    mode: "affine",
    "language_model.model.layers.0.self_attn.q_proj": { bits: 8, group_size: 64, mode: "affine" },
  },
  omlx_oqh: {
    version: 1,
    tensors: {
      [expert(0, "down")]: { bits: 4, block: 128 },
      [expert(0, "up")]: { bits: 4, block: 256 },
      [expert(0, "gate")]: { bits: 3, block: 256 },
      [expert(1, "down")]: { bits: 3, block: 256 },
    },
  },
};
const inventory = { targetShardBytes: [600, 400], sidecarBytes: 0, workspaceBytes: 10, kvBytes: 5 };

test("an oQh config is planned from its declared expert bits and the shard inventory", () => {
  const plan = planOqhBundle(oqh, inventory);
  assert.equal(plan.tensors, 4);
  assert.deepEqual(plan.tensorsByBits, { "3": 2, "4": 2 });
  assert.equal(plan.meanExpertBits, 3.5);
  assert.equal(plan.weightBytes, 1000);
  assert.equal(plan.residentBytes, 1015);
  assert.equal(plan.bpw, null, "bits per weight need the caller's parameter count");
  assert.deepEqual(plan.warnings, ["Coding token agreement requires qualification."]);
  assert.equal(planOqhBundle(oqh, { ...inventory, parameters: 2000 }).bpw, 4);
  const heavy = planOqhBundle({ ...oqh, omlx_oqh: { version: 1, tensors: { [expert(0, "down")]: { bits: 2, block: 64 } } } }, inventory);
  assert.equal(heavy.warnings.length, 2, "a sub-3-bit expert mean adds the terminal disclosure");
  assert.equal(planOqhBundle(oqh, { ...inventory, workspaceBytes: 128_000_000_000 }).fits, false);
});

test("malformed oQh declarations fail closed", () => {
  const withTensors = (tensors: Record<string, unknown>) => ({ ...oqh, omlx_oqh: { version: 1, tensors } });
  assert.throws(() => planOqhBundle({ ...oqh, omlx_oqh: { ...oqh.omlx_oqh, version: 2 } }, inventory), /Unsupported oQh version/u);
  assert.throws(() => planOqhBundle(withTensors({}), inventory), /Missing oQh tensors/u);
  assert.throws(() => planOqhBundle(withTensors({ [expert(0, "down")]: { bits: 5, block: 128 } }), inventory), /Unsupported oQh bits/u);
  assert.throws(() => planOqhBundle(withTensors({ [expert(0, "down")]: { bits: 3, block: 100 } }), inventory), /Unsupported oQh block/u);
  assert.throws(() => planOqhBundle(withTensors({ "language_model.model.layers.0.self_attn.q_proj": { bits: 3, block: 128 } }), inventory),
    /routed-expert projections/u);
  const twice = { ...oqh, quantization: { ...oqh.quantization, [expert(0, "down")]: { bits: 4, group_size: 64, mode: "affine" } } };
  assert.throws(() => planOqhBundle(twice, inventory), /Projection quantized twice/u);
  assert.throws(() => planOqhBundle(oqh, { ...inventory, targetShardBytes: [] }), /Missing shard inventory/u);
  assert.throws(() => planOqhBundle({ ...oqh, omlx_oqh: undefined }, inventory));
});
