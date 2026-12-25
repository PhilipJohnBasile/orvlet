import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PythonAssessment, TrainingEvaluationModelComponents, TrainingEvaluationReport } from "@orvlet/shared/train-and-export";
import { hashRegularFile, readRegularFile } from "./trainingEvidenceFiles.js";

/**
 * Component hashes, architecture support and GGUF eligibility for row 1423's evaluation report
 * (specs/training-evaluation-v153-row1423.md, "Artifact components, output equivalence and
 * architecture support"). Everything here reads local files only.
 */

const TOKENIZER_FILES = [
  "added_tokens.json",
  "chat_template.jinja",
  "chat_template.json",
  "merges.txt",
  "special_tokens_map.json",
  "spiece.model",
  "tokenizer.json",
  "tokenizer.model",
  "tokenizer_config.json",
  "vocab.json",
  "vocab.txt",
] as const;
const PROCESSOR_FILES = ["preprocessor_config.json", "processor_config.json", "video_preprocessor_config.json"] as const;
const MAX_SAFETENSORS_HEADER = 100 * 1024 * 1024;

type Component = TrainingEvaluationModelComponents["config"];
type Head = TrainingEvaluationModelComponents["head"];
export type TrainingArtifactSupport = NonNullable<TrainingEvaluationReport["support"]>;

async function presentRegularFile(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined);
  if (!info) return false;
  if (info.isSymbolicLink() || !info.isFile()) throw new Error("A model component is not a regular file.");
  return true;
}

/** One hash over the sorted names, sizes and bytes of the group's files that exist. */
async function hashFileGroup(root: string, names: readonly string[], absent: string): Promise<Component> {
  const present: string[] = [];
  for (const name of [...names].sort()) if (await presentRegularFile(join(root, name))) present.push(name);
  if (!present.length) return { sha256: null, files: [], reason: absent };
  const hash = createHash("sha256");
  hash.update("orvlet-model-component-v1\0");
  for (const name of present) hash.update(`${name}\0${await hashRegularFile(join(root, name))}\0`);
  return { sha256: hash.digest("hex"), files: present, reason: null };
}

interface TensorEntry {
  readonly dtype: string;
  readonly shape: readonly number[];
  readonly data_offsets: readonly [number, number];
}

async function safetensorsFiles(root: string): Promise<string[]> {
  const index = join(root, "model.safetensors.index.json");
  if (await presentRegularFile(index)) {
    const parsed = JSON.parse((await readRegularFile(index)).toString("utf8")) as { weight_map?: Record<string, unknown> };
    const files = new Set(Object.values(parsed.weight_map ?? {}).filter((value): value is string => typeof value === "string"));
    if ([...files].some((file) => file.includes("/") || file.includes("\\") || file.startsWith("."))) {
      throw new Error("The weight index names a file outside the model folder.");
    }
    return [...files].sort();
  }
  return (await readdir(root)).filter((name) => name.endsWith(".safetensors")).sort();
}

/** Reads one safetensors header and hashes the named tensors' metadata and bytes. */
async function hashTensors(path: string, select: (name: string) => boolean): Promise<Array<{ name: string; hash: string }>> {
  if (!constants.O_NOFOLLOW) throw new Error("The filesystem cannot safely reject symbolic links.");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error("A weight file is not a regular file.");
    const lengthBytes = Buffer.alloc(8);
    await handle.read(lengthBytes, 0, 8, 0);
    const headerLength = Number(lengthBytes.readBigUInt64LE(0));
    if (!Number.isSafeInteger(headerLength) || headerLength <= 0 || headerLength > MAX_SAFETENSORS_HEADER || 8 + headerLength > before.size) {
      throw new Error("A weight file has an invalid safetensors header.");
    }
    const headerBytes = Buffer.alloc(headerLength);
    await handle.read(headerBytes, 0, headerLength, 8);
    const header = JSON.parse(headerBytes.toString("utf8")) as Record<string, TensorEntry | Record<string, string>>;
    const results: Array<{ name: string; hash: string }> = [];
    for (const name of Object.keys(header).filter((key) => key !== "__metadata__" && select(key)).sort()) {
      const entry = header[name] as TensorEntry;
      const [start, end] = entry.data_offsets;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || 8 + headerLength + end > before.size) {
        throw new Error("A tensor lies outside its weight file.");
      }
      const hash = createHash("sha256");
      hash.update(`${name}\0${entry.dtype}\0${entry.shape.join(",")}\0`);
      const chunk = Buffer.alloc(Math.min(8 * 1024 * 1024, Math.max(1, end - start)));
      for (let offset = start; offset < end; ) {
        const length = Math.min(chunk.length, end - offset);
        const { bytesRead } = await handle.read(chunk, 0, length, 8 + headerLength + offset);
        if (bytesRead !== length) throw new Error("A weight file ended early.");
        hash.update(chunk.subarray(0, length));
        offset += length;
      }
      results.push({ name, hash: hash.digest("hex") });
    }
    const after = await handle.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) {
      throw new Error("A weight file changed while it was being hashed.");
    }
    return results;
  } finally {
    await handle.close();
  }
}

const HEAD = /(^|\.)lm_head\.(weight|scales|biases)$/u;
const EMBEDDINGS = /(^|\.)embed_tokens\.(weight|scales|biases)$/u;

/** The output projection: `lm_head.*`, or the tied `embed_tokens.*` when the model has no head. */
async function hashHead(root: string): Promise<Head> {
  const files = await safetensorsFiles(root);
  if (!files.length) return { sha256: null, tensors: [], tied: false, reason: "The model has no safetensors weights." };
  for (const [pattern, tied] of [[HEAD, false], [EMBEDDINGS, true]] as const) {
    const found: Array<{ name: string; hash: string }> = [];
    for (const file of files) found.push(...(await hashTensors(join(root, file), (name) => pattern.test(name))));
    if (!found.length) continue;
    if (found.length > 16) return { sha256: null, tensors: [], tied, reason: "The model has more output-projection tensors than a report records." };
    found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const hash = createHash("sha256");
    hash.update("orvlet-output-head-v1\0");
    for (const item of found) hash.update(`${item.name}\0${item.hash}\0`);
    return { sha256: hash.digest("hex"), tensors: found.map((item) => item.name), tied, reason: null };
  }
  return { sha256: null, tensors: [], tied: false, reason: "No output-projection or tied embedding tensors were found." };
}

async function generationTemperature(root: string): Promise<number | null> {
  try {
    const value = (JSON.parse((await readRegularFile(join(root, "generation_config.json"))).toString("utf8")) as { temperature?: unknown }).temperature;
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** Hashes the behavior-deciding parts of one MLX model folder. */
export async function hashModelComponents(root: string): Promise<TrainingEvaluationModelComponents> {
  const generation = await hashFileGroup(root, ["generation_config.json"], "The model has no generation_config.json.");
  return {
    config: await hashFileGroup(root, ["config.json"], "The model has no config.json."),
    tokenizer: await hashFileGroup(root, TOKENIZER_FILES, "The model has no tokenizer files."),
    processor: await hashFileGroup(root, PROCESSOR_FILES, "The model has no processor files."),
    generation: { ...generation, temperature: generation.sha256 ? await generationTemperature(root) : null },
    head: await hashHead(root).catch(() => ({
      sha256: null,
      tensors: [],
      tied: false,
      reason: "The output head could not be read from the safetensors weights.",
    })),
  };
}

export async function hashAdapterConfig(adapterDirectory: string): Promise<Component> {
  return hashFileGroup(adapterDirectory, ["adapter_config.json"], "The adapter has no adapter_config.json.");
}

/** `model_type` and `architectures[0]` from a model's config.json. */
export async function readModelArchitecture(root: string): Promise<{ modelType: string | null; architecture: string | null }> {
  try {
    const config = JSON.parse(await readFile(join(root, "config.json"), "utf8")) as { model_type?: unknown; architectures?: unknown };
    const modelType = typeof config.model_type === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(config.model_type) ? config.model_type : null;
    const first = Array.isArray(config.architectures) ? config.architectures[0] : undefined;
    const architecture = typeof first === "string" && /^[A-Za-z0-9_.-]{1,128}$/u.test(first) ? first : null;
    return { modelType, architecture };
  } catch {
    return { modelType: null, architecture: null };
  }
}

export function trainingArchitectureSupport(
  modelType: string | null,
  assessment: Pick<PythonAssessment, "mlxLmArchitectures"> | undefined,
): TrainingArtifactSupport["training"] {
  const known = assessment?.mlxLmArchitectures;
  if (!known) return "unknown";
  return modelType && known.includes(modelType) ? "supported" : "unsupported";
}

/**
 * Refuses a base model whose architecture the add-on's mlx-lm cannot load, before any process
 * starts. A probe without the architecture list keeps the existing behavior.
 */
export async function assertTrainableArchitecture(
  model: { name: string; path: string },
  assessment: PythonAssessment | undefined,
): Promise<void> {
  const { modelType } = await readModelArchitecture(model.path);
  if (trainingArchitectureSupport(modelType, assessment) !== "unsupported") return;
  const runtime = assessment?.packages["mlx-lm"] ? `mlx-lm ${assessment.packages["mlx-lm"]}` : "mlx-lm";
  throw new Error(
    `${model.name} uses the ${modelType ?? "unknown"} architecture, which ${runtime} in the Python add-on cannot train. ` +
      "It stays available for inference only.",
  );
}

/** Text-model architectures llama.cpp's bundled converter registers (no Python, no import). */
export async function ggufTextArchitectures(converterScript: string | undefined): Promise<ReadonlySet<string> | undefined> {
  if (!converterScript) return undefined;
  try {
    const source = await readFile(join(dirname(converterScript), "conversion", "__init__.py"), "utf8");
    const block = /TEXT_MODEL_MAP[^=]*=\s*\{([\s\S]*?)\n\}/u.exec(source)?.[1];
    if (!block) return undefined;
    const names = new Set([...block.matchAll(/^\s*"([A-Za-z0-9_]+)"\s*:/gmu)].map((match) => match[1]!));
    return names.size ? names : undefined;
  } catch {
    return undefined;
  }
}

export async function artifactSupport(input: {
  baseModelPath: string;
  assessment?: Pick<PythonAssessment, "mlxLmArchitectures" | "packages">;
  converterScript?: string;
}): Promise<TrainingArtifactSupport> {
  const { modelType, architecture } = await readModelArchitecture(input.baseModelPath);
  const gguf = await ggufTextArchitectures(input.converterScript);
  const mlxLm = input.assessment?.packages["mlx-lm"];
  return {
    modelType,
    architecture,
    training: trainingArchitectureSupport(modelType, input.assessment),
    trainingRuntime: mlxLm ? `mlx-lm ${mlxLm}`.slice(0, 64) : null,
    inference: "model-library",
    ggufConversion: !gguf ? "unknown" : architecture && gguf.has(architecture) ? "eligible" : "ineligible",
  };
}

/** Main's comparison of the worker's greedy token IDs; only counts and positions are kept. */
export function compareGreedyOutputs(
  adapter: readonly (readonly number[])[],
  fused: readonly (readonly number[])[],
  maxNewTokens: number,
): NonNullable<TrainingEvaluationReport["outputEquivalence"]> {
  if (!adapter.length || adapter.length !== fused.length || adapter.length > 4) {
    return { status: "missing", reason: "The worker returned a different number of greedy outputs per model." };
  }
  const divergences: Array<{ prompt: number; position: number }> = [];
  adapter.forEach((left, prompt) => {
    const right = fused[prompt]!;
    let position = 0;
    while (position < left.length && position < right.length && left[position] === right[position]) position += 1;
    if (position !== left.length || position !== right.length) divergences.push({ prompt, position });
  });
  return {
    status: "measured",
    comparedPrompts: adapter.length,
    identicalPrompts: adapter.length - divergences.length,
    maxNewTokens,
    temperature: 0,
    divergences,
  };
}
