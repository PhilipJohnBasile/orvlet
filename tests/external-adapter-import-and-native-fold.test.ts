// Phase 1 external PEFT / GGUF LoRA import, validation, and native `orvlet-engine lora-merge` fold
// (specs/train-and-export.md, specs/studio.md). Run:
//   pnpm exec tsx --test tests/external-adapter-import-and-native-fold.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  adapterFormatSummary,
  adapterRecordSchema,
  buildNativeLoraMergeArgs,
  parseGgufLoRAHeader,
  parsePeftAdapterConfig,
  selectFuseExecutionMode,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { importExternalAdapter, inspectExternalAdapter } from "../packages/desktop/src/main/training/externalAdapterImport.ts";
import { listAdapters } from "../packages/desktop/src/main/training/trainingAdapters.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import { resolveStudioJobActivationTarget } from "../packages/ui/src/lib/studioJobActivation.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-ext-adapter-test-"));
after(() => rm(root, { recursive: true, force: true }));

/** Builds a minimal valid safetensors file with real header length, JSON metadata, and tensor bytes. */
function buildSafetensors(tensors: Record<string, { dtype: string; shape: number[]; bytes: Buffer }>): Buffer {
  const headerObj: Record<string, { dtype: string; shape: number[]; data_offsets: [number, number] }> = {};
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const [name, tensor] of Object.entries(tensors)) {
    headerObj[name] = { dtype: tensor.dtype, shape: tensor.shape, data_offsets: [offset, offset + tensor.bytes.length] };
    chunks.push(tensor.bytes);
    offset += tensor.bytes.length;
  }
  const headerBytes = Buffer.from(JSON.stringify(headerObj), "utf8");
  const lenPrefix = Buffer.alloc(8);
  lenPrefix.writeBigUInt64LE(BigInt(headerBytes.length), 0);
  return Buffer.concat([lenPrefix, headerBytes, ...chunks]);
}

/** Builds a real GGUF v3 binary header with string / float32 / uint32 KV entries. */
function buildGgufBinary(options: {
  version?: number;
  tensorCount?: number;
  metadata?: readonly ({ key: string; type: "string"; value: string } | { key: string; type: "float32"; value: number } | { key: string; type: "uint32"; value: number })[];
}): Buffer {
  const parts: Buffer[] = [];
  const head = Buffer.alloc(24);
  head.write("GGUF", 0, "ascii");
  head.writeUInt32LE(options.version ?? 3, 4);
  head.writeBigUInt64LE(BigInt(options.tensorCount ?? 4), 8);
  const meta = options.metadata ?? [];
  head.writeBigUInt64LE(BigInt(meta.length), 16);
  parts.push(head);

  const writeStr = (text: string) => {
    const raw = Buffer.from(text, "utf8");
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(raw.length), 0);
    parts.push(len, raw);
  };

  for (const entry of meta) {
    writeStr(entry.key);
    const typeBuf = Buffer.alloc(4);
    if (entry.type === "string") {
      typeBuf.writeUInt32LE(8, 0);
      parts.push(typeBuf);
      writeStr(entry.value);
    } else if (entry.type === "float32") {
      typeBuf.writeUInt32LE(6, 0);
      const val = Buffer.alloc(4);
      val.writeFloatLE(entry.value, 0);
      parts.push(typeBuf, val);
    } else {
      typeBuf.writeUInt32LE(4, 0);
      const val = Buffer.alloc(4);
      val.writeUInt32LE(entry.value, 0);
      parts.push(typeBuf, val);
    }
  }
  return Buffer.concat(parts);
}

/** Writes a synthetic rank-96 PEFT super-adapter folder. */
async function createSyntheticPeftFolder(
  folder: string,
  extraConfig: Record<string, unknown> = {},
  weightFileName: "adapter_model.safetensors" | "adapters.safetensors" = "adapter_model.safetensors",
): Promise<{ weightBytes: Buffer; sha256: string }> {
  await mkdir(folder, { recursive: true });
  const config = {
    peft_type: "LORA",
    r: 96,
    lora_alpha: 192,
    lora_dropout: 0.05,
    target_modules: ["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
    base_model_name_or_path: "Qwen/Qwen3.8-27B",
    ...extraConfig,
  };
  await writeFile(join(folder, "adapter_config.json"), `${JSON.stringify(config, null, 2)}\n`);
  const payloadA = Buffer.alloc(96 * 4 * 2, 1);
  const payloadB = Buffer.alloc(4 * 96 * 2, 2);
  const weightBytes = buildSafetensors({
    "base_model.model.model.layers.0.self_attn.q_proj.lora_A.weight": { dtype: "BF16", shape: [96, 4], bytes: payloadA },
    "base_model.model.model.layers.0.self_attn.q_proj.lora_B.weight": { dtype: "BF16", shape: [4, 96], bytes: payloadB },
  });
  await writeFile(join(folder, weightFileName), weightBytes);
  // Stray extra file that MUST NOT be copied into Orvlet's Adapter Library.
  await writeFile(join(folder, "untrusted-extra.sh"), "#!/bin/sh\necho nope\n");
  return {
    weightBytes,
    sha256: createHash("sha256").update(weightBytes).digest("hex"),
  };
}

async function waitForJob(
  supervisor: ReturnType<typeof createTrainingSupervisor>,
  id: string,
  states: readonly string[],
  timeoutMs = 15_000,
): Promise<TrainingJob> {
  const started = Date.now();
  for (;;) {
    const res = await supervisor.handle({ op: "state" });
    const job = res.state?.jobs.find((item) => item.id === id);
    if (job && states.includes(job.state)) return job;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for job ${id} (last state: ${job?.state})`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("imports a synthetic rank-96 PEFT super-adapter folder, verifies SHA-256, metadata, 0600 record, and listAdapters", async () => {
  const sourceDir = join(root, "Qwen3.8-27B-super-adapter");
  const { sha256 } = await createSyntheticPeftFolder(sourceDir, {
    rank_pattern: { "model.layers.0.self_attn.q_proj": 96 },
    alpha_pattern: { "model.layers.0.self_attn.q_proj": 192 },
  });

  const inspected = await inspectExternalAdapter(sourceDir);
  assert.equal(inspected.ok, true, inspected.error);
  assert.equal(inspected.adapterFormat, "peft");
  assert.equal(inspected.rank, 96);
  assert.equal(inspected.loraAlpha, 192);
  assert.equal(inspected.weightFile, "adapter_model.safetensors");
  assert.equal(inspected.suggestedBaseModel, "Qwen/Qwen3.8-27B");
  assert.deepEqual(inspected.rankPattern, { "model.layers.0.self_attn.q_proj": 96 });
  assert.deepEqual(inspected.alphaPattern, { "model.layers.0.self_attn.q_proj": 192 });
  assert.equal(adapterFormatSummary(inspected), "PEFT LoRA · r=96 · α=192");

  const adaptersRoot = join(root, "adapters-peft");
  const imported = await importExternalAdapter({
    sourcePath: sourceDir,
    adaptersRoot,
    name: "Qwen3.8 27B Super Adapter",
    baseModel: "orvlet/qwen3.8-27b-4bit",
    now: () => 1_795_000_000_000,
  });

  assert.equal(imported.record.adapterFormat, "peft");
  assert.equal(imported.record.rank, 96);
  assert.equal(imported.record.loraAlpha, 192);
  assert.equal(imported.record.sourceKind, "imported");
  assert.equal(imported.record.weightFile, "adapter_model.safetensors");
  assert.equal(imported.record.adapterSHA256, sha256);
  assert.equal(imported.record.baseModel, "orvlet/qwen3.8-27b-4bit");
  assert.equal(imported.record.sourceBaseModel, "Qwen/Qwen3.8-27B");
  assert.deepEqual(imported.record.targetModules, ["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"]);

  // Only validated files were copied; stray files were excluded.
  const entries = (await readdir(imported.path)).sort();
  assert.deepEqual(entries, [".orvlet-adapter.json", "adapter_config.json", "adapter_model.safetensors"]);

  // .orvlet-adapter.json has mode 0o600 and parses against adapterRecordSchema.
  const recordStat = await stat(join(imported.path, ".orvlet-adapter.json"));
  assert.equal(recordStat.mode & 0o777, 0o600);
  const parsed = adapterRecordSchema.safeParse(JSON.parse(await readFile(join(imported.path, ".orvlet-adapter.json"), "utf8")));
  assert.equal(parsed.success, true);

  // listAdapters discovers the imported adapter cleanly.
  const listed = await listAdapters(adaptersRoot);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.record.id, imported.record.id);
  assert.equal(listed[0]!.record.rank, 96);
  assert.equal(listed[0]!.record.loraAlpha, 192);
});

test("rejects symlinks, path traversal, corrupt safetensors, and non-LoRA PEFT configs", async () => {
  const realDir = join(root, "real-peft");
  await createSyntheticPeftFolder(realDir);

  // Symlinked directory refused.
  const symDir = join(root, "symlink-peft");
  await symlink(realDir, symDir);
  const symDirRes = await inspectExternalAdapter(symDir);
  assert.equal(symDirRes.ok, false);
  assert.match(symDirRes.error ?? "", /symbolic link/iu);

  // Directory containing a symlinked weight file refused.
  const evilDir = join(root, "evil-peft-symlink-weight");
  await mkdir(evilDir, { recursive: true });
  await writeFile(join(evilDir, "adapter_config.json"), JSON.stringify({ peft_type: "LORA", r: 16, lora_alpha: 32 }));
  await symlink(join(realDir, "adapter_model.safetensors"), join(evilDir, "adapter_model.safetensors"));
  const evilWeightRes = await inspectExternalAdapter(evilDir);
  assert.equal(evilWeightRes.ok, false);
  assert.match(evilWeightRes.error ?? "", /symbolic link/iu);

  // Raw path traversal segments refused.
  const traversalRes = await inspectExternalAdapter(`${realDir}/../real-peft`);
  assert.equal(traversalRes.ok, false);
  assert.match(traversalRes.error ?? "", /\.\./u);

  // Corrupt safetensors weights refused.
  const corruptDir = join(root, "corrupt-safetensors");
  await mkdir(corruptDir, { recursive: true });
  await writeFile(join(corruptDir, "adapter_config.json"), JSON.stringify({ peft_type: "LORA", r: 16, lora_alpha: 32 }));
  await writeFile(join(corruptDir, "adapter_model.safetensors"), Buffer.from("not-valid-safetensors-bytes"));
  const corruptRes = await inspectExternalAdapter(corruptDir);
  assert.equal(corruptRes.ok, false);

  // Non-LoRA PEFT type refused by pure parser.
  const nonLora = parsePeftAdapterConfig({ peft_type: "PREFIX_TUNING", r: 16, lora_alpha: 32 }, "adapter_model.safetensors");
  assert.equal(nonLora.ok, false);
  assert.match(nonLora.error, /Only PEFT LoRA/u);
});

test("imports a synthetic .gguf LoRA file and rejects invalid non-GGUF or full-model GGUF files", async () => {
  const ggufPath = join(root, "Qwen3.8-27B-super-adapter.gguf");
  const ggufBytes = buildGgufBinary({
    version: 3,
    tensorCount: 12,
    metadata: [
      { key: "general.type", type: "string", value: "adapter" },
      { key: "adapter.type", type: "string", value: "lora" },
      { key: "general.architecture", type: "string", value: "qwen3" },
      { key: "general.name", type: "string", value: "Qwen3.8-27B Super Adapter GGUF" },
      { key: "adapter.lora.alpha", type: "float32", value: 192 },
    ],
  });
  await writeFile(ggufPath, ggufBytes);
  const expectedSha = createHash("sha256").update(ggufBytes).digest("hex");

  const inspected = await inspectExternalAdapter(ggufPath);
  assert.equal(inspected.ok, true, inspected.error);
  assert.equal(inspected.adapterFormat, "gguf");
  assert.equal(inspected.weightFile, "adapter.gguf");
  assert.equal(inspected.loraAlpha, 192);
  assert.equal(inspected.ggufArchitecture, "qwen3");
  assert.equal(inspected.ggufTensorCount, 12);
  assert.equal(adapterFormatSummary(inspected), "GGUF LoRA · α=192");

  const adaptersRoot = join(root, "adapters-gguf");
  const imported = await importExternalAdapter({
    sourcePath: ggufPath,
    adaptersRoot,
    baseModel: "orvlet/qwen3.8-27b-q4_k_m.gguf",
    now: () => 1_795_000_000_001,
  });
  assert.equal(imported.record.adapterFormat, "gguf");
  assert.equal(imported.record.weightFile, "adapter.gguf");
  assert.equal(imported.record.loraAlpha, 192);
  assert.equal(imported.record.adapterSHA256, expectedSha);
  assert.equal(imported.record.sourceKind, "imported");
  const listed = await listAdapters(adaptersRoot);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.record.adapterFormat, "gguf");

  // Invalid non-GGUF bytes rejected.
  const badMagicPath = join(root, "not-really.gguf");
  await writeFile(badMagicPath, Buffer.from("NOPE012345678901234567890123456789"));
  const badMagic = await inspectExternalAdapter(badMagicPath);
  assert.equal(badMagic.ok, false);
  assert.match(badMagic.error ?? "", /GGUF magic/u);

  // Full model GGUF (general.type = "model") rejected.
  const fullModelBytes = buildGgufBinary({
    version: 3,
    tensorCount: 100,
    metadata: [{ key: "general.type", type: "string", value: "model" }],
  });
  const fullModelParsed = parseGgufLoRAHeader(fullModelBytes);
  assert.equal(fullModelParsed.ok, false);
  assert.match(fullModelParsed.error, /not "adapter"/u);

  // Symlinked .gguf file rejected.
  const symGguf = join(root, "sym.gguf");
  await symlink(ggufPath, symGguf);
  const symRes = await inspectExternalAdapter(symGguf);
  assert.equal(symRes.ok, false);
  assert.match(symRes.error ?? "", /symbolic link/iu);
});

test("native lora-merge argument construction and zero-Python execution path gating", () => {
  assert.deepEqual(
    buildNativeLoraMergeArgs({ modelPath: "/models/qwen", adapterDirectory: "/adapters/sup", outputDirectory: "/models/out" }),
    ["lora-merge", "/models/qwen", "/adapters/sup", "/models/out", "--no-calibration"],
  );
  assert.deepEqual(
    buildNativeLoraMergeArgs({
      modelPath: "/models/qwen",
      adapterDirectory: "/adapters/sup",
      outputDirectory: "/models/out",
      calibrationPath: "/data/cal.txt",
      damp: 0.02,
    }),
    ["lora-merge", "/models/qwen", "/adapters/sup", "/models/out", "--damp", "0.02", "--calibration", "/data/cal.txt"],
  );

  // PEFT super-adapter folds natively with zero Python.
  assert.deepEqual(
    selectFuseExecutionMode({
      adapter: { adapterFormat: "peft", weightFile: "adapter_model.safetensors", sourceKind: "imported", hyperparameters: { fineTuneType: "lora" } },
      baseModelFormat: "mlx",
      baseModelQuantized: true,
      engineAvailable: true,
      pythonAvailable: false,
    }),
    { mode: "native" },
  );

  // Unquantized base model refused for native PEFT fold.
  const unquantized = selectFuseExecutionMode({
    adapter: { adapterFormat: "peft", weightFile: "adapter_model.safetensors", sourceKind: "imported", hyperparameters: { fineTuneType: "lora" } },
    baseModelFormat: "safetensors",
    baseModelQuantized: false,
    engineAvailable: true,
    pythonAvailable: false,
  });
  assert.equal(unquantized.mode, "refused");
  assert.match(unquantized.reason, /quantized/iu);

  // GGUF LoRA folds natively with zero Python on quantized MLX, and refuses Python or unquantized bases.
  assert.deepEqual(
    selectFuseExecutionMode({
      adapter: { adapterFormat: "gguf", weightFile: "adapter.gguf", sourceKind: "imported", hyperparameters: { fineTuneType: "lora" } },
      baseModelFormat: "mlx",
      baseModelQuantized: true,
      engineAvailable: true,
      pythonAvailable: false,
    }),
    { mode: "native" },
  );
  const ggufUnquantized = selectFuseExecutionMode({
    adapter: { adapterFormat: "gguf", weightFile: "adapter.gguf", sourceKind: "imported", hyperparameters: { fineTuneType: "lora" } },
    baseModelFormat: "safetensors",
    baseModelQuantized: false,
    engineAvailable: true,
    pythonAvailable: true,
  });
  assert.equal(ggufUnquantized.mode, "refused");
  assert.match(ggufUnquantized.reason, /quantized/iu);
  const ggufPython = selectFuseExecutionMode({
    adapter: { adapterFormat: "gguf", weightFile: "adapter.gguf", sourceKind: "imported", hyperparameters: { fineTuneType: "lora" } },
    baseModelFormat: "mlx",
    baseModelQuantized: true,
    requestedMode: "python",
    engineAvailable: true,
    pythonAvailable: true,
  });
  assert.equal(ggufPython.mode, "refused");
  assert.match(ggufPython.reason, /lora-merge/u);

  // Locally trained MLX adapter still routes to Python fuse.
  assert.deepEqual(
    selectFuseExecutionMode({
      adapter: { hyperparameters: { fineTuneType: "lora" } },
      baseModelFormat: "mlx",
      baseModelQuantized: true,
      engineAvailable: true,
      pythonAvailable: true,
    }),
    { mode: "python" },
  );
  const mlNoPy = selectFuseExecutionMode({
    adapter: { hyperparameters: { fineTuneType: "lora" } },
    baseModelFormat: "mlx",
    baseModelQuantized: true,
    engineAvailable: true,
    pythonAvailable: false,
  });
  assert.equal(mlNoPy.mode, "refused");
  assert.equal(mlNoPy.needsPython, true);
});

test("supervisor imports a rank-96 PEFT super-adapter and runs native orvlet-engine lora-merge with ZERO Python configured", async () => {
  const dataRoot = join(root, "sup-native", "data");
  const modelDir = join(root, "sup-native", "qwen3-4bit");
  await mkdir(modelDir, { recursive: true });
  await writeFile(
    join(modelDir, "config.json"),
    JSON.stringify({ model_type: "qwen3", hidden_size: 1024, num_hidden_layers: 28, quantization: { bits: 4, group_size: 64 } }),
  );
  await writeFile(join(modelDir, "model.safetensors"), buildSafetensors({ "model.embed.weight": { dtype: "F16", shape: [2, 2], bytes: Buffer.alloc(8) } }));

  const argsLog = join(root, "sup-native", "engine-args.jsonl");
  const fakeEngine = join(root, "sup-native", "fake-orvlet-engine");
  await writeFile(
    fakeEngine,
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + "\\n");
if (args[0] !== "lora-merge") {
  process.stderr.write("[orvlet-engine] unexpected subcommand " + args[0] + "\\n");
  process.exit(2);
}
const outDir = args[3];
if (outDir.endsWith("fail-case")) {
  process.stderr.write("[orvlet-engine] Per-module rank_pattern is not supported.\\n");
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: false });
fs.writeFileSync(path.join(outDir, "config.json"), JSON.stringify({ model_type: "qwen3", quantization: { bits: 4, group_size: 64 } }));
fs.writeFileSync(path.join(outDir, "model.safetensors"), "folded-weights");
process.stdout.write(JSON.stringify({ object: "orvlet.lora-merge", foldedModules: 196, changedCodes: 42000, adapterRank: 96 }) + "\\n");
`,
  );
  await chmod(fakeEngine, 0o755);

  const peftSource = join(root, "sup-native", "super-adapter-src");
  await createSyntheticPeftFolder(peftSource);

  const models: OrvletEngineModel[] = [
    {
      id: "mlx-community/Qwen3.8-27B-4bit",
      name: "Qwen3.8 27B 4-bit",
      source: "huggingface",
      format: "mlx",
      path: modelDir,
      sizeBytes: 15_000_000_000,
      kind: "chat",
      readiness: "",
      quantization: "4bit",
    },
  ];

  const supervisor = createTrainingSupervisor({
    dataRoot,
    workerScript: join(root, "sup-native", "unused-worker.py"),
    converterScript: undefined,
    engineExecutable: fakeEngine,
    env: process.env,
    logger: { info: () => {}, warn: () => {} },
    models: async () => models,
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 64 * 1024 ** 3,
    pythonCandidates: [],
    sampleAvailableMemory: async () => 60,
  });

  try {
    // Confirm NO Python add-on is configured.
    const initialState = (await supervisor.handle({ op: "state" })).state!;
    assert.equal(initialState.addon.python, undefined);
    assert.equal(initialState.engineAvailable, true);

    // 1. Inspect via supervisor IPC.
    const inspected = await supervisor.handle({ op: "inspectExternalAdapter", path: peftSource });
    assert.equal(inspected.ok, true, inspected.error);
    assert.equal(inspected.adapterInspection?.ok, true);
    assert.equal(inspected.adapterInspection?.rank, 96);
    assert.equal(inspected.adapterInspection?.loraAlpha, 192);

    // 2. Import via supervisor IPC.
    const imported = await supervisor.handle({
      op: "importExternalAdapter",
      path: peftSource,
      name: "Qwen3.8 Super",
      baseModel: "mlx-community/Qwen3.8-27B-4bit",
    });
    assert.equal(imported.ok, true, imported.error);
    const adapterId = imported.importedAdapter!.record.id;
    assert.equal(imported.state!.adapters.some((a) => a.record.id === adapterId), true);

    // 3. Native fuse WITHOUT Python add-on (--no-calibration default).
    const fuseRes = await supervisor.handle({ op: "fuse", adapterId, name: "Qwen3.8 Super Folded" });
    assert.equal(fuseRes.ok, true, fuseRes.error);
    const completed = await waitForJob(supervisor, fuseRes.jobId!, ["completed", "failed"]);
    assert.equal(completed.state, "completed", completed.detail);

    const outDir = join(dataRoot, "models", "Qwen3.8-Super-Folded");
    assert.equal(completed.outputPath, outDir);
    const derived = JSON.parse(await readFile(join(outDir, ".orvlet-model.json"), "utf8"));
    assert.deepEqual(derived.derivedFrom, {
      baseModel: "mlx-community/Qwen3.8-27B-4bit",
      adapter: adapterId,
      foldMode: "native-lora-merge",
    });
    assert.ok((await stat(join(outDir, ".orvlet-lineage.json"))).isFile());

    // 4. Verify Studio 1-click "Use it" resolves the folded MLX model cleanly.
    const foldedEngineModel: OrvletEngineModel = {
      id: "orvlet/Qwen3.8-Super-Folded",
      name: "Qwen3.8-Super-Folded",
      source: "orvlet",
      format: "mlx",
      path: outDir,
      sizeBytes: 15_000_000_000,
      kind: "chat",
      readiness: "",
      quantization: "4bit",
    };
    const activation = resolveStudioJobActivationTarget(completed, { adapters: imported.state!.adapters }, [...models, foldedEngineModel]);
    assert.equal(activation.kind, "model");
    if (activation.kind === "model") assert.equal(activation.model.id, "orvlet/Qwen3.8-Super-Folded");

    // 5. Native fuse WITH calibration file.
    const calFile = join(root, "sup-native", "calibration.txt");
    await writeFile(calFile, "Calibration prompt one.\n\nCalibration prompt two.\n");
    const calFuse = await supervisor.handle({
      op: "fuse",
      adapterId,
      name: "Qwen3.8 Super Calibrated",
      calibrationPath: calFile,
    });
    assert.equal(calFuse.ok, true, calFuse.error);
    const calDone = await waitForJob(supervisor, calFuse.jobId!, ["completed", "failed"]);
    assert.equal(calDone.state, "completed", calDone.detail);

    // 6. Verify exact argv invoked on fake `orvlet-engine`.
    const recordedCalls = (await readFile(argsLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    assert.deepEqual(recordedCalls[0], [
      "lora-merge",
      modelDir,
      imported.importedAdapter!.path,
      outDir,
      "--no-calibration",
    ]);
    assert.deepEqual(recordedCalls[1], [
      "lora-merge",
      modelDir,
      imported.importedAdapter!.path,
      join(dataRoot, "models", "Qwen3.8-Super-Calibrated"),
      "--calibration",
      calFile,
    ]);

    // 7. Engine failure surfaces exact `[orvlet-engine]` diagnostic message.
    const failRes = await supervisor.handle({ op: "fuse", adapterId, name: "fail-case" });
    assert.equal(failRes.ok, true, failRes.error);
    const failed = await waitForJob(supervisor, failRes.jobId!, ["completed", "failed"]);
    assert.equal(failed.state, "failed");
    assert.match(failed.detail ?? "", /Per-module rank_pattern is not supported/u);
  } finally {
    await supervisor.dispose();
  }
});
