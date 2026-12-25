import { randomBytes } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// Chromium's MediaRecorder writes a live WebM: the Segment has an unknown size and its Info element
// has no Duration, so players cannot show the length or seek. After a recording stops, Orvlet adds
// the Duration it measured (specs/browser-use.md, "Video recording status"). Pure byte handling;
// nothing is re-encoded.

const EBML_HEADER_ID = 0x1a45dfa3;
const SEGMENT_ID = 0x18538067;
const INFO_ID = 0x1549a966;
const DURATION_ID = 0x4489;
const TIMECODE_SCALE_ID = 0x2ad7b1;
/** Recordings larger than this are left as recorded (the editor reads the whole file). */
export const WEBM_DURATION_MAX_FILE_BYTES = 2 * 1024 ** 3;

interface Element {
  id: number;
  idLength: number;
  size: number | null;
  sizeLength: number;
  dataStart: number;
}

function readId(bytes: Uint8Array, offset: number): { id: number; length: number } | null {
  const first = bytes[offset];
  if (first === undefined) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 4 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 4 || offset + length > bytes.length) return null;
  let id = 0;
  for (let index = 0; index < length; index += 1) id = id * 256 + bytes[offset + index]!;
  return { id, length };
}

function readSize(bytes: Uint8Array, offset: number): { size: number | null; length: number } | null {
  const first = bytes[offset];
  if (first === undefined) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > bytes.length) return null;
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let index = 1; index < length; index += 1) {
    const byte = bytes[offset + index]!;
    if (byte !== 0xff) allOnes = false;
    value = value * 256 + byte;
  }
  return { size: allOnes ? null : value, length };
}

function readElement(bytes: Uint8Array, offset: number): Element | null {
  const id = readId(bytes, offset);
  if (!id) return null;
  const size = readSize(bytes, offset + id.length);
  if (!size) return null;
  return {
    id: id.id,
    idLength: id.length,
    size: size.size,
    sizeLength: size.length,
    dataStart: offset + id.length + size.length,
  };
}

function eightByteSize(size: number): Uint8Array {
  const out = new Uint8Array(8);
  out[0] = 0x01;
  let value = size;
  for (let index = 7; index >= 1; index -= 1) {
    out[index] = value % 256;
    value = Math.floor(value / 256);
  }
  return out;
}

/**
 * Returns the WebM with a Duration (in TimecodeScale units, from `durationMs`) in its Segment Info, or
 * null when the file is not a WebM this can safely edit (no Info, Info of unknown size, or a
 * Duration already present).
 */
export function withWebmDuration(input: Uint8Array, durationMs: number): Uint8Array | null {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  const header = readElement(input, 0);
  if (!header || header.id !== EBML_HEADER_ID || header.size === null) return null;
  if (header.dataStart + header.size > input.length) return null;
  const segment = readElement(input, header.dataStart + header.size);
  if (!segment || segment.id !== SEGMENT_ID) return null;
  // A declared size must fit in the file.
  if (segment.size !== null && segment.dataStart + segment.size > input.length) return null;
  // Find Info among the Segment's first children.
  let offset = segment.dataStart;
  const segmentEnd = segment.size === null ? input.length : segment.dataStart + segment.size;
  while (offset < segmentEnd) {
    const child = readElement(input, offset);
    if (!child || child.size === null) return null;
    const childEnd = child.dataStart + child.size;
    if (childEnd > segmentEnd) return null;
    if (child.id !== INFO_ID) {
      offset = childEnd;
      continue;
    }
    let timecodeScale = 1_000_000;
    let inner = child.dataStart;
    while (inner < childEnd) {
      const field = readElement(input, inner);
      if (!field || field.size === null) return null;
      if (field.dataStart + field.size > childEnd) return null;
      if (field.id === DURATION_ID) return null;
      if (field.id === TIMECODE_SCALE_ID) {
        if (field.size > 8) return null;
        let value = 0;
        for (let index = 0; index < field.size; index += 1) value = value * 256 + input[field.dataStart + index]!;
        if (value > 0) timecodeScale = value;
      }
      inner = field.dataStart + field.size;
    }
    const duration = new Uint8Array(11);
    duration[0] = 0x44;
    duration[1] = 0x89;
    duration[2] = 0x88; // size 8
    new DataView(duration.buffer).setFloat64(3, (durationMs * 1_000_000) / timecodeScale);
    const newInfoSize = child.size + duration.length;
    const idBytes = input.subarray(offset, offset + child.idLength);
    const parts = [
      input.subarray(0, offset),
      idBytes,
      eightByteSize(newInfoSize),
      input.subarray(child.dataStart, childEnd),
      duration,
      input.subarray(childEnd),
    ];
    // A known Segment size grows with the Info element.
    const grow = 8 - child.sizeLength + duration.length;
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let position = 0;
    for (const part of parts) {
      out.set(part, position);
      position += part.length;
    }
    if (segment.size !== null) {
      const sizeOffset = segment.dataStart - segment.sizeLength;
      if (segment.sizeLength !== 8) return null;
      out.set(eightByteSize(segment.size + grow), sizeOffset);
    }
    return out;
  }
  return null;
}

/**
 * Adds the measured duration to a recorded WebM file; returns whether it was written. The new file
 * is written beside the recording and renamed over it, so an interrupted write leaves the
 * recording as it was.
 */
export async function writeWebmDuration(path: string, durationMs: number, maxFileBytes = WEBM_DURATION_MAX_FILE_BYTES): Promise<boolean> {
  if ((await stat(path)).size > maxFileBytes) return false;
  const bytes = new Uint8Array(await readFile(path));
  const updated = withWebmDuration(bytes, durationMs);
  if (!updated) return false;
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await writeFile(temp, updated, { flag: "wx" });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return true;
}
