// Opening real local weight files for the Weight-Space Programming workspace (row 3016). Reads are
// bounded: a file above the cap is refused, a sample is a window (never a claim about every weight),
// and the config/tokenizer are read only when they sit beside the weights.

import { createHash } from "node:crypto";
import { access, readFile, stat } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import {
  parseSafetensorsIndex,
  readWeightValue,
  shapeElements,
  WeightSpaceFormatError,
  weightDtypeBytes,
  type SafetensorsIndex,
  type TensorSample,
  type WeightDtype,
  type WeightFileView,
  type WeightModelConfig,
} from "@orvlet/shared/weight-space";
import { visitSafetensors } from "@orvlet/services/weight-space/safetensorsCheckpoint";
import { readNpz, type NpzTensor } from "./weightSpaceNpz.js";

const MAX_FILE_BYTES = 2 * 1024 ** 3;
const MAX_INSPECT_TENSORS = 400;

export interface WeightTensorRef {
  name: string;
  dtype: WeightDtype;
  shape: number[];
  elements: number;
  /** The tensor's own little-endian bytes; writing through a DataView changes the loaded file. */
  data: Uint8Array;
}

export interface LoadedWeightFile {
  path: string;
  format: "safetensors" | "npz";
  bytes: Uint8Array;
  refs: Map<string, WeightTensorRef>;
  parameterCount: number;
  metadata: Record<string, string>;
  model: WeightModelConfig;
  forwardable: boolean;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readModelConfig(directory: string): Promise<WeightModelConfig> {
  try {
    const info = await stat(join(directory, "config.json"));
    if (info.size > 256 * 1024) return {};
    const parsed = JSON.parse(await readFile(join(directory, "config.json"), "utf8")) as Record<string, unknown>;
    const number = (key: string) => (typeof parsed[key] === "number" ? (parsed[key] as number) : undefined);
    const architectures = Array.isArray(parsed.architectures) ? parsed.architectures : [];
    const firstArchitecture = typeof architectures[0] === "string" ? architectures[0] : undefined;
    return {
      ...(firstArchitecture ? { architecture: firstArchitecture } : typeof parsed.model_type === "string" ? { architecture: parsed.model_type } : {}),
      ...(number("hidden_size") !== undefined ? { hiddenSize: number("hidden_size") } : {}),
      ...(number("num_hidden_layers") !== undefined ? { layers: number("num_hidden_layers") } : {}),
      ...(number("vocab_size") !== undefined ? { vocabSize: number("vocab_size") } : {}),
      ...(number("max_position_embeddings") !== undefined ? { contextLength: number("max_position_embeddings") } : {}),
      ...(typeof parsed.tie_word_embeddings === "boolean" ? { tieWordEmbeddings: parsed.tie_word_embeddings } : {}),
    };
  } catch {
    return {};
  }
}

function refsOfSafetensors(bytes: Uint8Array, index: SafetensorsIndex): Map<string, WeightTensorRef> {
  const refs = new Map<string, WeightTensorRef>();
  for (const entry of index.tensors.values()) {
    const start = index.dataStart + entry.dataStart;
    refs.set(entry.name, {
      name: entry.name,
      dtype: entry.dtype,
      shape: entry.shape,
      elements: shapeElements(entry.shape),
      data: bytes.subarray(start, start + entry.dataEnd - entry.dataStart),
    });
  }
  return refs;
}

function refsOfNpz(tensors: readonly NpzTensor[]): Map<string, WeightTensorRef> {
  const refs = new Map<string, WeightTensorRef>();
  for (const tensor of tensors) {
    refs.set(tensor.name, {
      name: tensor.name,
      dtype: tensor.dtype,
      shape: tensor.shape,
      elements: shapeElements(tensor.shape),
      data: tensor.data,
    });
  }
  return refs;
}

function isForwardable(format: "safetensors" | "npz", refs: { has(name: string): boolean }, model: WeightModelConfig, directory: string): Promise<boolean> | boolean {
  if (format !== "safetensors" || !/llama/iu.test(model.architecture ?? "")) return false;
  const required = ["model.embed_tokens.weight", "model.norm.weight", "model.layers.0.self_attn.q_proj.weight", "model.layers.0.mlp.down_proj.weight"];
  if (!required.every((name) => refs.has(name))) return false;
  return exists(join(directory, "tokenizer.json"));
}

export async function loadWeightFile(path: string): Promise<LoadedWeightFile> {
  const info = await stat(path);
  if (!info.isFile()) throw new WeightSpaceFormatError("Choose a .safetensors or .npz file.");
  if (info.size > MAX_FILE_BYTES) throw new WeightSpaceFormatError(`This file is larger than ${MAX_FILE_BYTES / 1024 ** 3} GB; the inspector refuses to load it into memory.`);
  const bytes = new Uint8Array(await readFile(path));
  const directory = dirname(path);
  const format = path.toLowerCase().endsWith(".npz") ? "npz" : "safetensors";
  const refs = format === "npz" ? refsOfNpz(readNpz(bytes)) : refsOfSafetensors(bytes, parseSafetensorsIndex(bytes));
  const metadata = format === "npz" ? {} : parseSafetensorsIndex(bytes).metadata;
  const model = await readModelConfig(directory);
  let parameterCount = 0;
  for (const ref of refs.values()) parameterCount += ref.elements;
  return {
    path,
    format,
    bytes,
    refs,
    parameterCount,
    metadata,
    model,
    forwardable: await isForwardable(format, refs, model, directory),
  };
}

function sampleRef(ref: WeightTensorRef, maxRows = 3, maxColumns = 10): TensorSample {
  const columns = (ref.shape.length === 1 ? ref.shape[0] : ref.shape[ref.shape.length - 1]) ?? 0;
  const rows = ref.shape.length === 1 ? 1 : shapeElements(ref.shape.slice(0, -1));
  const view = new DataView(ref.data.buffer, ref.data.byteOffset, ref.data.byteLength);
  const size = weightDtypeBytes(ref.dtype);
  const sampleRows = [];
  for (let row = 0; row < Math.min(rows, maxRows); row += 1) {
    const values: number[] = [];
    for (let column = 0; column < Math.min(columns, maxColumns); column += 1) {
      values.push(readWeightValue(view, (row * columns + column) * size, ref.dtype));
    }
    sampleRows.push({ row, values });
  }
  const stride = Math.max(1, Math.floor(ref.elements / 4096));
  let count = 0;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let absSum = 0;
  for (let at = 0; at < ref.elements; at += stride) {
    const value = readWeightValue(view, at * size, ref.dtype);
    if (!Number.isFinite(value)) continue;
    count += 1;
    sum += value;
    absSum += Math.abs(value);
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return {
    rows,
    columns,
    sampleRows,
    stats: { min: count ? min : 0, max: count ? max : 0, mean: count ? sum / count : 0, absMean: count ? absSum / count : 0, sampled: count },
    sampled: true,
  };
}

export async function inspectWeightFile(path: string): Promise<WeightFileView> {
  if (path.toLowerCase().endsWith(".safetensors")) {
    const tensors: WeightFileView["tensors"] = [];
    const names = new Set<string>();
    const dtypes = new Map<WeightDtype, { tensors: number; elements: number }>();
    let parameterCount = 0;
    const source = await visitSafetensors(path, async (entry, sample) => {
      const elements = shapeElements(entry.shape);
      names.add(entry.name);
      parameterCount += elements;
      const dtype = dtypes.get(entry.dtype) ?? { tensors: 0, elements: 0 };
      dtype.tensors++;
      dtype.elements += elements;
      dtypes.set(entry.dtype, dtype);
      if (tensors.length >= MAX_INSPECT_TENSORS) return;
      const window = await sample(8, 128);
      const finite = window.flat().filter(Number.isFinite);
      const count = finite.length;
      tensors.push({
        name: entry.name, shape: entry.shape, dtype: entry.dtype, elements, bytes: entry.dataEnd - entry.dataStart,
        rows: shapeElements(entry.shape.slice(0, -1)), columns: entry.shape.at(-1)!, sampled: true,
        sampleRows: window.slice(0, 3).map((row, i) => ({ row: i, values: row.slice(0, 10) })),
        stats: { min: count ? Math.min(...finite) : 0, max: count ? Math.max(...finite) : 0,
          mean: finite.reduce((n, value) => n + value, 0) / (count || 1),
          absMean: finite.reduce((n, value) => n + Math.abs(value), 0) / (count || 1), sampled: count },
      });
    });
    const directory = dirname(path);
    const model = await readModelConfig(directory);
    return {
      path, fileName: basename(path), directory, format: "safetensors", bytes: source.bytes, updatedAt: new Date(source.mtimeMs).toISOString(),
      sha256: source.sha256, tensorCount: names.size, parameterCount, tensors, omittedTensors: names.size - tensors.length,
      metadata: source.metadata, model, forwardable: await isForwardable("safetensors", names, model, directory),
      dtypes: [...dtypes].map(([dtype, counts]) => ({ dtype, ...counts })),
    };
  }
  const loaded = await loadWeightFile(path);
  const info = await stat(path);
  const sha256 = createHash("sha256").update(loaded.bytes).digest("hex");
  const dtypes = new Map<WeightDtype, { tensors: number; elements: number }>();
  for (const ref of loaded.refs.values()) {
    const row = dtypes.get(ref.dtype) ?? { tensors: 0, elements: 0 };
    row.tensors += 1;
    row.elements += ref.elements;
    dtypes.set(ref.dtype, row);
  }
  const all = [...loaded.refs.values()];
  const tensors = all.slice(0, MAX_INSPECT_TENSORS).map((ref) => ({
    name: ref.name,
    dtype: ref.dtype,
    shape: ref.shape,
    elements: ref.elements,
    bytes: ref.data.byteLength,
    ...sampleRef(ref),
  }));
  return {
    path,
    fileName: basename(path),
    directory: dirname(path),
    format: loaded.format,
    bytes: info.size,
    updatedAt: info.mtime.toISOString(),
    sha256,
    tensorCount: all.length,
    parameterCount: loaded.parameterCount,
    dtypes: [...dtypes.entries()].map(([dtype, row]) => ({ dtype, ...row })),
    tensors,
    omittedTensors: Math.max(0, all.length - MAX_INSPECT_TENSORS),
    metadata: loaded.metadata,
    model: loaded.model,
    forwardable: loaded.forwardable,
  };
}

/** A tensor ref from a loaded file, with a readable error instead of an undefined lookup. */
export function tensorRef(loaded: LoadedWeightFile, name: string): WeightTensorRef {
  const ref = loaded.refs.get(name);
  if (!ref) throw new WeightSpaceFormatError(`Tensor ${name} is not in this file.`);
  return ref;
}
