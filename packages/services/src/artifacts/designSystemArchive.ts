// Design-system package archives (specs/design-systems.md, "Import"). Unlike the MCP Bundle reader,
// which refuses a whole bundle on its first unsafe entry, this reader refuses single entries and
// keeps going, so the import report can name every refused item. Archive-level corruption, ZIP64,
// multi-part archives and the total bounds still refuse the whole archive. Entry bytes go through
// the shared bounded decompression and CRC check of the MCP Bundle reader.
import { DESIGN_SYSTEM_LIMITS } from "@orvlet/shared/design-systems";
import {
  readMcpBundleEntryAsync,
  type McpBundleArchive,
  type McpBundleZipEntry,
} from "../mcp-bundles/mcpBundleZip.js";

export class DesignSystemArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesignSystemArchiveError";
  }
}

export interface DesignSystemArchiveEntry {
  /** Normalized path for accepted entries; a printable form of the raw name for refused ones. */
  path: string;
  refused?: string;
  entry?: McpBundleZipEntry;
}

export interface DesignSystemArchive {
  entries: DesignSystemArchiveEntry[];
  read(entry: DesignSystemArchiveEntry): Promise<Buffer>;
}

function entryPathProblem(name: string): string | null {
  const trimmed = name.replace(/\/+$/u, "");
  if (!trimmed) return "empty name";
  if (name.includes("\0")) return "NUL in name";
  if (name.includes("\\")) return "backslash in name";
  if (name.startsWith("/")) return "absolute path";
  if (/^[A-Za-z]:/u.test(name)) return "drive letter";
  if (trimmed.split("/").some((part) => !part || part === "." || part === "..")) return "path leaves the package";
  return null;
}

function findEndOfCentralDirectory(zip: Buffer): number {
  const minimum = Math.max(0, zip.length - 22 - 0xffff);
  for (let offset = zip.length - 22; offset >= minimum; offset -= 1) {
    if (zip.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new DesignSystemArchiveError("This file is not a ZIP archive.");
}

export function readDesignSystemArchive(zip: Buffer): DesignSystemArchive {
  const limits = DESIGN_SYSTEM_LIMITS;
  if (zip.length > limits.archiveMaxBytes) {
    throw new DesignSystemArchiveError(`The archive is larger than ${limits.archiveMaxBytes / 1024 / 1024} MiB.`);
  }
  if (zip.length < 22) throw new DesignSystemArchiveError("This file is not a ZIP archive.");
  const eocd = findEndOfCentralDirectory(zip);
  const entryCount = zip.readUInt16LE(eocd + 10);
  const directorySize = zip.readUInt32LE(eocd + 12);
  const directoryOffset = zip.readUInt32LE(eocd + 16);
  if (zip.readUInt16LE(eocd + 4) !== 0 || zip.readUInt16LE(eocd + 6) !== 0) {
    throw new DesignSystemArchiveError("Multi-part ZIP archives are not supported.");
  }
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new DesignSystemArchiveError("ZIP64 archives are not supported.");
  }
  if (entryCount > limits.maxEntries) {
    throw new DesignSystemArchiveError(`The archive has more than ${limits.maxEntries} entries.`);
  }
  if (zip.readUInt16LE(eocd + 8) !== entryCount || directoryOffset + directorySize !== eocd) {
    throw new DesignSystemArchiveError("The ZIP directory layout is ambiguous.");
  }
  const entries: DesignSystemArchiveEntry[] = [];
  const ranges: Array<[number, number]> = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let declared = 0;
  let cursor = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > eocd || zip.readUInt32LE(cursor) !== 0x02014b50) {
      throw new DesignSystemArchiveError("The ZIP central directory is corrupt.");
    }
    const versionMadeBy = zip.readUInt16LE(cursor + 4);
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const crc32 = zip.readUInt32LE(cursor + 16);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const next = cursor + 46 + nameLength + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32);
    if (next > eocd) throw new DesignSystemArchiveError("The ZIP central directory is truncated.");
    const externalAttributes = zip.readUInt32LE(cursor + 38);
    const offset = zip.readUInt32LE(cursor + 42);
    const nameBytes = zip.subarray(cursor + 46, cursor + 46 + nameLength);
    cursor = next;
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || offset === 0xffffffff) {
      throw new DesignSystemArchiveError("ZIP64 archives are not supported.");
    }
    // Local header and data range: a disagreement makes the whole layout ambiguous.
    if (offset + 30 > directoryOffset || zip.readUInt32LE(offset) !== 0x04034b50) {
      throw new DesignSystemArchiveError("A ZIP local header is missing.");
    }
    const localNameLength = zip.readUInt16LE(offset + 26);
    const start = offset + 30 + localNameLength + zip.readUInt16LE(offset + 28);
    const end = start + compressedSize;
    if (!zip.subarray(offset + 30, offset + 30 + localNameLength).equals(nameBytes) || end > directoryOffset) {
      throw new DesignSystemArchiveError("A ZIP entry name or data range is ambiguous.");
    }
    ranges.push([offset, end]);

    let name: string;
    try {
      name = decoder.decode(nameBytes);
    } catch {
      entries.push({ path: `(name 0x${nameBytes.toString("hex").slice(0, 64)})`, refused: "name is not valid UTF-8" });
      continue;
    }
    if (name.startsWith("__MACOSX/") || name.endsWith("/.DS_Store") || name === ".DS_Store") continue;
    const unixMode = versionMadeBy >>> 8 === 3 ? (externalAttributes >>> 16) & 0xffff : 0;
    const fileType = unixMode & 0o170000;
    const isDirectory = fileType === 0o040000 || name.endsWith("/");
    const pathProblem = entryPathProblem(name);
    const path = pathProblem ? name.slice(0, 200) : name.replace(/\/+$/u, "");
    if (pathProblem) {
      entries.push({ path, refused: pathProblem });
      continue;
    }
    if (isDirectory) continue;
    let refused: string | undefined;
    if (fileType === 0o120000) refused = "symbolic link";
    else if (fileType !== 0 && fileType !== 0o100000) refused = "not a regular file";
    else if ((flags & 0x1) !== 0) refused = "encrypted entry";
    else if (method !== 0 && method !== 8) refused = `unsupported compression method ${method}`;
    else if (uncompressedSize > limits.fileMaxBytes) refused = `larger than ${limits.fileMaxBytes / 1024 / 1024} MiB`;
    else if (uncompressedSize > Math.max(1024, compressedSize * limits.maxCompressionRatio)) {
      refused = `compression ratio over ${limits.maxCompressionRatio}:1`;
    } else if (!(flags & 0x8) && (zip.readUInt32LE(offset + 14) !== crc32 ||
      zip.readUInt32LE(offset + 18) !== compressedSize || zip.readUInt32LE(offset + 22) !== uncompressedSize)) {
      refused = "local header disagrees with the directory";
    }
    if (refused) {
      entries.push({ path, refused });
      continue;
    }
    declared += uncompressedSize;
    if (declared > limits.unpackedMaxBytes) {
      throw new DesignSystemArchiveError(`The archive unpacks to more than ${limits.unpackedMaxBytes / 1024 / 1024} MiB.`);
    }
    entries.push({
      path,
      entry: { path, kind: "file", method, crc32, compressedSize, uncompressedSize, localHeaderOffset: offset, executable: false },
    });
  }
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i]![0] < ranges[i - 1]![1]) throw new DesignSystemArchiveError("ZIP entry data ranges overlap.");
  }
  // Names that differ only in case are ambiguous on case-insensitive disks: refuse the whole group.
  const groups = new Map<string, DesignSystemArchiveEntry[]>();
  for (const item of entries) {
    if (item.refused) continue;
    const key = item.path.normalize("NFC").toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const item of group) {
      item.refused = "name collides with another entry that differs only in case";
      delete item.entry;
    }
  }
  const archive: McpBundleArchive = { zip, entries: [], unpackedBytes: declared };
  return {
    entries,
    async read(item) {
      if (!item.entry || item.refused) throw new DesignSystemArchiveError(`Refused entry: ${item.path}`);
      return readMcpBundleEntryAsync(archive, item.entry);
    },
  };
}
