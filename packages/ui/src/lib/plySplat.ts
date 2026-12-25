// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2716: a small PLY reader and point projector for the app's 3D Gaussian-splat preview. Pure, so
// the parsers and projection are tested without a canvas or WebGL. Idol writes a standard 3DGS `.ply`
// (x/y/z, f_dc_0..2, opacity, scale/rotation); a coloured-point PLY with red/green/blue is also read.

export const SPLAT_MAX_POINTS = 40_000;

export interface SplatCloud {
  /** Interleaved x, y, z after centring; the largest extent is 1. */
  points: Float32Array;
  /** Interleaved red, green, blue, 0-255. */
  colors: Uint8Array;
  /** Logistic 3DGS opacity, or full coverage for ordinary RGB vertices. */
  opacities: Float32Array;
  count: number;
  /** Bounds before centring, in the file's units. */
  bounds: { min: [number, number, number]; max: [number, number, number] };
  /** Points in the file, before subsampling. */
  total: number;
}

interface Property {
  name: string;
  type: string;
}

const TYPE_BYTES: Record<string, number> = {
  char: 1, uchar: 1, int8: 1, uint8: 1,
  short: 2, ushort: 2, int16: 2, uint16: 2,
  int: 4, uint: 4, int32: 4, uint32: 4, float: 4, float32: 4,
  double: 8, float64: 8,
};

function typeReader(type: string): (view: DataView, offset: number) => number {
  switch (type) {
    case "char": case "int8": return (view, offset) => view.getInt8(offset);
    case "uchar": case "uint8": return (view, offset) => view.getUint8(offset);
    case "short": case "int16": return (view, offset) => view.getInt16(offset, true);
    case "ushort": case "uint16": return (view, offset) => view.getUint16(offset, true);
    case "int": case "int32": return (view, offset) => view.getInt32(offset, true);
    case "uint": case "uint32": return (view, offset) => view.getUint32(offset, true);
    case "float": case "float32": return (view, offset) => view.getFloat32(offset, true);
    case "double": case "float64": return (view, offset) => view.getFloat64(offset, true);
    default: throw new Error(`Unsupported PLY property type ${type}`);
  }
}

function typeReaderBigEndian(type: string): (view: DataView, offset: number) => number {
  switch (type) {
    case "char": case "int8": return (view, offset) => view.getInt8(offset);
    case "uchar": case "uint8": return (view, offset) => view.getUint8(offset);
    case "short": case "int16": return (view, offset) => view.getInt16(offset, false);
    case "ushort": case "uint16": return (view, offset) => view.getUint16(offset, false);
    case "int": case "int32": return (view, offset) => view.getInt32(offset, false);
    case "uint": case "uint32": return (view, offset) => view.getUint32(offset, false);
    case "float": case "float32": return (view, offset) => view.getFloat32(offset, false);
    case "double": case "float64": return (view, offset) => view.getFloat64(offset, false);
    default: throw new Error(`Unsupported PLY property type ${type}`);
  }
}

function headerEnd(bytes: Uint8Array): { text: string; at: number } {
  const limit = Math.min(bytes.length, 256 * 1024);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const text = decoder.decode(bytes.subarray(0, limit));
  const index = text.search(/^end_header[ \t]*\r?$/mu);
  if (index < 0) throw new Error("This file has no PLY end_header.");
  const lineEnd = text.indexOf("\n", index);
  const at = lineEnd < 0 ? limit : Math.min(limit, new TextEncoder().encode(text.slice(0, lineEnd + 1)).length);
  return { text: text.slice(0, index), at };
}

/** Reads an ASCII or little/big-endian binary PLY; unsupported records are named, never guessed. */
export function parsePlySplat(bytes: Uint8Array, maxPoints = SPLAT_MAX_POINTS): SplatCloud {
  const { text: header, at } = headerEnd(bytes);
  const lines = header.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines[0] !== "ply") throw new Error("Missing PLY signature.");
  const format = lines.find((line) => line.startsWith("format "))?.split(/\s+/u)[1];
  if (!format) throw new Error("This PLY has no format line.");
  const elements: Array<{ name: string; count: number; properties: Property[] }> = [];
  let current: { name: string; count: number; properties: Property[] } | undefined;
  for (const line of lines) {
    const words = line.split(/\s+/u);
    if (words[0] === "element") {
      current = { name: words[1]!, count: Number(words[2]), properties: [] };
      elements.push(current);
    } else if (words[0] === "property" && current?.name === "vertex") {
      if (words[1] === "list") throw new Error("Vertex lists are not supported in this preview.");
      if (!Object.hasOwn(TYPE_BYTES, words[1] ?? "")) throw new Error("Unsupported PLY vertex type.");
      current.properties.push({ name: words[2]!, type: words[1]! });
    }
  }
  const vertices = elements.find((element) => element.name === "vertex");
  if (!vertices) throw new Error("This PLY has no vertex element.");
  if (vertices !== elements[0] || !Number.isSafeInteger(vertices.count) || vertices.count <= 0) {
    throw new Error("Expected a positive vertex count as the first PLY element.");
  }
  if (!Number.isSafeInteger(maxPoints) || maxPoints < 1) throw new Error("Invalid sampling limit.");
  const names = vertices.properties.map((property) => property.name);
  for (const axis of ["x", "y", "z"]) if (!names.includes(axis)) throw new Error(`This PLY vertex has no ${axis}.`);
  const colorIsByte = names.includes("red");
  const colorNames = colorIsByte ? ["red", "green", "blue"] : ["f_dc_0", "f_dc_1", "f_dc_2"];
  const hasColor = colorNames.every((name) => names.includes(name));
  const stride = vertices.properties.reduce((sum, property) => sum + (TYPE_BYTES[property.type] ?? 0), 0);
  if (!stride) throw new Error("This PLY vertex has no readable properties.");

  const opacityIndex = names.indexOf("opacity");
  const opacity = (raw: number) => Number.isFinite(raw) ? 1 / (1 + Math.exp(-raw)) : 0;
  const requested = Math.min(vertices.count, maxPoints, SPLAT_MAX_POINTS);
  const step = vertices.count > requested ? vertices.count / requested : 1;
  const points = new Float32Array(requested * 3);
  const colors = new Uint8Array(requested * 3);
  const opacities = new Float32Array(requested).fill(1);
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let kept = 0;

  if (format === "ascii") {
    const body = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(at));
    const rows = body.split(/\r?\n/u).filter((line) => line.trim());
    if (rows.length < vertices.count) throw new Error(`This PLY says ${vertices.count} vertices but has ${rows.length} rows.`);
    let next = 0;
    for (let index = 0; index < vertices.count; index += 1) {
      if (index < next) continue;
      next += step;
      const values = rows[index]!.trim().split(/\s+/u);
      const value = (name: string): number => {
        const position = names.indexOf(name);
        return position < 0 ? 0 : Number(values[position]);
      };
      if (opacityIndex >= 0) opacities[kept] = opacity(value("opacity"));
      const x = value("x"), y = value("y"), z = value("z");
      if (![x, y, z].every(Number.isFinite)) continue;
      min[0] = Math.min(min[0], x); min[1] = Math.min(min[1], y); min[2] = Math.min(min[2], z);
      max[0] = Math.max(max[0], x); max[1] = Math.max(max[1], y); max[2] = Math.max(max[2], z);
      points[kept * 3] = x; points[kept * 3 + 1] = y; points[kept * 3 + 2] = z;
      if (hasColor) {
        colors[kept * 3] = toByte(value(colorNames[0]!), colorIsByte);
        colors[kept * 3 + 1] = toByte(value(colorNames[1]!), colorIsByte);
        colors[kept * 3 + 2] = toByte(value(colorNames[2]!), colorIsByte);
      } else {
        colors[kept * 3] = 190; colors[kept * 3 + 1] = 190; colors[kept * 3 + 2] = 200;
      }
      kept += 1;
      if (kept >= requested) break;
    }
  } else if (format === "binary_little_endian" || format === "binary_big_endian") {
    if (vertices.count > Math.floor((bytes.length - at) / stride)) throw new Error("Incomplete PLY vertex data.");
    const view = new DataView(bytes.buffer, bytes.byteOffset + at, bytes.byteLength - at);
    const big = format === "binary_big_endian";
    const readers = vertices.properties.map((property) => (big ? typeReaderBigEndian(property.type) : typeReader(property.type)));
    const offsets: number[] = [];
    let offset = 0;
    for (const property of vertices.properties) {
      offsets.push(offset);
      offset += TYPE_BYTES[property.type] ?? 0;
    }
    const position = (name: string): number => names.indexOf(name);
    const read = (row: number, property: number): number => readers[property]!(view, row * stride + (offsets[property] ?? 0));
    let next = 0;
    for (let index = 0; index < vertices.count && kept < requested; index += 1) {
      if (index < next) continue;
      next += step;
      if (opacityIndex >= 0) opacities[kept] = opacity(read(index, opacityIndex));
      const x = read(index, position("x")), y = read(index, position("y")), z = read(index, position("z"));
      if (![x, y, z].every(Number.isFinite)) continue;
      min[0] = Math.min(min[0], x); min[1] = Math.min(min[1], y); min[2] = Math.min(min[2], z);
      max[0] = Math.max(max[0], x); max[1] = Math.max(max[1], y); max[2] = Math.max(max[2], z);
      points[kept * 3] = x; points[kept * 3 + 1] = y; points[kept * 3 + 2] = z;
      if (hasColor) {
        colors[kept * 3] = toByte(read(index, position(colorNames[0]!)), colorIsByte);
        colors[kept * 3 + 1] = toByte(read(index, position(colorNames[1]!)), colorIsByte);
        colors[kept * 3 + 2] = toByte(read(index, position(colorNames[2]!)), colorIsByte);
      } else {
        colors[kept * 3] = 190; colors[kept * 3 + 1] = 190; colors[kept * 3 + 2] = 200;
      }
      kept += 1;
    }
  } else {
    throw new Error(`Unsupported PLY format ${format}.`);
  }

  if (kept === 0) throw new Error("This PLY has no finite vertices.");
  const center: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const extent = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
  for (let index = 0; index < kept; index += 1) {
    points[index * 3] = (points[index * 3]! - center[0]) / extent;
    points[index * 3 + 1] = (points[index * 3 + 1]! - center[1]) / extent;
    points[index * 3 + 2] = (points[index * 3 + 2]! - center[2]) / extent;
  }
  return {
    points: points.subarray(0, kept * 3),
    colors: colors.subarray(0, kept * 3),
    opacities: opacities.subarray(0, kept),
    count: kept,
    bounds: { min, max },
    total: vertices.count,
  };
}

/** 3DGS stores colour as spherical-harmonic DC; the viewer maps it back to an approximate sRGB byte. */
function toByte(value: number, byteColors: boolean): number {
  const normalized = byteColors ? value / 255 : 0.5 + 0.2820947918 * value;
  return Math.max(0, Math.min(255, Math.round(normalized * 255)));
}

/**
 * Rotates the cloud around Y then X and projects it into the canvas. Returns interleaved [x, y, depth].
 * Increasing depth is nearer the viewer.
 */
export function projectSplat(
  points: Float32Array,
  view: { rotationX: number; rotationY: number; zoom: number; width: number; height: number },
): Float32Array {
  const out = new Float32Array(points.length);
  const cosY = Math.cos(view.rotationY), sinY = Math.sin(view.rotationY);
  const cosX = Math.cos(view.rotationX), sinX = Math.sin(view.rotationX);
  const scale = Math.min(view.width, view.height) * 0.42 * view.zoom;
  for (let index = 0; index < points.length; index += 3) {
    const x = points[index]!, y = points[index + 1]!, z = points[index + 2]!;
    const rx = x * cosY + z * sinY;
    const rz = -x * sinY + z * cosY;
    const ry = y * cosX - rz * sinX;
    const depth = y * sinX + rz * cosX;
    out[index] = view.width / 2 + rx * scale;
    out[index + 1] = view.height / 2 - ry * scale;
    out[index + 2] = depth;
  }
  return out;
}

/** Rasterise in backing pixels. putImageData ignores the canvas transform and replaces the backdrop. */
export function paintSplatFrame(
  cloud: SplatCloud,
  view: Parameters<typeof projectSplat>[1] & { ratio: number },
  data: Uint8ClampedArray,
): void {
  const { width, height, ratio } = view;
  const pixels = new Uint32Array(data.buffer, data.byteOffset, width * height);
  data.set([11, 16, 22, 255]);
  pixels.fill(pixels[0]!);
  const projected = projectSplat(cloud.points, view);
  const order = Uint32Array.from({ length: cloud.count }, (_, i) => i);
  order.sort((a, b) => projected[a * 3 + 2]! - projected[b * 3 + 2]!);
  const radius = Math.max(0.8 * ratio, Math.min(3 * ratio, Math.min(width, height) * view.zoom / 320));
  for (const point of order) {
    const offset = point * 3;
    const cx = projected[offset]!;
    const cy = projected[offset + 1]!;
    const opacity = cloud.opacities[point]!;
    if (opacity < 1 / 255) continue;
    const left = Math.max(0, Math.ceil(cx - radius));
    const top = Math.max(0, Math.ceil(cy - radius));
    const right = Math.min(width - 1, cx + radius);
    const bottom = Math.min(height - 1, cy + radius);
    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        const distance = (x - cx) ** 2 + (y - cy) ** 2;
        const alpha = opacity * (1 - distance / (radius * radius));
        if (alpha <= 0) continue;
        const at = (y * width + x) * 4;
        for (let c = 0; c < 3; c++) {
          data[at + c] = data[at + c]! * (1 - alpha) + cloud.colors[offset + c]! * alpha;
        }
      }
    }
  }
}
