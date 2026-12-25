// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bounded pure-TypeScript ZIP, TAR, and GZIP reader using Web DecompressionStream
// (specs/file-preview.md, row 3293). Works identically in browser and Node without native deps.

export const EXTENDED_PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
export const ARCHIVE_MAX_ENTRIES = 2048;
export const ARCHIVE_MAX_RATIO = 200;
export const ARCHIVE_ENTRY_MAX_BYTES = 8 * 1024 * 1024;

export interface ArchivePreviewEntry {
  readonly path: string;
  readonly size: number;
  readonly directory: boolean;
  readonly modified: string | null;
}

export interface ArchivePreviewBundle {
  readonly format: "zip" | "tar" | "gzip";
  readonly entries: readonly ArchivePreviewEntry[];
  /** The desktop worker ties the lifetime of the read to the current entry selection. */
  readonly readEntry: (path: string, signal?: AbortSignal) => Promise<Uint8Array>;
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) +
    bytes[offset + 3]! * 0x1000000
  );
}

function decodeDosDateTime(dosDate: number, dosTime: number): string | null {
  if (dosDate === 0 && dosTime === 0) return null;
  const year = 1980 + ((dosDate >> 9) & 0x7f);
  const month = ((dosDate >> 5) & 0x0f) - 1;
  const day = dosDate & 0x1f;
  const hours = (dosTime >> 11) & 0x1f;
  const minutes = (dosTime >> 5) & 0x3f;
  const seconds = (dosTime & 0x1f) * 2;
  const date = new Date(Date.UTC(year, month, day, hours, minutes, seconds));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export async function decompressStreamBounded(
  bytes: Uint8Array,
  format: "deflate-raw" | "deflate" | "gzip",
  maxBytes: number,
  maxRatio = ARCHIVE_MAX_RATIO,
): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream(format));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const ratioCap = Math.max(64 * 1024, bytes.byteLength * maxRatio);
  const hardLimit = Math.min(maxBytes, ratioCap);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > hardLimit) {
        throw new Error("Archive expands beyond preview safety limits.");
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

interface ZipDirectoryRecord {
  readonly path: string;
  readonly method: number;
  readonly flags: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly directory: boolean;
  readonly modified: string | null;
}

export function listBoundedZipRecords(bytes: Uint8Array): ZipDirectoryRecord[] {
  if (bytes.byteLength > EXTENDED_PREVIEW_MAX_BYTES) {
    throw new Error("Archive exceeds the 25 MiB preview limit.");
  }
  const minOffset = Math.max(0, bytes.byteLength - 0xffff - 22);
  let eocd = -1;
  for (let offset = bytes.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (readUint32LE(bytes, offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error("The file is not a valid ZIP archive.");
  const count = readUint16LE(bytes, eocd + 10);
  const dirOffset = readUint32LE(bytes, eocd + 16);
  if (count === 0xffff || dirOffset === 0xffffffff) {
    throw new Error("ZIP64 archives are not supported in preview.");
  }
  if (count > ARCHIVE_MAX_ENTRIES) {
    throw new Error(`Archive exceeds the ${ARCHIVE_MAX_ENTRIES}-entry preview limit.`);
  }
  const records: ZipDirectoryRecord[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let offset = dirOffset;
  let totalUncompressed = 0;
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > bytes.byteLength || readUint32LE(bytes, offset) !== 0x02014b50) {
      throw new Error("The ZIP central directory is damaged.");
    }
    const flags = readUint16LE(bytes, offset + 8);
    if ((flags & 1) !== 0) throw new Error("Encrypted ZIP archives cannot be previewed.");
    const method = readUint16LE(bytes, offset + 10);
    const dosTime = readUint16LE(bytes, offset + 12);
    const dosDate = readUint16LE(bytes, offset + 14);
    const compressedSize = readUint32LE(bytes, offset + 20);
    const uncompressedSize = readUint32LE(bytes, offset + 24);
    const nameLen = readUint16LE(bytes, offset + 28);
    const extraLen = readUint16LE(bytes, offset + 30);
    const commentLen = readUint16LE(bytes, offset + 32);
    const localHeaderOffset = readUint32LE(bytes, offset + 42);
    if (offset + 46 + nameLen > bytes.byteLength) {
      throw new Error("The ZIP directory entry is truncated.");
    }
    const path = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    if (uncompressedSize > EXTENDED_PREVIEW_MAX_BYTES) {
      throw new Error("Archive entry exceeds preview size limits.");
    }
    if (compressedSize > 0 && uncompressedSize > Math.max(64 * 1024, compressedSize * ARCHIVE_MAX_RATIO)) {
      throw new Error("Archive expansion ratio exceeds preview safety limits.");
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > EXTENDED_PREVIEW_MAX_BYTES) {
      throw new Error("Archive expanded size exceeds preview limits.");
    }
    records.push({
      path,
      method,
      flags,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      directory: path.endsWith("/"),
      modified: decodeDosDateTime(dosDate, dosTime),
    });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return records;
}

export async function readBoundedZipEntry(
  bytes: Uint8Array,
  record: ZipDirectoryRecord,
  maxBytes = ARCHIVE_ENTRY_MAX_BYTES,
): Promise<Uint8Array> {
  if (record.directory) return new Uint8Array(0);
  if (record.uncompressedSize > maxBytes) {
    throw new Error("This archive entry exceeds the preview size limit.");
  }
  const offset = record.localHeaderOffset;
  if (offset + 30 > bytes.byteLength || readUint32LE(bytes, offset) !== 0x04034b50) {
    throw new Error("The ZIP entry header is damaged.");
  }
  const nameLen = readUint16LE(bytes, offset + 26);
  const extraLen = readUint16LE(bytes, offset + 28);
  const dataStart = offset + 30 + nameLen + extraLen;
  if (dataStart + record.compressedSize > bytes.byteLength) {
    throw new Error("The ZIP entry payload is truncated.");
  }
  const raw = bytes.subarray(dataStart, dataStart + record.compressedSize);
  // The central directory can understate the output size, even for a stored entry.
  if (record.method === 0) {
    if (raw.byteLength !== record.uncompressedSize) throw new Error("ZIP entry uncompressed size mismatch.");
    return raw.slice();
  }
  if (record.method === 8) {
    const inflated = await decompressStreamBounded(raw, "deflate-raw", maxBytes, ARCHIVE_MAX_RATIO);
    if (inflated.byteLength !== record.uncompressedSize) {
      throw new Error("ZIP entry uncompressed size mismatch.");
    }
    return inflated;
  }
  throw new Error(`Unsupported ZIP compression method ${record.method}.`);
}

function parseTarEntries(bytes: Uint8Array): {
  entries: ArchivePreviewEntry[];
  files: Map<string, Uint8Array | number>;
} {
  const entries: ArchivePreviewEntry[] = [];
  const files = new Map<string, Uint8Array | number>();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const text = (start: number, len: number) =>
    decoder.decode(bytes.subarray(start, start + len)).split("\0", 1)[0] ?? "";
  const octal = (start: number, len: number) => {
    const raw = text(start, len).trim();
    if (!/^[0-7]*$/u.test(raw)) throw new Error("The TAR numeric header field is invalid.");
    return Number.parseInt(raw || "0", 8);
  };
  let longPath: string | null = null;
  let longLink: string | null = null;
  const globalPax: Record<string, string> = {};
  let localPax: Record<string, string> = {};
  let offset = 0;

  while (offset + 512 <= bytes.byteLength) {
    if (bytes.subarray(offset, offset + 512).every((b) => b === 0)) break;
    if (entries.length >= ARCHIVE_MAX_ENTRIES) {
      throw new Error(`Archive exceeds the ${ARCHIVE_MAX_ENTRIES}-entry preview limit.`);
    }
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) {
      checksum += i >= 148 && i < 156 ? 32 : bytes[offset + i]!;
    }
    if (checksum !== octal(offset + 148, 8)) {
      throw new Error("The TAR archive header checksum is invalid.");
    }
    const type = text(offset + 156, 1);
    const isMeta = type === "L" || type === "K" || type === "x" || type === "g";
    const attrs: Record<string, string> = isMeta ? {} : { ...globalPax, ...localPax };
    const size = attrs.size ? Number(attrs.size) : octal(offset + 124, 12);
    const prefix =
      text(offset + 257, 6) === "ustar" && text(offset + 263, 2) === "00"
        ? text(offset + 345, 155)
        : "";
    const path = attrs.path || longPath || [prefix, text(offset, 100)].filter(Boolean).join("/");
    const linkpath = attrs.linkpath ?? longLink ?? text(offset + 157, 100);
    if (!isMeta) {
      longPath = null;
      longLink = null;
      localPax = {};
    }
    if (
      path.length > 1024 ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > EXTENDED_PREVIEW_MAX_BYTES ||
      offset + 512 + size > bytes.byteLength
    ) {
      throw new Error("A TAR archive entry is damaged or exceeds limits.");
    }
    const content = bytes.subarray(offset + 512, offset + 512 + size);
    if (type === "L") {
      longPath = decoder.decode(content).replace(/\0.*$/su, "");
    } else if (type === "K") {
      longLink = decoder.decode(content).replace(/\0.*$/su, "");
    } else if (type === "x" || type === "g") {
      if (size > 65_536) throw new Error("TAR PAX metadata exceeds limits.");
      let cursor = 0;
      while (cursor < content.length) {
        const sep = content.indexOf(32, cursor);
        if (sep < cursor || sep - cursor > 10) throw new Error("TAR PAX metadata is damaged.");
        const lenStr = decoder.decode(content.subarray(cursor, sep));
        const len = Number(lenStr);
        const end = cursor + len;
        if (!/^[1-9]\d*$/u.test(lenStr) || end > content.length || end <= sep + 1 || content[end - 1] !== 10) {
          throw new Error("TAR PAX metadata record is invalid.");
        }
        const record = decoder.decode(content.subarray(sep + 1, end - 1));
        const eq = record.indexOf("=");
        if (eq < 1) throw new Error("TAR PAX key/value is invalid.");
        const key = record.slice(0, eq);
        const value = record.slice(eq + 1);
        if (key === "path" || key === "linkpath" || key === "size" || key === "mtime") {
          if (type === "x") localPax[key] = value;
          else if (value || key === "linkpath") globalPax[key] = value;
          else delete globalPax[key];
        }
        cursor = end;
      }
    } else if (type === "" || type === "0" || type === "5" || (type === "1" && linkpath && files.has(linkpath))) {
      const mtimeMs = (attrs.mtime ? Number(attrs.mtime) : octal(offset + 136, 12)) * 1000;
      const date = new Date(mtimeMs);
      const linked = type === "1" ? files.get(linkpath) : undefined;
      entries.push({
        path,
        size: typeof linked === "number" ? linked : (linked?.byteLength ?? size),
        directory: type === "5",
        modified: Number.isNaN(date.getTime()) ? null : date.toISOString(),
      });
      if (type === "5") {
        files.delete(path);
      } else {
        files.set(path, linked ?? (size > ARCHIVE_ENTRY_MAX_BYTES ? size : content.slice()));
      }
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (entries.length === 0) throw new Error("This archive has no readable entries.");
  return { entries, files };
}

/** Opens a ZIP, JAR, TAR, GZ, or TGZ buffer for bounded read-only browsing and entry reading. */
export async function inspectArchivePreview(
  bytes: Uint8Array,
  fileName: string,
): Promise<ArchivePreviewBundle> {
  if (bytes.byteLength > EXTENDED_PREVIEW_MAX_BYTES) {
    throw new Error("Archive exceeds the 25 MiB preview limit.");
  }
  const lower = fileName.toLowerCase();
  const isZipMagic =
    bytes.byteLength >= 4 &&
    (readUint32LE(bytes, 0) === 0x04034b50 || readUint32LE(bytes, 0) === 0x06054b50);
  if (lower.endsWith(".zip") || lower.endsWith(".jar") || isZipMagic) {
    const records = listBoundedZipRecords(bytes);
    const byPath = new Map(records.map((record) => [record.path, record]));
    return {
      format: "zip",
      entries: records.map((record) => ({
        path: record.path,
        size: record.uncompressedSize,
        directory: record.directory,
        modified: record.modified,
      })),
      readEntry: async (path: string, signal?: AbortSignal) => {
        signal?.throwIfAborted();
        const record = byPath.get(path);
        if (!record) throw new Error(`Archive entry "${path}" was not found.`);
        return readBoundedZipEntry(bytes, record);
      },
    };
  }
  const isGzipMagic = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (lower.endsWith(".gz") || lower.endsWith(".tgz") || isGzipMagic) {
    const expanded = await decompressStreamBounded(bytes, "gzip", EXTENDED_PREVIEW_MAX_BYTES);
    const stripped = fileName.replace(/\.gz$/iu, "") || "contents";
    if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz") || stripped.toLowerCase().endsWith(".tar")) {
      const parsed = parseTarEntries(expanded);
      return {
        format: "tar",
        entries: parsed.entries,
        readEntry: async (path: string, signal?: AbortSignal) => {
          signal?.throwIfAborted();
          const item = parsed.files.get(path);
          if (item === undefined) throw new Error(`Archive entry "${path}" was not found.`);
          if (typeof item === "number") throw new Error("This archive entry exceeds the 8 MiB preview limit.");
          return item;
        },
      };
    }
    return {
      format: "gzip",
      entries: [{ path: stripped, size: expanded.byteLength, directory: false, modified: null }],
      readEntry: async (path: string, signal?: AbortSignal) => {
        signal?.throwIfAborted();
        if (path !== stripped) throw new Error(`Archive entry "${path}" was not found.`);
        if (expanded.byteLength > ARCHIVE_ENTRY_MAX_BYTES) {
          throw new Error("This archive entry exceeds the 8 MiB preview limit.");
        }
        return expanded;
      },
    };
  }
  const parsed = parseTarEntries(bytes);
  return {
    format: "tar",
    entries: parsed.entries,
    readEntry: async (path: string, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      const item = parsed.files.get(path);
      if (item === undefined) throw new Error(`Archive entry "${path}" was not found.`);
      if (typeof item === "number") throw new Error("This archive entry exceeds the 8 MiB preview limit.");
      return item;
    },
  };
}
