// Row 1423 (v300 cases): component hashes, output-head hashing from safetensors, greedy output
// comparison, architecture support and GGUF eligibility (specs/training-evaluation-v153-row1423.md).
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { trainingEvaluationReportSchema } from "../packages/shared/src/train-and-export/index.ts";
import {
  artifactSupport,
  assertTrainableArchitecture,
  compareGreedyOutputs,
  ggufTextArchitectures,
  hashModelComponents,
} from "../packages/desktop/src/main/training/trainingArtifactComponents.ts";

/** A minimal, valid safetensors file (little-endian header length, JSON header, raw bytes). */
async function writeSafetensors(path: string, tensors: Record<string, { dtype: string; shape: number[]; bytes: Buffer }>) {
  let offset = 0;
  const header: Record<string, unknown> = { __metadata__: { format: "mlx" } };
  const chunks: Buffer[] = [];
  for (const [name, tensor] of Object.entries(tensors)) {
    header[name] = { dtype: tensor.dtype, shape: tensor.shape, data_offsets: [offset, offset + tensor.bytes.length] };
    offset += tensor.bytes.length;
    chunks.push(tensor.bytes);
  }
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(json.length));
  await writeFile(path, Buffer.concat([length, json, ...chunks]));
}

const tensor = (fill: number, size = 16) => ({ dtype: "F16", shape: [size / 2], bytes: Buffer.alloc(size, fill) });

async function model(root: string, options: { head?: boolean; attention?: number; embeddings?: number; tokenizer?: string } = {}) {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "config.json"), JSON.stringify({ model_type: "qwen3", architectures: ["Qwen3ForCausalLM"], tie_word_embeddings: !options.head }));
  await writeFile(join(root, "tokenizer.json"), options.tokenizer ?? "{\"model\":{}}");
  await writeFile(join(root, "tokenizer_config.json"), "{}");
  await writeFile(join(root, "generation_config.json"), JSON.stringify({ temperature: 0.6, top_p: 0.95 }));
  await writeSafetensors(join(root, "model.safetensors"), {
    "model.embed_tokens.weight": tensor(options.embeddings ?? 1),
    "model.layers.0.self_attn.q_proj.weight": tensor(options.attention ?? 2),
    ...(options.head ? { "lm_head.weight": tensor(3), "lm_head.scales": tensor(4, 4) } : {}),
  });
}

test("component hashes bind config, tokenizer, processor, generation and the tied output head", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1423-components-"));
  try {
    await model(join(root, "base"));
    await model(join(root, "fused"), { attention: 9 });
    const base = await hashModelComponents(join(root, "base"));
    const fused = await hashModelComponents(join(root, "fused"));
    assert.deepEqual(base.tokenizer.files, ["tokenizer.json", "tokenizer_config.json"]);
    assert.equal(base.processor.sha256, null);
    assert.match(base.processor.reason ?? "", /no processor files/u);
    assert.equal(base.generation.temperature, 0.6);
    assert.deepEqual(base.head.tensors, ["model.embed_tokens.weight"]);
    assert.equal(base.head.tied, true);
    assert.equal(fused.head.sha256, base.head.sha256, "a fused attention change leaves the tied head unchanged");
    assert.equal(fused.tokenizer.sha256, base.tokenizer.sha256);

    await model(join(root, "changed-embeddings"), { embeddings: 7 });
    assert.notEqual((await hashModelComponents(join(root, "changed-embeddings"))).head.sha256, base.head.sha256);
    await model(join(root, "changed-tokenizer"), { tokenizer: "{\"model\":{\"x\":1}}" });
    assert.notEqual((await hashModelComponents(join(root, "changed-tokenizer"))).tokenizer.sha256, base.tokenizer.sha256);

    await model(join(root, "untied"), { head: true });
    const untied = await hashModelComponents(join(root, "untied"));
    assert.deepEqual(untied.head.tensors, ["lm_head.scales", "lm_head.weight"]);
    assert.equal(untied.head.tied, false);

    await writeFile(join(root, "base", "preprocessor_config.json"), "{}");
    assert.deepEqual((await hashModelComponents(join(root, "base"))).processor.files, ["preprocessor_config.json"]);

    await symlink(join(root, "base", "tokenizer.json"), join(root, "fused", "vocab.json"));
    await assert.rejects(hashModelComponents(join(root, "fused")), /not a regular file/u);

    await writeFile(join(root, "untied", "model.safetensors"), "not safetensors");
    assert.match((await hashModelComponents(join(root, "untied"))).head.reason ?? "", /could not be read/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("greedy comparison keeps counts and first differing positions only", () => {
  assert.deepEqual(compareGreedyOutputs([[1, 2, 3], [4], [5, 6]], [[1, 2, 3], [4, 9], [5]], 32), {
    status: "measured",
    comparedPrompts: 3,
    identicalPrompts: 1,
    maxNewTokens: 32,
    temperature: 0,
    divergences: [{ prompt: 1, position: 1 }, { prompt: 2, position: 1 }],
  });
  assert.equal(compareGreedyOutputs([[1]], [[1], [2]], 32).status, "missing");
  assert.equal(compareGreedyOutputs([], [], 32).status, "missing");
});

test("architecture support, inference-only refusal and GGUF eligibility come from local files", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1423-support-"));
  try {
    await model(join(root, "base"));
    const converter = join(root, "gguf-converter", "convert_hf_to_gguf.py");
    await mkdir(join(root, "gguf-converter", "conversion"), { recursive: true });
    await writeFile(converter, "# converter\n");
    await writeFile(
      join(root, "gguf-converter", "conversion", "__init__.py"),
      'TEXT_MODEL_MAP: dict[str, str] = {\n    "LlamaForCausalLM": "llama",\n    "Qwen3ForCausalLM": "qwen",\n}\n\nMMPROJ_MODEL_MAP: dict[str, str] = {\n    "Qwen2VLForConditionalGeneration": "qwenvl",\n}\n',
    );
    assert.deepEqual([...(await ggufTextArchitectures(converter))!].sort(), ["LlamaForCausalLM", "Qwen3ForCausalLM"]);
    assert.equal(await ggufTextArchitectures(undefined), undefined);

    const assessment = { mlxLmArchitectures: ["llama", "qwen3"], packages: { "mlx-lm": "0.31.3" } };
    assert.deepEqual(await artifactSupport({ baseModelPath: join(root, "base"), assessment, converterScript: converter }), {
      modelType: "qwen3",
      architecture: "Qwen3ForCausalLM",
      training: "supported",
      trainingRuntime: "mlx-lm 0.31.3",
      inference: "model-library",
      ggufConversion: "eligible",
    });
    await writeFile(join(root, "base", "config.json"), JSON.stringify({ model_type: "qwen2_vl", architectures: ["Qwen2VLForConditionalGeneration"] }));
    const vision = await artifactSupport({ baseModelPath: join(root, "base"), assessment, converterScript: converter });
    assert.equal(vision.training, "unsupported");
    assert.equal(vision.ggufConversion, "ineligible", "a vision projector registration is not a text-model conversion");
    assert.equal((await artifactSupport({ baseModelPath: join(root, "base") })).training, "unknown");

    const full = { python: "3.14.8", executable: "/p", training: { ok: true }, ggufConversion: { ok: true }, packages: { "mlx-lm": "0.31.3" }, mlxLmArchitectures: ["qwen3"] };
    await assert.rejects(
      assertTrainableArchitecture({ name: "Vision", path: join(root, "base") }, full),
      /Vision uses the qwen2_vl architecture, which mlx-lm 0\.31\.3 in the Python add-on cannot train\. It stays available for inference only\./u,
    );
    await assertTrainableArchitecture({ name: "Vision", path: join(root, "base") }, { ...full, mlxLmArchitectures: undefined });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("report schema accepts the additive fields and rejects inconsistent equivalence counts", () => {
  const base = {
    format: "orvlet.training-evaluation",
    version: 1,
    id: "12345678-1234-4234-9234-123456789abc",
    createdAt: 1,
    trainingJobId: "adapter-1",
    trainingDatasetSHA256: "a".repeat(64),
    method: "sft",
    metric: { name: "sft-token-negative-log-likelihood", label: "Token negative log-likelihood", unit: "nats/token" },
    evaluation: {
      split: "validation", splitSHA256: "b".repeat(64), splitRows: 4, evaluatedRows: 4, evaluatedRowsSHA256: "c".repeat(64), seed: null,
      settings: { maxSequenceLength: 128, batchSize: 1, validationBatches: -1, dpoBeta: null, grpoGroupSize: null, grpoTemperature: null },
      reason: null,
    },
    artifacts: {
      baseModel: { id: "orvlet/base", sha256: "d".repeat(64), reason: null },
      adapter: { id: "adapter-1", sha256: "e".repeat(64), reason: null },
      fusedModel: { id: "fused", sha256: "f".repeat(64), reason: null },
    },
    measurements: {
      baseModel: { status: "measured", value: 1 },
      trainedAdapter: { status: "measured", value: 1 },
      reloadedFusedModel: { status: "measured", value: 1 },
    },
    evidenceVerified: true,
  };
  assert.equal(trainingEvaluationReportSchema.safeParse(base).success, true, "reports without the new fields stay valid");
  const equivalence = { status: "measured", comparedPrompts: 2, identicalPrompts: 1, maxNewTokens: 32, temperature: 0, divergences: [{ prompt: 0, position: 3 }] };
  assert.equal(trainingEvaluationReportSchema.safeParse({ ...base, outputEquivalence: equivalence }).success, true);
  assert.equal(trainingEvaluationReportSchema.safeParse({ ...base, outputEquivalence: { ...equivalence, identicalPrompts: 2 } }).success, false);
  assert.equal(trainingEvaluationReportSchema.safeParse({ ...base, outputEquivalence: { ...equivalence, temperature: 0.7 } }).success, false);
  assert.equal(trainingEvaluationReportSchema.safeParse({ ...base, outputEquivalence: { ...equivalence, divergences: [{ prompt: 5, position: 3 }] } }).success, false);
});
