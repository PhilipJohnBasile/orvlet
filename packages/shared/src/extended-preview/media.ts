// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure bounded Multi-IFD TIFF decoder (EXIF, WhiteIsZero, LZW/Deflate/PackBits) and
// Font specimen validator/metadata reader (specs/file-preview.md, row 3293).

import { decompressStreamBounded } from "./archive.js";

export const TIFF_MAX_BYTES = 25 * 1024 * 1024;
export const TIFF_MAX_PIXELS = 32_000_000;
export const TIFF_MAX_IFDS = 64;

export interface TiffPagePreview {
  readonly index: number;
  readonly width: number;
  readonly height: number;
  readonly orientation: number;
  readonly photometric: number;
  readonly bitsPerSample: number;
  readonly compression: number;
  readonly samplesPerPixel: number;
  readonly exif: Readonly<Record<string, string>>;
  readonly rgba: Uint8ClampedArray;
}

export interface TiffPreviewResult {
  readonly pages: readonly TiffPagePreview[];
}

const TIFF_TYPE_WIDTHS = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4] as const;

function readIfdNumbers(
  view: DataView,
  bytes: Uint8Array,
  entryOffset: number,
  littleEndian: boolean,
): number[] {
  const type = view.getUint16(entryOffset + 2, littleEndian);
  const count = view.getUint32(entryOffset + 4, littleEndian);
  const width = TIFF_TYPE_WIDTHS[type] ?? 0;
  if (!width || count > 65_536) throw new Error("Invalid TIFF tag type or count.");
  const totalBytes = count * width;
  const start = totalBytes > 4 ? view.getUint32(entryOffset + 8, littleEndian) : entryOffset + 8;
  if (start + totalBytes > bytes.byteLength) throw new Error("TIFF tag value is out of bounds.");
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const pos = start + i * width;
    if (type === 1 || type === 7) out.push(bytes[pos]!);
    else if (type === 3) out.push(view.getUint16(pos, littleEndian));
    else if (type === 4 || type === 13) out.push(view.getUint32(pos, littleEndian));
    else if (type === 6) out.push(view.getInt8(pos));
    else if (type === 8) out.push(view.getInt16(pos, littleEndian));
    else if (type === 9) out.push(view.getInt32(pos, littleEndian));
    else if (type === 5) {
      const num = view.getUint32(pos, littleEndian);
      const den = view.getUint32(pos + 4, littleEndian);
      out.push(den ? num / den : 0);
    } else out.push(0);
  }
  return out;
}

function readIfdAscii(view: DataView, bytes: Uint8Array, entryOffset: number, littleEndian: boolean): string {
  const count = view.getUint32(entryOffset + 4, littleEndian);
  if (count === 0 || count > 4096) return "";
  const start = count > 4 ? view.getUint32(entryOffset + 8, littleEndian) : entryOffset + 8;
  if (start + count > bytes.byteLength) return "";
  return new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(start, start + count))
    .replace(/\0+$/u, "")
    .trim();
}

/** Bounded TIFF MSB-first LZW decoder. */
function decodeTiffLzw(input: Uint8Array, maxOutputBytes: number): Uint8Array {
  const out = new Uint8Array(maxOutputBytes);
  let outPos = 0;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4096);
  let codeSize = 9;
  let nextCode = 258;
  let bitPos = 0;
  let oldCode = -1;
  let firstChar = 0;
  const totalBits = input.byteLength * 8;

  const readCode = (): number => {
    if (bitPos + codeSize > totalBits) return 257;
    let code = 0;
    for (let i = 0; i < codeSize; i += 1, bitPos += 1) {
      code = (code << 1) | ((input[bitPos >> 3]! >> (7 - (bitPos & 7))) & 1);
    }
    return code;
  };

  while (bitPos + codeSize <= totalBits) {
    const code = readCode();
    if (code === 257) break;
    if (code === 256) {
      codeSize = 9;
      nextCode = 258;
      oldCode = -1;
      continue;
    }
    let stackTop = 0;
    let cur = code;
    if (cur >= nextCode) {
      if (cur > nextCode || oldCode < 0) throw new Error("Invalid TIFF LZW stream.");
      stack[stackTop++] = firstChar;
      cur = oldCode;
    }
    while (cur >= 256) {
      if (stackTop >= 4096) throw new Error("TIFF LZW dictionary overflow.");
      stack[stackTop++] = suffix[cur]!;
      cur = prefix[cur]!;
    }
    firstChar = cur;
    stack[stackTop++] = cur;
    if (outPos + stackTop > maxOutputBytes) throw new Error("TIFF LZW strip exceeds size bounds.");
    while (stackTop > 0) out[outPos++] = stack[--stackTop]!;
    if (oldCode >= 0 && nextCode < 4096) {
      prefix[nextCode] = oldCode;
      suffix[nextCode] = firstChar;
      nextCode += 1;
      if (nextCode === 511) codeSize = 10;
      else if (nextCode === 1023) codeSize = 11;
      else if (nextCode === 2047) codeSize = 12;
    }
    oldCode = code;
  }
  return out.subarray(0, outPos);
}

function decodePackBits(input: Uint8Array, maxOutputBytes: number): Uint8Array {
  const out = new Uint8Array(maxOutputBytes);
  let outPos = 0;
  let i = 0;
  while (i < input.byteLength) {
    const n = input[i++]!;
    if (n <= 127) {
      const count = n + 1;
      if (i + count > input.byteLength || outPos + count > maxOutputBytes) {
        throw new Error("TIFF PackBits literal run out of bounds.");
      }
      out.set(input.subarray(i, i + count), outPos);
      i += count;
      outPos += count;
    } else if (n >= 129) {
      const count = 257 - n;
      if (i >= input.byteLength || outPos + count > maxOutputBytes) {
        throw new Error("TIFF PackBits repeat run out of bounds.");
      }
      out.fill(input[i++]!, outPos, outPos + count);
      outPos += count;
    }
  }
  return out.subarray(0, outPos);
}

/** Validates and decodes multi-IFD TIFF images (including EXIF & WhiteIsZero alpha correctness). */
export async function parseTiffPreview(bytes: Uint8Array): Promise<TiffPreviewResult> {
  if (bytes.byteLength < 8) throw new Error("File is too small to be a valid TIFF image.");
  if (bytes.byteLength > TIFF_MAX_BYTES) throw new Error("TIFF previews are limited to 25 MiB.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const order = view.getUint16(0, false);
  const littleEndian = order === 0x4949;
  if ((order !== 0x4949 && order !== 0x4d4d) || view.getUint16(2, littleEndian) !== 42) {
    throw new Error("File does not have a valid TIFF header.");
  }

  const visitedIfds = new Set<number>();
  let totalEntries = 0;
  const pages: TiffPagePreview[] = [];
  let ifdOffset = view.getUint32(4, littleEndian);

  const inspectSubIfd = (subOffset: number, exifOut: Record<string, string>) => {
    if (visitedIfds.has(subOffset) || subOffset < 8 || subOffset + 2 > bytes.byteLength) {
      throw new Error("Invalid TIFF EXIF sub-IFD pointer.");
    }
    visitedIfds.add(subOffset);
    const subCount = view.getUint16(subOffset, littleEndian);
    totalEntries += subCount;
    if (totalEntries > 2048 || subOffset + 2 + subCount * 12 > bytes.byteLength) {
      throw new Error("TIFF EXIF sub-IFD is truncated.");
    }
    for (let i = 0; i < subCount; i += 1) {
      const pos = subOffset + 2 + i * 12;
      const tag = view.getUint16(pos, littleEndian);
      if (tag === 0x9003) exifOut.DateTimeOriginal = readIfdAscii(view, bytes, pos, littleEndian);
      else if (tag === 0x829a) {
        const v = readIfdNumbers(view, bytes, pos, littleEndian)[0];
        if (v) exifOut.ExposureTime = `${v}s`;
      } else if (tag === 0x8827) {
        const v = readIfdNumbers(view, bytes, pos, littleEndian)[0];
        if (v) exifOut.ISO = String(v);
      }
    }
  };

  while (ifdOffset !== 0 && pages.length < TIFF_MAX_IFDS) {
    if (visitedIfds.has(ifdOffset) || ifdOffset < 8 || ifdOffset + 2 > bytes.byteLength) {
      throw new Error("TIFF IFD chain is damaged or cyclic.");
    }
    visitedIfds.add(ifdOffset);
    const count = view.getUint16(ifdOffset, littleEndian);
    totalEntries += count;
    if (totalEntries > 2048 || ifdOffset + 2 + count * 12 + 4 > bytes.byteLength) {
      throw new Error("TIFF IFD table is truncated.");
    }
    const tags = new Map<number, number[]>();
    const exif: Record<string, string> = {};
    for (let i = 0; i < count; i += 1) {
      const entry = ifdOffset + 2 + i * 12;
      const tag = view.getUint16(entry, littleEndian);
      const type = view.getUint16(entry + 2, littleEndian);
      if (tag === 0x8769 || tag === 0x8825) {
        const ptr = readIfdNumbers(view, bytes, entry, littleEndian)[0] ?? 0;
        if (ptr) inspectSubIfd(ptr, exif);
        continue;
      }
      if (type === 2) {
        const str = readIfdAscii(view, bytes, entry, littleEndian);
        if (tag === 271 && str) exif.Make = str;
        else if (tag === 272 && str) exif.Model = str;
        else if (tag === 305 && str) exif.Software = str;
        else if (tag === 306 && str) exif.DateTime = str;
        continue;
      }
      tags.set(tag, readIfdNumbers(view, bytes, entry, littleEndian));
    }

    const width = tags.get(256)?.[0] ?? 0;
    const height = tags.get(257)?.[0] ?? 0;
    if (!(width > 0 && height > 0) || width > 16384 || height > 16384 || width > TIFF_MAX_PIXELS / height) {
      throw new Error("TIFF image dimensions are invalid or exceed preview limits.");
    }
    const bitsList = tags.get(258) ?? [8];
    const bitsPerSample = bitsList[0] ?? 8;
    const compression = tags.get(259)?.[0] ?? 1;
    const photometric = tags.get(262)?.[0] ?? 1;
    const stripOffsets = tags.get(273) ?? [];
    const samplesPerPixel = tags.get(277)?.[0] ?? bitsList.length;
    const rowsPerStrip = tags.get(278)?.[0] ?? height;
    const stripByteCounts = tags.get(279) ?? [];
    const orientation = tags.get(274)?.[0] ?? 1;
    const predictor = tags.get(317)?.[0] ?? 1;
    const colorMap = tags.get(320);
    const extraSamples = tags.get(338) ?? [];

    if (![8, 16].includes(bitsPerSample) || ![1, 2, 3, 4].includes(samplesPerPixel) || ![0, 1, 2, 3].includes(photometric)) {
      throw new Error("Unsupported TIFF sample depth or color model.");
    }
    if (!stripOffsets.length || stripOffsets.length !== stripByteCounts.length || stripOffsets.length > 2048) {
      throw new Error("Unsupported or damaged TIFF strip layout.");
    }

    const bytesPerSample = bitsPerSample / 8;
    const rowBytes = width * samplesPerPixel * bytesPerSample;
    const rawPixels = new Uint8Array(height * rowBytes);
    let currentRow = 0;
    for (let s = 0; s < stripOffsets.length && currentRow < height; s += 1) {
      const sOff = stripOffsets[s]!;
      const sLen = stripByteCounts[s]!;
      if (sOff < 0 || sLen < 1 || sOff + sLen > bytes.byteLength) {
        throw new Error("TIFF strip payload is out of bounds.");
      }
      const stripRows = Math.min(rowsPerStrip, height - currentRow);
      const expectedBytes = stripRows * rowBytes;
      const compressed = bytes.subarray(sOff, sOff + sLen);
      let decoded: Uint8Array;
      if (compression === 1) decoded = compressed;
      else if (compression === 5) decoded = decodeTiffLzw(compressed, expectedBytes + rowBytes);
      else if (compression === 8 || compression === 32946) {
        decoded = await decompressStreamBounded(compressed, "deflate", expectedBytes + rowBytes);
      } else if (compression === 32773) decoded = decodePackBits(compressed, expectedBytes + rowBytes);
      else throw new Error(`Unsupported TIFF compression code ${compression}.`);

      if (decoded.byteLength < expectedBytes) throw new Error("TIFF strip decoded shorter than expected.");
      rawPixels.set(decoded.subarray(0, expectedBytes), currentRow * rowBytes);
      if (predictor === 2 && bytesPerSample === 1) {
        for (let r = 0; r < stripRows; r += 1) {
          const base = (currentRow + r) * rowBytes;
          for (let x = samplesPerPixel; x < rowBytes; x += 1) {
            rawPixels[base + x] = (rawPixels[base + x]! + rawPixels[base + x - samplesPerPixel]!) & 0xff;
          }
        }
      }
      currentRow += stripRows;
    }

    const pixelView = new DataView(rawPixels.buffer, rawPixels.byteOffset, rawPixels.byteLength);
    const readSample8 = (sampleIdx: number): number =>
      bytesPerSample === 1
        ? rawPixels[sampleIdx]!
        : Math.round(pixelView.getUint16(sampleIdx * 2, littleEndian) / 257);

    const hasAlpha = extraSamples.length > 0 || samplesPerPixel === 2 || samplesPerPixel === 4;
    const rgba = new Uint8ClampedArray(width * height * 4);
    const paletteLen = colorMap ? Math.floor(colorMap.length / 3) : 0;
    for (let px = 0; px < width * height; px += 1) {
      const base = px * samplesPerPixel;
      const out = px * 4;
      if (photometric === 3 && colorMap && paletteLen > 0) {
        const idx = readSample8(base);
        rgba[out] = Math.round((colorMap[idx] ?? 0) / 257);
        rgba[out + 1] = Math.round((colorMap[paletteLen + idx] ?? 0) / 257);
        rgba[out + 2] = Math.round((colorMap[paletteLen * 2 + idx] ?? 0) / 257);
      } else if (photometric === 2 && samplesPerPixel >= 3) {
        rgba[out] = readSample8(base);
        rgba[out + 1] = readSample8(base + 1);
        rgba[out + 2] = readSample8(base + 2);
      } else {
        const rawGray = readSample8(base);
        // WhiteIsZero (photometric 0) inverts the gray channel only — never the alpha channel.
        const gray = photometric === 0 ? 255 - rawGray : rawGray;
        rgba[out] = gray;
        rgba[out + 1] = gray;
        rgba[out + 2] = gray;
      }
      rgba[out + 3] = hasAlpha ? readSample8(base + samplesPerPixel - 1) : 255;
    }

    pages.push({
      index: pages.length,
      width,
      height,
      orientation,
      photometric,
      bitsPerSample,
      compression,
      samplesPerPixel,
      exif,
      rgba,
    });
    ifdOffset = view.getUint32(ifdOffset + 2 + count * 12, littleEndian);
  }
  if (pages.length === 0) throw new Error("TIFF file contains no readable image pages.");
  return { pages };
}
