import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import {
  adapterIdSchema,
  adapterRecordSchema,
  hasPathTraversal,
  parseGgufLoRAHeader,
  parsePeftAdapterConfig,
  suggestExternalAdapterName,
  trainingHyperparametersSchema,
  trainingOutputNameSchema,
  type AdapterRecord,
  type ExternalAdapterInspection,
  type TrainingAdapterView,
} from "@orvlet/shared/train-and-export";
import { folderBytes } from "./trainingData.js";

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_SAFETENSORS_HEADER_BYTES = 64 * 1024 * 1024;
const MAX_GGUF_HEADER_BYTES = 4 * 1024 * 1024;
const PEFT_WEIGHT_CANDIDATES = ["adapter_model.safetensors", "adapters.safetensors"] as const;
const EMPTY_DATASET_SHA256 = "0".repeat(64);
const STREAM_CHUNK_BYTES = 1024 * 1024;

/** Rejects non-absolute paths, path traversal (`..`), and symbolic links on the target path. */
async function lstatSafePath(sourcePath: string) {
  if (!sourcePath.startsWith("/") || hasPathTraversal(sourcePath)) {
    throw new Error("Choose an absolute local path without '..' traversal segments.");
  }
  const info = await lstat(sourcePath).catch(() => undefined);
  if (!info) throw new Error(`Path does not exist: ${sourcePath}`);
  if (info.isSymbolicLink()) throw new Error("Symbolic links are not accepted when importing an adapter.");
  return info;
}

/** Opens a regular file without following symbolic links and confirms it is a regular file. */
async function openRegularNoFollow(filePath: string) {
  const info = await lstat(filePath).catch(() => undefined);
  if (!info) throw new Error(`Missing required file: ${basename(filePath)}`);
  if (info.isSymbolicLink()) throw new Error(`Refused symbolic link: ${basename(filePath)}`);
  if (!info.isFile()) throw new Error(`Expected a regular file: ${basename(filePath)}`);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(filePath, flags);
  try {
    const fdInfo = await handle.stat();
    if (!fdInfo.isFile()) throw new Error(`Expected a regular file: ${basename(filePath)}`);
    return { handle, stat: fdInfo };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** Reads at most `maxBytes` from a regular file (no symlinks). */
async function readBoundedFile(filePath: string, maxBytes: number): Promise<{ readonly data: Buffer; readonly totalSize: number }> {
  const { handle, stat } = await openRegularNoFollow(filePath);
  try {
    const toRead = Math.min(stat.size, maxBytes);
    const buffer = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buffer, offset, toRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { data: buffer.subarray(0, offset), totalSize: stat.size };
  } finally {
    await handle.close();
  }
}

/** Validates a safetensors binary header without reading tensor payloads into memory. */
async function validateSafetensorsHeader(filePath: string): Promise<{ readonly tensorCount: number; readonly sizeBytes: number }> {
  const { handle, stat } = await openRegularNoFollow(filePath);
  try {
    if (stat.size < 10) throw new Error(`${basename(filePath)} is too small to be a valid safetensors file.`);
    const prefix = Buffer.alloc(8);
    const first = await handle.read(prefix, 0, 8, 0);
    if (first.bytesRead < 8) throw new Error(`${basename(filePath)} has an incomplete safetensors header.`);
    const headerBig = prefix.readBigUInt64LE(0);
    if (headerBig < 2n || headerBig > BigInt(MAX_SAFETENSORS_HEADER_BYTES)) {
      throw new Error(`${basename(filePath)} has an invalid or oversized safetensors header.`);
    }
    const headerBytes = Number(headerBig);
    if (8 + headerBytes > stat.size) {
      throw new Error(`${basename(filePath)} declares a header larger than the file.`);
    }
    const headerBuffer = Buffer.allocUnsafe(headerBytes);
    let offset = 0;
    while (offset < headerBytes) {
      const { bytesRead } = await handle.read(headerBuffer, offset, headerBytes - offset, 8 + offset);
      if (bytesRead === 0) throw new Error(`${basename(filePath)} ended while reading its safetensors header.`);
      offset += bytesRead;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(headerBuffer.toString("utf8"));
    } catch {
      throw new Error(`${basename(filePath)} does not contain a valid JSON safetensors header.`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${basename(filePath)} has a malformed safetensors header.`);
    }
    const payloadBytes = stat.size - 8 - headerBytes;
    const entries = Object.entries(parsed as Record<string, unknown>).filter(([key]) => key !== "__metadata__");
    if (entries.length === 0) throw new Error(`${basename(filePath)} contains no tensors.`);
    for (const [name, meta] of entries) {
      if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
        throw new Error(`${basename(filePath)} has malformed metadata for tensor "${name.slice(0, 64)}".`);
      }
      const entry = meta as { shape?: unknown; data_offsets?: unknown };
      if (!Array.isArray(entry.shape) || !Array.isArray(entry.data_offsets) || entry.data_offsets.length !== 2) {
        throw new Error(`${basename(filePath)} has invalid shape/offsets for tensor "${name.slice(0, 64)}".`);
      }
      const [start, end] = entry.data_offsets as [unknown, unknown];
      if (typeof start !== "number" || typeof end !== "number" || start < 0 || end < start || end > payloadBytes) {
        throw new Error(`${basename(filePath)} has out-of-bounds offsets for tensor "${name.slice(0, 64)}".`);
      }
    }
    return { tensorCount: entries.length, sizeBytes: stat.size };
  } finally {
    await handle.close();
  }
}

/**
 * Streams a validated regular file into `destinationPath` while computing its SHA-256 digest.
 * Avoids buffering multi-GB super-adapters in memory and guards against mid-copy file mutation.
 */
async function streamCopyAndHash(
  sourcePath: string,
  destinationPath: string,
  mode = 0o600,
): Promise<{ readonly sha256: string; readonly bytes: number }> {
  const { handle: src, stat: before } = await openRegularNoFollow(sourcePath);
  const dst = await open(destinationPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  let total = 0;
  try {
    let position = 0;
    for (;;) {
      const { bytesRead } = await src.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      const slice = buffer.subarray(0, bytesRead);
      hash.update(slice);
      let written = 0;
      while (written < bytesRead) {
        const result = await dst.write(slice, written, bytesRead - written, total + written);
        written += result.bytesWritten;
      }
      position += bytesRead;
      total += bytesRead;
    }
    const after = await src.stat();
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new Error(`${basename(sourcePath)} changed while it was being imported.`);
    }
    return { sha256: hash.digest("hex"), bytes: total };
  } finally {
    await dst.close().catch(() => undefined);
    await src.close().catch(() => undefined);
  }
}

function assertContained(parentDir: string, fileName: string): string {
  const target = resolve(parentDir, fileName);
  const rel = relative(resolve(parentDir), target);
  if (!rel || rel.startsWith("..") || rel.includes("/") || rel.includes("\\")) {
    throw new Error(`Unsafe file path inside adapter folder: ${fileName}`);
  }
  return target;
}

/**
 * Inspects a user-picked local PEFT LoRA folder (`adapter_config.json` + `adapter_model.safetensors`
 * or `adapters.safetensors`) or standalone `.gguf` LoRA file without modifying disk.
 */
export async function inspectExternalAdapter(sourcePath: string): Promise<ExternalAdapterInspection> {
  try {
    const info = await lstatSafePath(sourcePath);

    if (info.isDirectory()) {
      const configPath = assertContained(sourcePath, "adapter_config.json");
      const configInfo = await lstat(configPath).catch(() => undefined);
      if (!configInfo) {
        return { ok: false, sourcePath, error: "This folder has no adapter_config.json. Choose a PEFT or MLX LoRA adapter folder." };
      }
      if (configInfo.isSymbolicLink() || !configInfo.isFile()) {
        return { ok: false, sourcePath, error: "adapter_config.json must be a regular file (symbolic links are refused)." };
      }
      if (configInfo.size > MAX_CONFIG_BYTES) {
        return { ok: false, sourcePath, error: "adapter_config.json exceeds the 1 MiB metadata limit." };
      }

      let weightFile: (typeof PEFT_WEIGHT_CANDIDATES)[number] | undefined;
      let weightPath: string | undefined;
      for (const candidate of PEFT_WEIGHT_CANDIDATES) {
        const candidatePath = assertContained(sourcePath, candidate);
        const candidateInfo = await lstat(candidatePath).catch(() => undefined);
        if (!candidateInfo) continue;
        if (candidateInfo.isSymbolicLink() || !candidateInfo.isFile()) {
          return { ok: false, sourcePath, error: `${candidate} must be a regular file (symbolic links are refused).` };
        }
        weightFile = candidate;
        weightPath = candidatePath;
        break;
      }
      if (!weightFile || !weightPath) {
        return {
          ok: false,
          sourcePath,
          error: "This folder has no adapter_model.safetensors or adapters.safetensors weight file.",
        };
      }

      const configRaw = await readBoundedFile(configPath, MAX_CONFIG_BYTES);
      let configJson: unknown;
      try {
        configJson = JSON.parse(configRaw.data.toString("utf8"));
      } catch {
        return { ok: false, sourcePath, error: "adapter_config.json is not valid JSON." };
      }
      const parsed = parsePeftAdapterConfig(configJson, weightFile);
      if (!parsed.ok) return { ok: false, sourcePath, error: parsed.error };

      const weights = await validateSafetensorsHeader(weightPath);
      const suggestedName = suggestExternalAdapterName(basename(sourcePath));
      return {
        ok: true,
        sourcePath,
        adapterFormat: parsed.adapterFormat,
        weightFile,
        suggestedName,
        ...(parsed.baseModel ? { suggestedBaseModel: parsed.baseModel } : {}),
        rank: parsed.rank,
        loraAlpha: parsed.loraAlpha,
        ...(parsed.targetModules ? { targetModules: parsed.targetModules } : {}),
        ...(parsed.rankPattern ? { rankPattern: parsed.rankPattern } : {}),
        ...(parsed.alphaPattern ? { alphaPattern: parsed.alphaPattern } : {}),
        ...(parsed.useRslora ? { useRslora: true } : {}),
        ...(parsed.fineTuneType === "dora" ? { useDora: true } : {}),
        sizeBytes: configInfo.size + weights.sizeBytes,
        sourceKind: "imported",
        ...(parsed.warnings.length > 0 ? { warnings: parsed.warnings } : {}),
      };
    }

    if (info.isFile()) {
      if (!/\.gguf$/iu.test(sourcePath)) {
        return { ok: false, sourcePath, error: "Choose a PEFT LoRA folder or a standalone .gguf LoRA file." };
      }
      const header = await readBoundedFile(sourcePath, MAX_GGUF_HEADER_BYTES);
      const parsed = parseGgufLoRAHeader(header.data, header.totalSize);
      if (!parsed.ok) return { ok: false, sourcePath, error: parsed.error };
      const suggestedName = suggestExternalAdapterName(parsed.suggestedName || basename(sourcePath));
      return {
        ok: true,
        sourcePath,
        adapterFormat: "gguf",
        weightFile: "adapter.gguf",
        suggestedName,
        ...(parsed.suggestedBaseModel ? { suggestedBaseModel: parsed.suggestedBaseModel } : {}),
        ...(parsed.rank !== undefined ? { rank: parsed.rank } : {}),
        ...(parsed.loraAlpha !== undefined ? { loraAlpha: parsed.loraAlpha } : {}),
        ...(parsed.architecture ? { ggufArchitecture: parsed.architecture } : {}),
        ggufTensorCount: parsed.tensorCount,
        sizeBytes: info.size,
        sourceKind: "imported",
        ...(parsed.warnings.length > 0 ? { warnings: parsed.warnings } : {}),
      };
    }

    return { ok: false, sourcePath, error: "Choose a PEFT LoRA folder or a standalone .gguf LoRA file." };
  } catch (error) {
    return { ok: false, sourcePath, error: error instanceof Error ? error.message : String(error) };
  }
}

async function allocateAdapterId(adaptersRoot: string, name: string): Promise<string> {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 50);
  const base = slug || "adapter";
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `${base}-${randomBytes(3).toString("hex")}`;
    const valid = adapterIdSchema.safeParse(candidate);
    if (!valid.success) continue;
    const exists = await lstat(join(adaptersRoot, candidate)).then(() => true, () => false);
    if (!exists) return candidate;
  }
  throw new Error("Could not allocate a unique adapter folder id.");
}

export interface ImportExternalAdapterInput {
  readonly sourcePath: string;
  readonly adaptersRoot: string;
  readonly name?: string;
  readonly baseModel?: string;
  readonly sourceKind?: "imported" | "super-adapter";
  readonly now?: () => number;
}

/**
 * Safely imports a validated local PEFT LoRA folder or standalone `.gguf` LoRA file into
 * `{dataRoot}/adapters/<safe-id>`, copying only validated files, computing real SHA-256, and writing
 * `.orvlet-adapter.json` (`mode: 0o600`).
 */
export async function importExternalAdapter(input: ImportExternalAdapterInput): Promise<TrainingAdapterView> {
  const inspection = await inspectExternalAdapter(input.sourcePath);
  if (!inspection.ok || !inspection.adapterFormat || !inspection.weightFile) {
    throw new Error(inspection.error ?? "The selected path is not a supported LoRA adapter.");
  }

  const rawName = (input.name?.trim() || inspection.suggestedName || "imported-adapter").slice(0, 80);
  const checkedName = trainingOutputNameSchema.safeParse(rawName);
  if (!checkedName.success) {
    throw new Error(checkedName.error.issues[0]?.message ?? "Enter a valid adapter name.");
  }
  const name = checkedName.data;

  const baseModel = (input.baseModel?.trim() || inspection.suggestedBaseModel || "").trim();
  if (!baseModel) {
    throw new Error("Choose a compatible base model for this adapter.");
  }

  await mkdir(input.adaptersRoot, { recursive: true, mode: 0o700 });
  const adapterId = await allocateAdapterId(input.adaptersRoot, name);
  const finalDirectory = join(input.adaptersRoot, adapterId);
  const staging = join(input.adaptersRoot, `.import-${randomUUID()}`);

  try {
    await mkdir(staging, { mode: 0o700 });
    let adapterSHA256: string;
    let dropout = 0;
    let numLayers = -1;
    let fineTuneType: "lora" | "dora" = inspection.useDora ? "dora" : "lora";

    if (inspection.adapterFormat === "gguf") {
      const copied = await streamCopyAndHash(input.sourcePath, join(staging, inspection.weightFile), 0o600);
      adapterSHA256 = copied.sha256;
    } else {
      const configPath = assertContained(input.sourcePath, "adapter_config.json");
      const weightPath = assertContained(input.sourcePath, inspection.weightFile);
      const configRaw = await readBoundedFile(configPath, MAX_CONFIG_BYTES);
      const parsed = parsePeftAdapterConfig(JSON.parse(configRaw.data.toString("utf8")), inspection.weightFile);
      if (!parsed.ok) throw new Error(parsed.error);
      dropout = parsed.dropout;
      numLayers = parsed.numLayers;
      fineTuneType = parsed.fineTuneType;

      await streamCopyAndHash(configPath, join(staging, "adapter_config.json"), 0o600);
      const copiedWeights = await streamCopyAndHash(weightPath, join(staging, inspection.weightFile), 0o600);
      adapterSHA256 = copiedWeights.sha256;
    }

    const effectiveRank = inspection.rank ?? 8;
    const effectiveAlpha = inspection.loraAlpha ?? effectiveRank;
    const computedScale = inspection.useRslora ? effectiveAlpha / Math.sqrt(effectiveRank) : effectiveAlpha / effectiveRank;
    const hyperparameters = trainingHyperparametersSchema.parse({
      fineTuneType,
      iterations: 1,
      batchSize: 1,
      learningRate: 1e-4,
      numLayers,
      rank: Math.min(256, Math.max(1, effectiveRank)),
      scale: Math.max(1e-6, Math.min(1000, computedScale)),
      dropout,
      maxSequenceLength: 2048,
      stepsPerEval: 1,
      validationBatches: 0,
      saveEvery: 1,
      gradientCheckpointing: false,
      maskPrompt: false,
      seed: 0,
    });

    const record: AdapterRecord = adapterRecordSchema.parse({
      format: "orvlet.adapter",
      version: 1,
      id: adapterId,
      name,
      baseModel,
      datasetName: inspection.adapterFormat === "gguf" ? "External GGUF LoRA import" : "External PEFT LoRA import",
      datasetSHA256: EMPTY_DATASET_SHA256,
      trainExamples: 0,
      validExamples: 0,
      hyperparameters,
      iterations: 0,
      finalTrainLoss: null,
      finalValidLoss: null,
      peakMemoryBytes: null,
      trainedSeconds: null,
      tokensPerSecond: null,
      mlxLm: null,
      python: null,
      createdAt: (input.now ?? Date.now)(),
      adapterSHA256,
      adapterFormat: inspection.adapterFormat,
      ...(inspection.rank !== undefined ? { rank: inspection.rank } : {}),
      ...(inspection.loraAlpha !== undefined ? { loraAlpha: inspection.loraAlpha } : {}),
      ...(inspection.targetModules?.length ? { targetModules: [...inspection.targetModules] } : {}),
      sourceKind: input.sourceKind ?? "imported",
      weightFile: inspection.weightFile,
      ...(inspection.rankPattern ? { rankPattern: { ...inspection.rankPattern } } : {}),
      ...(inspection.alphaPattern ? { alphaPattern: { ...inspection.alphaPattern } } : {}),
      ...(inspection.useRslora ? { useRslora: true } : {}),
      ...(inspection.suggestedBaseModel && inspection.suggestedBaseModel !== baseModel
        ? { sourceBaseModel: inspection.suggestedBaseModel }
        : {}),
    });

    const recordText = `${JSON.stringify(record, null, 2)}\n`;
    const recordDst = await open(join(staging, ".orvlet-adapter.json"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      await recordDst.writeFile(recordText, "utf8");
    } finally {
      await recordDst.close();
    }

    await rename(staging, finalDirectory);
    return {
      record,
      path: finalDirectory,
      sizeBytes: await folderBytes(finalDirectory),
      evaluationReports: [],
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
