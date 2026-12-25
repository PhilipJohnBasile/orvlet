// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { readSplatPly } from "@orvlet/shared/splat-ply";

export const SPLAT_RECORD_BYTES = 32;

export interface SplatBounds {
  min: [number, number, number];
  max: [number, number, number];
}

export interface ParsedSplatSummary {
  format: "splat" | "ply";
  gaussianCount: number;
  bounds: SplatBounds;
  byteLength: number;
}

/** Parses standard 32-byte binary Gaussian .splat records (xyz float32, scale float32, rgba uint8, rot uint8). */
export function parseBinarySplat(bytes: Uint8Array): ParsedSplatSummary {
  if (bytes.byteLength === 0 || bytes.byteLength % SPLAT_RECORD_BYTES !== 0) {
    throw new Error(`Invalid .splat byte length (${bytes.byteLength}); expected a non-zero multiple of ${SPLAT_RECORD_BYTES} bytes.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength / SPLAT_RECORD_BYTES;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < count; i += 1) {
    const off = i * SPLAT_RECORD_BYTES;
    const x = view.getFloat32(off, true);
    const y = view.getFloat32(off + 4, true);
    const z = view.getFloat32(off + 8, true);
    const sx = view.getFloat32(off + 12, true);
    const sy = view.getFloat32(off + 16, true);
    const sz = view.getFloat32(off + 20, true);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error(`Non-finite position at Gaussian index ${i}.`);
    }
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz) || sx < 0 || sy < 0 || sz < 0) {
      throw new Error(`Invalid scale at Gaussian index ${i}.`);
    }
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  return {
    format: "splat",
    gaussianCount: count,
    bounds: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
    byteLength: bytes.byteLength,
  };
}

function boundsFromStridedPositions(strideFloats: number, readAt: (index: number) => [number, number, number]): SplatBounds {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < strideFloats; i += 1) {
    const [x, y, z] = readAt(i);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

export function verifyGaussianOutput(bytes: Uint8Array, format: "splat" | "ply"): ParsedSplatSummary {
  if (format === "splat") {
    return parseBinarySplat(bytes);
  }
  const ply = readSplatPly(bytes);
  return {
    format: "ply",
    gaussianCount: ply.count,
    bounds: boundsFromStridedPositions(ply.count, (i) => [
      ply.positions[i * 3]!,
      ply.positions[i * 3 + 1]!,
      ply.positions[i * 3 + 2]!,
    ]),
    byteLength: bytes.byteLength,
  };
}
