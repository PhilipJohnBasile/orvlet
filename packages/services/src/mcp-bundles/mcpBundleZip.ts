// Minimal ZIP reader for MCP Bundles (specs/mcp-bundles.md): central directory, stored and
// deflated entries, and the detached MCPB signature block appended after the archive. Every entry
// path is validated before anything is written, and targets are re-checked against the root.
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { crc32, inflateRaw, inflateRawSync } from "node:zlib";

export const MCP_BUNDLE_MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;
export const MCP_BUNDLE_MAX_UNPACKED_BYTES = 500 * 1024 * 1024;
export const MCP_BUNDLE_MAX_ENTRIES = 20_000;
export const MCP_BUNDLE_MAX_FILE_BYTES = 100 * 1024 * 1024;
const MANIFEST_MAX_BYTES = 1024 * 1024;

const SIGNATURE_HEADER = Buffer.from("MCPB_SIG_V1", "utf8");
const SIGNATURE_FOOTER = Buffer.from("MCPB_SIG_END", "utf8");

export interface McpBundleZipEntry {
  path: string;
  kind: "file" | "directory";
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  executable: boolean;
}

export interface McpBundleSignatureBlock {
  /** DER PKCS#7 SignedData. */
  pkcs7: Buffer;
  /** Length of the whole block (header, length, signature, footer). */
  blockLength: number;
}

export interface McpBundleArchive {
  /** Archive bytes without the signature block (what the signature covers). */
  zip: Buffer;
  signature?: McpBundleSignatureBlock;
  /** A block that starts like a signature but cannot be parsed. */
  malformedSignature?: string;
  entries: McpBundleZipEntry[];
  unpackedBytes: number;
}

export class McpBundleArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpBundleArchiveError";
  }
}

function splitSignature(bytes: Buffer): Pick<McpBundleArchive, "zip" | "signature" | "malformedSignature"> {
  const footerIndex = bytes.length - SIGNATURE_FOOTER.length;
  if (footerIndex < 0 || !bytes.subarray(footerIndex).equals(SIGNATURE_FOOTER)) {
    return { zip: bytes };
  }
  const headerIndex = bytes.lastIndexOf(SIGNATURE_HEADER, footerIndex);
  if (headerIndex < 0 || headerIndex + SIGNATURE_HEADER.length + 4 > footerIndex) {
    return { zip: bytes, malformedSignature: "The signature block has no header." };
  }
  const length = bytes.readUInt32LE(headerIndex + SIGNATURE_HEADER.length);
  const start = headerIndex + SIGNATURE_HEADER.length + 4;
  if (start + length !== footerIndex) {
    return { zip: bytes.subarray(0, headerIndex), malformedSignature: "The signature block length does not match." };
  }
  return {
    zip: bytes.subarray(0, headerIndex),
    signature: { pkcs7: bytes.subarray(start, footerIndex), blockLength: bytes.length - headerIndex },
  };
}

/** Rejects absolute, drive, backslash, NUL, empty, `.` and `..` segments. */
export function normalizeMcpBundleEntryPath(path: string): string {
  const withoutTrailingSlash = path.replace(/\/+$/u, "");
  if (
    !withoutTrailingSlash ||
    path.includes("\0") ||
    path.includes("\\") ||
    posix.isAbsolute(path) ||
    isAbsolute(path) ||
    /^[A-Za-z]:/u.test(path)
  ) {
    throw new McpBundleArchiveError(`Unsafe bundle path: ${path}`);
  }
  if (withoutTrailingSlash.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new McpBundleArchiveError(`Unsafe bundle path: ${path}`);
  }
  return withoutTrailingSlash;
}

/** Resolves an entry under `root`, refusing anything that would leave it. */
export function resolveMcpBundleEntryTarget(root: string, entryPath: string): string {
  const base = resolve(root);
  const target = resolve(base, ...entryPath.split("/"));
  const rel = relative(base, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new McpBundleArchiveError(`Unsafe bundle path: ${entryPath}`);
  }
  return target;
}

function findEndOfCentralDirectory(zip: Buffer): number {
  const minimum = Math.max(0, zip.length - 22 - 0xffff);
  for (let offset = zip.length - 22; offset >= minimum; offset -= 1) {
    if (zip.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new McpBundleArchiveError("This file is not a ZIP archive (no end of central directory).");
}

/** Parses the archive and validates every entry without extracting anything. */
export function readMcpBundleArchive(bytes: Buffer, options: { strictReadOnly?: boolean } = {}): McpBundleArchive {
  if (bytes.length > MCP_BUNDLE_MAX_ARCHIVE_BYTES) {
    throw new McpBundleArchiveError(`The bundle is larger than ${MCP_BUNDLE_MAX_ARCHIVE_BYTES / 1024 / 1024} MiB.`);
  }
  const split = splitSignature(bytes);
  const zip = split.zip;
  if (zip.length < 22) throw new McpBundleArchiveError("This file is not a ZIP archive.");
  const eocd = findEndOfCentralDirectory(zip);
  const entryCount = zip.readUInt16LE(eocd + 10);
  const directorySize = zip.readUInt32LE(eocd + 12);
  const directoryOffset = zip.readUInt32LE(eocd + 16);
  if (zip.readUInt16LE(eocd + 4) !== 0 || zip.readUInt16LE(eocd + 6) !== 0) {
    throw new McpBundleArchiveError("Multi-part ZIP archives are not supported.");
  }
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new McpBundleArchiveError("ZIP64 archives are not supported.");
  }
  if (entryCount > MCP_BUNDLE_MAX_ENTRIES) {
    throw new McpBundleArchiveError(`The bundle has more than ${MCP_BUNDLE_MAX_ENTRIES} entries.`);
  }
  if (directoryOffset + directorySize > eocd) {
    throw new McpBundleArchiveError("The ZIP central directory is out of range.");
  }
  if (options.strictReadOnly && (
    eocd + 22 + zip.readUInt16LE(eocd + 20) !== zip.length ||
    zip.readUInt16LE(eocd + 8) !== entryCount || directoryOffset + directorySize !== eocd
  )) throw new McpBundleArchiveError("The ZIP directory layout is ambiguous.");
  const ranges: Array<[number, number]> = [];
  const entries: McpBundleZipEntry[] = [];
  const seen = new Set<string>();
  let unpackedBytes = 0;
  let cursor = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > eocd || zip.readUInt32LE(cursor) !== 0x02014b50) {
      throw new McpBundleArchiveError("The ZIP central directory is corrupt.");
    }
    const versionMadeBy = zip.readUInt16LE(cursor + 4);
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const entryCrc = zip.readUInt32LE(cursor + 16);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const externalAttributes = zip.readUInt32LE(cursor + 38);
    const localHeaderOffset = zip.readUInt32LE(cursor + 42);
    const nameBytes = zip.subarray(cursor + 46, cursor + 46 + nameLength);
    if (options.strictReadOnly && cursor + 46 + nameLength + extraLength + commentLength > directoryOffset + directorySize)
      throw new McpBundleArchiveError("The ZIP directory entry is truncated.");
    const rawName = options.strictReadOnly ? new TextDecoder("utf-8", { fatal: true }).decode(nameBytes) : nameBytes.toString("utf8");
    if (options.strictReadOnly) {
      const offset = localHeaderOffset;
      if (offset + 30 > directoryOffset || zip.readUInt32LE(offset) !== 0x04034b50 ||
        zip.readUInt16LE(offset + 6) !== flags || zip.readUInt16LE(offset + 8) !== method || (flags & 0x41) !== 0)
        throw new McpBundleArchiveError("A ZIP local header disagrees with its directory.");
      if (!(flags & 0x8) && (zip.readUInt32LE(offset + 14) !== entryCrc ||
        zip.readUInt32LE(offset + 18) !== compressedSize || zip.readUInt32LE(offset + 22) !== uncompressedSize))
        throw new McpBundleArchiveError("A ZIP local header size or checksum disagrees with its directory.");
      const localNameLength = zip.readUInt16LE(offset + 26);
      const start = offset + 30 + localNameLength + zip.readUInt16LE(offset + 28);
      const end = start + compressedSize;
      if (!zip.subarray(offset + 30, offset + 30 + localNameLength).equals(nameBytes) || end > directoryOffset)
        throw new McpBundleArchiveError("A ZIP entry name or data range is ambiguous.");
      ranges.push([offset, end]);
    }
    cursor += 46 + nameLength + extraLength + commentLength;

    if ((flags & 0x1) !== 0) throw new McpBundleArchiveError(`Encrypted entries are not supported: ${rawName}`);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new McpBundleArchiveError("ZIP64 archives are not supported.");
    }
    // macOS Finder metadata is not part of the bundle.
    if (!options.strictReadOnly && rawName.startsWith("__MACOSX/")) continue;
    const path = normalizeMcpBundleEntryPath(rawName);
    const unixMode = versionMadeBy >>> 8 === 3 ? (externalAttributes >>> 16) & 0xffff : 0;
    const fileType = unixMode & 0o170000;
    if (fileType === 0o120000) throw new McpBundleArchiveError(`Symbolic links are not supported: ${rawName}`);
    if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
      throw new McpBundleArchiveError(`Unsupported entry type: ${rawName}`);
    }
    const kind = fileType === 0o040000 || rawName.endsWith("/") ? "directory" : "file";
    if (kind === "file") {
      if (method !== 0 && method !== 8) {
        throw new McpBundleArchiveError(`Unsupported compression method ${method}: ${rawName}`);
      }
      if (uncompressedSize > MCP_BUNDLE_MAX_FILE_BYTES) {
        throw new McpBundleArchiveError(`An entry is larger than ${MCP_BUNDLE_MAX_FILE_BYTES / 1024 / 1024} MiB: ${rawName}`);
      }
      unpackedBytes += uncompressedSize;
      if (unpackedBytes > MCP_BUNDLE_MAX_UNPACKED_BYTES) {
        throw new McpBundleArchiveError(`The bundle unpacks to more than ${MCP_BUNDLE_MAX_UNPACKED_BYTES / 1024 / 1024} MiB.`);
      }
    }
    const key = path.toLowerCase();
    if (kind === "file" && seen.has(key)) throw new McpBundleArchiveError(`Duplicate entry: ${rawName}`);
    seen.add(key);
    entries.push({
      path,
      kind,
      method,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      executable: kind === "file" && (unixMode & 0o111) !== 0,
    });
  }
  if (options.strictReadOnly) {
    if (cursor !== directoryOffset + directorySize) throw new McpBundleArchiveError("The ZIP directory length disagrees with its entries.");
    ranges.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < ranges.length; i++)
      if (ranges[i]![0] < ranges[i - 1]![1]) throw new McpBundleArchiveError("ZIP entry data ranges overlap.");
  }
  return { ...split, entries, unpackedBytes };
}

/** Reads and checks one file entry's bytes. */
function compressedEntry(archive: McpBundleArchive, entry: McpBundleZipEntry): Buffer {
  const zip = archive.zip;
  const offset = entry.localHeaderOffset;
  if (offset + 30 > zip.length || zip.readUInt32LE(offset) !== 0x04034b50) {
    throw new McpBundleArchiveError(`Corrupt local header: ${entry.path}`);
  }
  const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
  const end = start + entry.compressedSize;
  if (end > zip.length) throw new McpBundleArchiveError(`Truncated entry: ${entry.path}`);
  return zip.subarray(start, end);
}

function checkedEntry(data: Buffer, entry: McpBundleZipEntry): Buffer {
  if (data.length !== entry.uncompressedSize || crc32(data) >>> 0 !== entry.crc32 >>> 0) {
    throw new McpBundleArchiveError(`Entry is corrupt (size or CRC mismatch): ${entry.path}`);
  }
  return data;
}

export function readMcpBundleEntry(archive: McpBundleArchive, entry: McpBundleZipEntry): Buffer {
  const compressed = compressedEntry(archive, entry);
  let data: Buffer;
  try {
    data =
      entry.method === 0
        ? Buffer.from(compressed)
        : inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
  } catch {
    throw new McpBundleArchiveError(`Entry could not be decompressed: ${entry.path}`);
  }
  return checkedEntry(data, entry);
}

/** The same bounded entry validation with asynchronous decompression for larger read-only imports. */
export async function readMcpBundleEntryAsync(archive: McpBundleArchive, entry: McpBundleZipEntry): Promise<Buffer> {
  const compressed = compressedEntry(archive, entry);
  try {
    const data = entry.method === 0 ? Buffer.from(compressed) : await new Promise<Buffer>((resolve, reject) => {
      inflateRaw(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize) }, (error, output) => error ? reject(error) : resolve(output));
    });
    return checkedEntry(data, entry);
  } catch {
    throw new McpBundleArchiveError(`Entry could not be decompressed or failed its integrity check: ${entry.path}`);
  }
}

export function readMcpBundleManifestJson(archive: McpBundleArchive): unknown {
  const entry = archive.entries.find((candidate) => candidate.kind === "file" && candidate.path === "manifest.json");
  if (!entry) throw new McpBundleArchiveError("The bundle has no manifest.json at its root.");
  if (entry.uncompressedSize > MANIFEST_MAX_BYTES) throw new McpBundleArchiveError("manifest.json is too large.");
  const text = readMcpBundleEntry(archive, entry).toString("utf8").replace(/^﻿/u, "");
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new McpBundleArchiveError(`manifest.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Extracts every entry under `root` (which must not exist yet or be empty). */
export async function extractMcpBundleArchive(archive: McpBundleArchive, root: string): Promise<void> {
  await mkdir(root, { recursive: true });
  for (const entry of archive.entries) {
    const target = resolveMcpBundleEntryTarget(root, entry.path);
    if (entry.kind === "directory") {
      await mkdir(target, { recursive: true });
      continue;
    }
    const data = readMcpBundleEntry(archive, entry);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data, { flag: "wx", mode: entry.executable ? 0o755 : 0o644 });
    if (entry.executable) await chmod(target, 0o755);
  }
}
