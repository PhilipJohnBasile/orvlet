// .npz (NumPy zip) reading and writing for the Weight-Space Programming workspace (row 3016).
// Only stored and deflated members are accepted; a member is a little-endian .npy array with
// C order. Writing uses stored members, which numpy reads without asking for compression.

import { inflateRawSync } from "node:zlib";
import {
  WeightSpaceFormatError,
  weightDtypeBytes,
  type WeightDtype,
} from "@orvlet/shared/weight-space";

export interface NpzTensor {
  name: string;
  dtype: WeightDtype;
  shape: number[];
  /** Decoded little-endian element bytes, exactly shape product * dtype size. */
  data: Uint8Array;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

interface ZipMember {
  name: string;
  method: number;
  compressed: Uint8Array;
  uncompressedSize: number;
}

function crc32(bytes: Uint8Array): number {
  let table = crcTable;
  if (!table) {
    table = new Uint32Array(256);
    for (let at = 0; at < 256; at += 1) {
      let value = at;
      for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      table[at] = value >>> 0;
    }
    crcTable = table;
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (table[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

let crcTable: Uint32Array | null = null;

function readZipMembers(bytes: Uint8Array): ZipMember[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let at = bytes.byteLength - 22; at >= Math.max(0, bytes.byteLength - 65_557); at -= 1) {
    if (view.getUint32(at, true) === EOCD) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new WeightSpaceFormatError("The .npz archive has no zip end record.");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const members: ZipMember[] = [];
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > bytes.byteLength || view.getUint32(offset, true) !== CENTRAL) {
      throw new WeightSpaceFormatError("The .npz central directory is damaged.");
    }
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== LOCAL) {
      throw new WeightSpaceFormatError(`The .npz member ${name} has no local header.`);
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > bytes.byteLength) throw new WeightSpaceFormatError(`The .npz member ${name} is truncated.`);
    const raw = bytes.subarray(dataStart, dataStart + compressedSize);
    members.push({
      name,
      method,
      compressed: method === 8 ? new Uint8Array(inflateRawSync(raw)) : raw,
      uncompressedSize,
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return members;
}

const DESCR_TO_DTYPE: Record<string, WeightDtype> = {
  "<f4": "F32",
  "<f2": "F16",
  "<f8": "F64",
  "<i4": "I32",
  "<i8": "I64",
  "<i2": "I16",
  "|u1": "U8",
  "|b1": "U8",
};

function parseNpy(name: string, bytes: Uint8Array): NpzTensor {
  if (bytes.byteLength < 10 || bytes[0] !== 0x93 || String.fromCharCode(...bytes.subarray(1, 6)) !== "NUMPY") {
    throw new WeightSpaceFormatError(`The .npz member ${name} is not a .npy array.`);
  }
  const major = bytes[6] ?? 0;
  const headerLength = major === 1 ? (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8) : new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true);
  const headerStart = major === 1 ? 10 : 12;
  const header = new TextDecoder().decode(bytes.subarray(headerStart, headerStart + headerLength));
  const dtypeMatch = /'descr':\s*'([^']+)'/u.exec(header);
  const orderMatch = /'fortran_order':\s*(True|False)/u.exec(header);
  const shapeMatch = /'shape':\s*\(([^)]*)\)/u.exec(header);
  if (!dtypeMatch || !shapeMatch) throw new WeightSpaceFormatError(`The .npz member ${name} has no dtype or shape.`);
  if (orderMatch?.[1] === "True") throw new WeightSpaceFormatError(`The .npz member ${name} is Fortran ordered; save it in C order.`);
  const dtype = DESCR_TO_DTYPE[dtypeMatch[1] ?? ""];
  if (!dtype) throw new WeightSpaceFormatError(`The .npz member ${name} uses an unsupported dtype ${dtypeMatch[1]}.`);
  const shape = shapeMatch[1]?.split(",").map((part) => part.trim()).filter(Boolean).map(Number) ?? [];
  const elements = shape.reduce((total, size) => total * size, 1);
  const data = bytes.subarray(headerStart + headerLength, headerStart + headerLength + elements * weightDtypeBytes(dtype));
  if (data.byteLength !== elements * weightDtypeBytes(dtype)) throw new WeightSpaceFormatError(`The .npz member ${name} is shorter than its shape.`);
  return { name, dtype, shape, data: new Uint8Array(data) };
}

/** Every `.npy` member of an .npz archive, in central-directory order. */
export function readNpz(bytes: Uint8Array): NpzTensor[] {
  return readZipMembers(bytes)
    .filter((member) => member.name.toLowerCase().endsWith(".npy"))
    .map((member) => parseNpy(member.name.replace(/\.npy$/iu, ""), member.compressed));
}

const DTYPE_TO_DESCR: Record<WeightDtype, string> = {
  F32: "<f4",
  F16: "<f2",
  F64: "<f8",
  I32: "<i4",
  I64: "<i8",
  I16: "<i2",
  U8: "|u1",
  BF16: "|V2",
};

function npyHeader(tensor: NpzTensor): Uint8Array {
  const shape = tensor.shape.length === 1 ? `(${tensor.shape[0]},)` : `(${tensor.shape.join(", ")})`;
  const text = `{'descr': '${DTYPE_TO_DESCR[tensor.dtype]}', 'fortran_order': False, 'shape': ${shape}, }`;
  const preamble = 10;
  const padding = (64 - ((preamble + text.length + 1) % 64)) % 64;
  const header = new TextEncoder().encode(`${text}${" ".repeat(padding)}\n`);
  const bytes = new Uint8Array(preamble + header.byteLength);
  const view = new DataView(bytes.buffer);
  bytes.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 0x01, 0x00], 0);
  view.setUint16(8, header.byteLength, true);
  bytes.set(header, preamble);
  return bytes;
}

function npyMember(tensor: NpzTensor): Uint8Array {
  const header = npyHeader(tensor);
  const bytes = new Uint8Array(header.byteLength + tensor.data.byteLength);
  bytes.set(header, 0);
  bytes.set(tensor.data, header.byteLength);
  return bytes;
}

/** Writes every tensor as a stored .npy member, with a fresh central directory. */
export function writeNpz(tensors: readonly NpzTensor[]): Uint8Array {
  const members = tensors.map((tensor) => ({
    name: new TextEncoder().encode(`${tensor.name}.npy`),
    data: npyMember(tensor),
  }));
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const member of members) {
    const crc = crc32(member.data);
    const local = new Uint8Array(30 + member.name.byteLength);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, LOCAL, true);
    localView.setUint16(4, 20, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, member.data.byteLength, true);
    localView.setUint32(22, member.data.byteLength, true);
    localView.setUint16(26, member.name.byteLength, true);
    local.set(member.name, 30);
    localParts.push(local, member.data);
    const central = new Uint8Array(46 + member.name.byteLength);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, CENTRAL, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, member.data.byteLength, true);
    centralView.setUint32(24, member.data.byteLength, true);
    centralView.setUint16(28, member.name.byteLength, true);
    centralView.setUint32(42, offset, true);
    central.set(member.name, 46);
    centralParts.push(central);
    offset += local.byteLength + member.data.byteLength;
  }
  const centralSize = centralParts.reduce((total, part) => total + part.byteLength, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, EOCD, true);
  endView.setUint16(8, members.length, true);
  endView.setUint16(10, members.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);
  const total = offset + centralSize + end.byteLength;
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, end]) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }
  return output;
}
