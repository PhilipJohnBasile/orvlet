// Safetensors reading for the Weight-Space Programming workspace (ledger row 3016). Pure over bytes:
// the same code runs in unit tests, Main and the Inspector, and never writes. A tensor sample is a
// window into the file, not a decoded copy of every weight; `sampled` says so on every result.

export const WEIGHT_DTYPES = ["F32", "F16", "BF16", "F64", "I64", "I32", "I16", "U8"] as const;
export type WeightDtype = (typeof WEIGHT_DTYPES)[number];

export function isWeightDtype(value: unknown): value is WeightDtype {
  return typeof value === "string" && (WEIGHT_DTYPES as readonly string[]).includes(value);
}

/** Bytes one element takes in the file; a truncated or unknown dtype is refused. */
export function weightDtypeBytes(dtype: WeightDtype): number {
  switch (dtype) {
    case "F32":
    case "I32":
      return 4;
    case "F16":
    case "BF16":
    case "I16":
      return 2;
    case "F64":
    case "I64":
      return 8;
    case "U8":
      return 1;
  }
}

export function isFloatDtype(dtype: WeightDtype): boolean {
  return dtype === "F32" || dtype === "F16" || dtype === "BF16" || dtype === "F64";
}

export function shapeElements(shape: readonly number[]): number {
  return shape.reduce((total, size) => total * size, 1);
}

export interface SafetensorsTensorEntry {
  name: string;
  dtype: WeightDtype;
  shape: number[];
  /** Relative to the first data byte, as the format specifies. */
  dataStart: number;
  dataEnd: number;
}

export interface SafetensorsIndex {
  metadata: Record<string, string>;
  headerBytes: number;
  dataStart: number;
  tensors: Map<string, SafetensorsTensorEntry>;
}

export class WeightSpaceFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WeightSpaceFormatError";
  }
}

export const MAX_HEADER_BYTES = 32 * 1024 * 1024;

/** Reads the 8-byte little-endian header length and the UTF-8 JSON header. */
export function parseSafetensorsIndex(bytes: Uint8Array): SafetensorsIndex {
  if (bytes.byteLength < 9) throw new WeightSpaceFormatError("The safetensors header is missing.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = Number(view.getBigUint64(0, true));
  if (!Number.isSafeInteger(headerLength) || headerLength <= 0 || headerLength > MAX_HEADER_BYTES) {
    throw new WeightSpaceFormatError("The safetensors header length is not plausible.");
  }
  if (8 + headerLength > bytes.byteLength) throw new WeightSpaceFormatError("The safetensors header is shorter than its declared length.");
  let header: unknown;
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength)));
  } catch {
    throw new WeightSpaceFormatError("The safetensors header is not JSON.");
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) throw new WeightSpaceFormatError("The safetensors header is not an object.");
  const record = header as Record<string, unknown>;
  const metadata: Record<string, string> = {};
  const rawMetadata = record.__metadata__;
  if (rawMetadata && typeof rawMetadata === "object" && !Array.isArray(rawMetadata)) {
    for (const [key, value] of Object.entries(rawMetadata as Record<string, unknown>)) {
      if (typeof value === "string") metadata[key] = value;
    }
  }
  const tensors = new Map<string, SafetensorsTensorEntry>();
  for (const [name, value] of Object.entries(record)) {
    if (name === "__metadata__") continue;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new WeightSpaceFormatError(`Tensor ${name} has no descriptor.`);
    const descriptor = value as Record<string, unknown>;
    if (!isWeightDtype(descriptor.dtype)) throw new WeightSpaceFormatError(`Tensor ${name} uses an unsupported dtype.`);
    if (!Array.isArray(descriptor.shape) || descriptor.shape.length === 0 || descriptor.shape.some((size) => !Number.isInteger(size) || Number(size) < 0)) {
      throw new WeightSpaceFormatError(`Tensor ${name} has an invalid shape.`);
    }
    const shape = descriptor.shape.map(Number);
    if (!Array.isArray(descriptor.data_offsets) || descriptor.data_offsets.length !== 2) throw new WeightSpaceFormatError(`Tensor ${name} has no data offsets.`);
    const dataStart = Number(descriptor.data_offsets[0]);
    const dataEnd = Number(descriptor.data_offsets[1]);
    const expected = shapeElements(shape) * weightDtypeBytes(descriptor.dtype);
    if (!Number.isInteger(dataStart) || !Number.isInteger(dataEnd) || dataStart < 0 || dataEnd < dataStart || dataEnd - dataStart !== expected) {
      throw new WeightSpaceFormatError(`Tensor ${name} data offsets do not match its shape.`);
    }
    tensors.set(name, { name, dtype: descriptor.dtype, shape, dataStart, dataEnd });
  }
  return { metadata, headerBytes: headerLength, dataStart: 8 + headerLength, tensors };
}

/** Half-precision bits to a JavaScript number (subnormals and infinities included). */
export function halfToNumber(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 0x1f) return fraction === 0 ? sign * Infinity : Number.NaN;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

/** bfloat16 bits to a number: the top 16 bits of an IEEE-754 float32. */
export function bfloat16ToNumber(bits: number): number {
  const scratch = new ArrayBuffer(4);
  const view = new DataView(scratch);
  view.setUint32(0, (bits & 0xffff) << 16, false);
  return view.getFloat32(0, false);
}

/** A float32 value as the nearest bfloat16 bit pattern (round to nearest even). */
export function numberToBfloat16(value: number): number {
  const scratch = new ArrayBuffer(4);
  const view = new DataView(scratch);
  view.setFloat32(0, value, false);
  const bits = view.getUint32(0, false);
  if (Number.isNaN(value)) return 0x7fc0;
  return ((bits + 0x7fff + ((bits >>> 16) & 1)) >>> 16) & 0xffff;
}

/** A float32 value as the nearest IEEE half bit pattern (round to nearest even). */
export function numberToHalf(value: number): number {
  if (Number.isNaN(value)) return 0x7e00;
  const sign = value < 0 || Object.is(value, -0) ? 0x8000 : 0;
  const absolute = Math.abs(value);
  if (absolute === Infinity) return sign | 0x7c00;
  if (absolute >= 65504) return sign | 0x7bff;
  if (absolute < 2 ** -14) return sign | Math.round(absolute / 2 ** -24);
  const exponent = Math.floor(Math.log2(absolute));
  const fraction = Math.round((absolute / 2 ** exponent - 1) * 1024);
  const biased = exponent + 15;
  if (fraction === 1024) return sign | ((biased + 1) << 10);
  return sign | (biased << 10) | fraction;
}

export function readWeightValue(view: DataView, offset: number, dtype: WeightDtype): number {
  switch (dtype) {
    case "F32":
      return view.getFloat32(offset, true);
    case "F64":
      return view.getFloat64(offset, true);
    case "F16":
      return halfToNumber(view.getUint16(offset, true));
    case "BF16":
      return bfloat16ToNumber(view.getUint16(offset, true));
    case "I64":
      return Number(view.getBigInt64(offset, true));
    case "I32":
      return view.getInt32(offset, true);
    case "I16":
      return view.getInt16(offset, true);
    case "U8":
      return view.getUint8(offset);
  }
}

export function writeWeightValue(view: DataView, offset: number, dtype: WeightDtype, value: number): void {
  switch (dtype) {
    case "F32":
      view.setFloat32(offset, value, true);
      return;
    case "F64":
      view.setFloat64(offset, value, true);
      return;
    case "F16":
      view.setUint16(offset, numberToHalf(value), true);
      return;
    case "BF16":
      view.setUint16(offset, numberToBfloat16(value), true);
      return;
    case "I64":
      view.setBigInt64(offset, BigInt(Math.trunc(value)), true);
      return;
    case "I32":
      view.setInt32(offset, Math.trunc(value), true);
      return;
    case "I16":
      view.setInt16(offset, Math.trunc(value), true);
      return;
    case "U8":
      view.setUint8(offset, Math.max(0, Math.min(255, Math.trunc(value))));
      return;
  }
}

export interface TensorRowSample {
  row: number;
  values: number[];
}

export interface TensorSample {
  rows: number;
  columns: number;
  sampleRows: TensorRowSample[];
  /** Values over a deterministic sample of at most 4096 elements, not the whole tensor. */
  stats: { min: number; max: number; mean: number; absMean: number; sampled: number };
  sampled: true;
}

/** First rows and columns of one 1-D or 2-D tensor, plus sampled statistics. */
export function sampleTensor(bytes: Uint8Array, index: SafetensorsIndex, name: string, maxRows = 4, maxColumns = 12): TensorSample {
  const tensor = index.tensors.get(name);
  if (!tensor) throw new WeightSpaceFormatError(`Tensor ${name} is not in the file.`);
  const elementBytes = weightDtypeBytes(tensor.dtype);
  const columns = (tensor.shape.length === 1 ? tensor.shape[0] : tensor.shape[tensor.shape.length - 1]) ?? 0;
  const rows = tensor.shape.length === 1 ? 1 : shapeElements(tensor.shape.slice(0, -1));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const base = index.dataStart + tensor.dataStart;
  const shownRows = Math.min(rows, maxRows);
  const shownColumns = Math.min(columns, maxColumns);
  const sampleRows: TensorRowSample[] = [];
  for (let row = 0; row < shownRows; row += 1) {
    const values: number[] = [];
    for (let column = 0; column < shownColumns; column += 1) {
      values.push(readWeightValue(view, base + (row * columns + column) * elementBytes, tensor.dtype));
    }
    sampleRows.push({ row, values });
  }
  const elements = shapeElements(tensor.shape);
  const stride = Math.max(1, Math.floor(elements / 4096));
  let count = 0;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let absSum = 0;
  for (let at = 0; at < elements; at += stride) {
    const value = readWeightValue(view, base + at * elementBytes, tensor.dtype);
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
