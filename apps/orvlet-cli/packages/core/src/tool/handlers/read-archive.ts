// Read for archives (specs/document-reading.md "Archives and SQLite databases"): a listing of the
// entries of a ZIP or tar archive. Member contents are never decompressed or returned; a .tar.gz is
// decompressed in memory only to walk its headers. The listing is not the file's bytes, so it never
// enters the read-file state.

import { basename } from "node:path";
import { gunzipSync } from "node:zlib";

export const ARCHIVE_READ_MAX_INPUT_BYTES = 64 * 1024 * 1024;
export const ARCHIVE_MAX_LISTED_ENTRIES = 10_000;
export const TAR_GZ_MAX_EXPANDED_BYTES = 256 * 1024 * 1024;

export type ArchiveKind = "zip" | "tar" | "tar.gz";

export class ArchiveReadError extends Error {}

export interface ArchiveEntry {
  path: string;
  size: number;
  kind: "file" | "directory" | "symlink" | "link" | "other";
  linkTarget?: string;
}

const ZIP_EXTENSIONS = [".zip", ".jar", ".war", ".whl"];

export function archiveKind(filePath: string): ArchiveKind | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  if (lower.endsWith(".tar")) return "tar";
  if (ZIP_EXTENSIONS.some((extension) => lower.endsWith(extension))) return "zip";
  return null;
}

const ARCHIVE_KIND_LABEL: Readonly<Record<ArchiveKind, string>> = {
  zip: "ZIP archive",
  tar: "tar archive",
  "tar.gz": "gzip-compressed tar archive",
};

function readUint16(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) + bytes[offset + 3]! * 0x1000000;
}

/** Entries of a ZIP archive from its central directory. */
export function listZipArchive(bytes: Uint8Array): { entries: ArchiveEntry[]; total: number } {
  const minimum = Math.max(0, bytes.length - 0xffff - 22);
  let end = -1;
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (readUint32(bytes, offset) === 0x06054b50) {
      end = offset;
      break;
    }
  }
  if (end < 0) throw new ArchiveReadError("The file is not a valid ZIP archive (no ZIP directory).");
  const count = readUint16(bytes, end + 10);
  const directoryOffset = readUint32(bytes, end + 16);
  if (count === 0xffff || directoryOffset === 0xffffffff) {
    throw new ArchiveReadError("ZIP64 archives are not listed by Read. Use `unzip -l` in the shell instead.");
  }
  const entries: ArchiveEntry[] = [];
  const decoder = new TextDecoder();
  let offset = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > bytes.length || readUint32(bytes, offset) !== 0x02014b50) {
      throw new ArchiveReadError("The archive's ZIP directory is damaged.");
    }
    const nameLength = readUint16(bytes, offset + 28);
    const extraLength = readUint16(bytes, offset + 30);
    const commentLength = readUint16(bytes, offset + 32);
    if (offset + 46 + nameLength > bytes.length) {
      throw new ArchiveReadError("The archive's ZIP directory is damaged.");
    }
    if (entries.length < ARCHIVE_MAX_LISTED_ENTRIES) {
      const path = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
      // Upper 16 bits of the external attributes hold the Unix mode when made on Unix.
      const unixMode = Math.floor(readUint32(bytes, offset + 38) / 0x10000);
      const isSymlink = (unixMode & 0o170000) === 0o120000;
      entries.push({
        path,
        size: readUint32(bytes, offset + 24),
        kind: path.endsWith("/") ? "directory" : isSymlink ? "symlink" : "file",
      });
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return { entries, total: count };
}

function tarString(bytes: Uint8Array, offset: number, length: number): string {
  const slice = bytes.subarray(offset, offset + length);
  const zero = slice.indexOf(0);
  return new TextDecoder().decode(zero >= 0 ? slice.subarray(0, zero) : slice);
}

function tarNumber(bytes: Uint8Array, offset: number, length: number): number {
  // GNU base-256 encoding for large sizes: the first byte has its high bit set.
  if ((bytes[offset]! & 0x80) !== 0) {
    let value = bytes[offset]! & 0x7f;
    for (let index = 1; index < length; index += 1) value = value * 256 + bytes[offset + index]!;
    return value;
  }
  const text = tarString(bytes, offset, length).trim();
  if (text === "") return 0;
  const value = Number.parseInt(text, 8);
  if (!Number.isFinite(value) || value < 0) throw new ArchiveReadError("The tar archive has a damaged header.");
  return value;
}

function tarChecksumMatches(bytes: Uint8Array, offset: number): boolean {
  const stored = tarNumber(bytes, offset + 148, 8);
  let sum = 0;
  for (let index = 0; index < 512; index += 1) {
    sum += index >= 148 && index < 156 ? 32 : bytes[offset + index]!;
  }
  return sum === stored;
}

function parsePaxPath(data: Uint8Array): { path?: string; linkpath?: string } {
  const text = new TextDecoder().decode(data);
  const result: { path?: string; linkpath?: string } = {};
  let position = 0;
  while (position < text.length) {
    const space = text.indexOf(" ", position);
    if (space < 0) break;
    const length = Number.parseInt(text.slice(position, space), 10);
    if (!Number.isFinite(length) || length <= 0) break;
    const record = text.slice(space + 1, position + length - 1);
    const equals = record.indexOf("=");
    if (equals > 0) {
      const key = record.slice(0, equals);
      if (key === "path") result.path = record.slice(equals + 1);
      if (key === "linkpath") result.linkpath = record.slice(equals + 1);
    }
    position += length;
  }
  return result;
}

/** Entries of a tar archive from its headers. */
export function listTarArchive(bytes: Uint8Array): { entries: ArchiveEntry[]; total: number } {
  const entries: ArchiveEntry[] = [];
  let total = 0;
  let offset = 0;
  let longName: string | undefined;
  let longLink: string | undefined;
  let pax: { path?: string; linkpath?: string } = {};
  let sawHeader = false;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    if (!tarChecksumMatches(bytes, offset)) {
      throw new ArchiveReadError(
        sawHeader ? "The tar archive has a damaged header." : "The file is not a valid tar archive.",
      );
    }
    sawHeader = true;
    const size = tarNumber(bytes, offset + 124, 12);
    const type = String.fromCharCode(bytes[offset + 156]!);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) throw new ArchiveReadError("The tar archive is truncated.");
    const next = dataStart + Math.ceil(size / 512) * 512;
    if (type === "L" || type === "K") {
      const value = tarString(bytes, dataStart, size);
      if (type === "L") longName = value;
      else longLink = value;
      offset = next;
      continue;
    }
    if (type === "x") {
      pax = parsePaxPath(bytes.subarray(dataStart, dataEnd));
      offset = next;
      continue;
    }
    if (type === "g") {
      offset = next;
      continue;
    }
    const magic = tarString(bytes, offset + 257, 6);
    const prefix = magic.startsWith("ustar") ? tarString(bytes, offset + 345, 155) : "";
    const name = tarString(bytes, offset, 100);
    const path = pax.path ?? longName ?? (prefix ? `${prefix}/${name}` : name);
    const linkTarget = pax.linkpath ?? longLink ?? tarString(bytes, offset + 157, 100);
    const kind: ArchiveEntry["kind"] =
      type === "5"
        ? "directory"
        : type === "2"
          ? "symlink"
          : type === "1"
            ? "link"
            : type === "0" || type === "\0" || type === "7"
              ? "file"
              : "other";
    total += 1;
    if (entries.length < ARCHIVE_MAX_LISTED_ENTRIES) {
      entries.push({
        path: kind === "directory" && !path.endsWith("/") ? `${path}/` : path,
        size: kind === "file" ? size : 0,
        kind,
        ...((kind === "symlink" || kind === "link") && linkTarget ? { linkTarget } : {}),
      });
    }
    longName = undefined;
    longLink = undefined;
    pax = {};
    offset = next;
  }
  if (!sawHeader && bytes.length > 0 && !bytes.every((byte) => byte === 0)) {
    throw new ArchiveReadError("The file is not a valid tar archive.");
  }
  return { entries, total };
}

export function gunzipTarBytes(bytes: Uint8Array): Uint8Array {
  try {
    return gunzipSync(bytes, { maxOutputLength: TAR_GZ_MAX_EXPANDED_BYTES });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError) {
      throw new ArchiveReadError(
        `The archive expands beyond ${TAR_GZ_MAX_EXPANDED_BYTES / 1024 / 1024} MiB. Use \`tar -tzf\` in the shell instead.`,
      );
    }
    throw new ArchiveReadError("The file is not a valid gzip-compressed archive.");
  }
}

const sizeFormat = new Intl.NumberFormat("en-US");

/** The listing text for an archive's bytes. */
export function archiveListingText(bytes: Uint8Array, kind: ArchiveKind): string {
  const listing =
    kind === "zip" ? listZipArchive(bytes) : listTarArchive(kind === "tar.gz" ? gunzipTarBytes(bytes) : bytes);
  const files = listing.entries.filter((entry) => entry.kind === "file");
  const folders = listing.entries.filter((entry) => entry.kind === "directory").length;
  const totalSize = files.reduce((sum, entry) => sum + entry.size, 0);
  const lines = [
    `${ARCHIVE_KIND_LABEL[kind]}: ${sizeFormat.format(listing.total)} ${listing.total === 1 ? "entry" : "entries"} ` +
      `(${sizeFormat.format(files.length)} files, ${sizeFormat.format(folders)} folders listed, ` +
      `${sizeFormat.format(totalSize)} bytes uncompressed).`,
    "",
  ];
  for (const entry of listing.entries) {
    const size = entry.kind === "file" ? sizeFormat.format(entry.size).padStart(12) : "".padStart(12);
    const suffix = entry.linkTarget ? ` -> ${entry.linkTarget}` : "";
    lines.push(`${size}  ${entry.path}${suffix}`);
  }
  if (listing.total > listing.entries.length) {
    lines.push("", `${sizeFormat.format(listing.total - listing.entries.length)} more entries are not listed.`);
  }
  return lines.join("\n");
}

export function archiveSourceNotice(filePath: string, kind: ArchiveKind): string {
  return (
    `Listing of ${basename(filePath)} (${ARCHIVE_KIND_LABEL[kind]}); the entries' contents are not included. ` +
    "To read an entry, extract it with a shell command."
  );
}
