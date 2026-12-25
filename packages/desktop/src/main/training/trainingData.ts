import { readBoundedDatasetFile } from "./datasetDecode.js";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DATASET_MAX_BYTES,
  splitTrainingDataset,
  trainingModelShape,
  validateTrainingDataset,
  type DatasetValidation,
  type TrainingModelShape,
} from "@orvlet/shared/train-and-export";

/** Reads, validates and hashes a dataset file (specs/train-and-export.md, "Datasets"). */
export async function readTrainingDataset(
  path: string,
): Promise<{ validation: DatasetValidation; sha256: string; bytes: number; content: string }> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`${path} is not a file.`);
  if (info.size > DATASET_MAX_BYTES) {
    throw new Error(`The dataset is ${Math.round(info.size / 1024 / 1024)} MB; at most ${DATASET_MAX_BYTES / 1024 / 1024} MB is supported.`);
  }
  const buffer = await readBoundedDatasetFile(path);
  const content = buffer.toString("utf8");
  return {
    validation: validateTrainingDataset(content),
    sha256: createHash("sha256").update(buffer).digest("hex"),
    bytes: buffer.length,
    content,
  };
}

/** Writes `train.jsonl` and, when there are enough examples, `valid.jsonl` into `directory`. */
export async function writeTrainingSplit(
  directory: string,
  content: string,
  batchSize: number,
  sha256: string,
): Promise<{ train: number; valid: number }> {
  const lines = content.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line)).filter((line) => line.trim());
  const split = splitTrainingDataset(lines.length, batchSize, sha256);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const write = (name: string, indexes: readonly number[]) =>
    writeFile(join(directory, name), indexes.map((index) => lines[index]).join("\n") + "\n", { mode: 0o600 });
  await write("train.jsonl", split.train);
  if (split.valid.length > 0) await write("valid.jsonl", split.valid);
  return { train: split.train.length, valid: split.valid.length };
}

/** The base model's shape for the memory estimate, from its folder's `config.json` and weights. */
export async function readTrainingModelShape(folder: string): Promise<TrainingModelShape | undefined> {
  try {
    const config = JSON.parse(await readFile(join(folder, "config.json"), "utf8")) as unknown;
    let weights = 0;
    const dtypeBytes = new Map<string, number>();
    for (const name of await readdir(folder)) {
      if (!name.endsWith(".safetensors")) continue;
      weights += (await stat(join(folder, name))).size;
      for (const [dtype, bytes] of await safetensorsDtypeBytes(join(folder, name))) dtypeBytes.set(dtype, (dtypeBytes.get(dtype) ?? 0) + bytes);
    }
    const shape = trainingModelShape(config, weights);
    const dominant = [...dtypeBytes].sort((a, b) => b[1] - a[1])[0]?.[0];
    const weightDtype = dominant === "F16" ? "float16" : dominant === "BF16" ? "bfloat16" : dominant === "F32" ? "float32" : undefined;
    // The files' own dtype wins over `torch_dtype`, which conversions often leave at the source model's value.
    return shape && weightDtype
      ? { ...shape, weightDtype, weightBytesPerParameter: weightDtype === "float32" ? 4 : 2 }
      : shape;
  } catch {
    return undefined;
  }
}

/** Bytes per safetensors dtype tag, read from the file's JSON header only (nothing else is read). */
export async function safetensorsDtypeBytes(path: string): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    const length = Buffer.alloc(8);
    await handle.read(length, 0, 8, 0);
    const headerBytes = Number(length.readBigUInt64LE(0));
    if (!Number.isSafeInteger(headerBytes) || headerBytes <= 0 || headerBytes > 64 * 1024 * 1024) return totals;
    const header = Buffer.alloc(headerBytes);
    await handle.read(header, 0, headerBytes, 8);
    const parsed = JSON.parse(header.toString("utf8")) as Record<string, { dtype?: unknown; data_offsets?: unknown }>;
    for (const [name, entry] of Object.entries(parsed)) {
      if (name === "__metadata__" || typeof entry.dtype !== "string" || !Array.isArray(entry.data_offsets)) continue;
      const [start, end] = entry.data_offsets as [number, number];
      if (typeof start === "number" && typeof end === "number" && end >= start) totals.set(entry.dtype, (totals.get(entry.dtype) ?? 0) + (end - start));
    }
  } catch {
    // An unreadable header leaves the dtype unknown; the config's torch_dtype still applies.
  } finally {
    await handle?.close();
  }
  return totals;
}

/** Total size of the regular files directly in a folder (an adapter's size). */
export async function folderBytes(folder: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile()) total += (await stat(join(folder, entry.name)).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

export async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}
