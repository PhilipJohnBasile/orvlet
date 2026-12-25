// Safe listing of a zip attachment (row 2503, specs/archive-attachments.md): the central directory is read
// without extracting anything, and the archive is refused when it looks like a bomb or tries to escape.
// Pure functions over a Buffer; no file or network access.

export interface ArchiveEntry {
  name: string;
  compressedBytes: number;
  uncompressedBytes: number;
  isDirectory: boolean;
}

export interface ArchiveLimits {
  maxEntries: number;
  maxTotalUncompressedBytes: number;
  maxCompressionRatio: number;
  maxListedEntries: number;
}

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxEntries: 5_000,
  maxTotalUncompressedBytes: 512 * 1024 * 1024,
  maxCompressionRatio: 200,
  maxListedEntries: 200,
};

const NESTED_ARCHIVE = /\.(zip|jar|7z|rar|tar|tgz|gz|bz2|xz)$/iu;

export type ArchiveAssessment =
  | { ok: true; entries: ArchiveEntry[]; listing: string; totalUncompressedBytes: number }
  | { ok: false; reason: string };

/** Reads the end-of-central-directory record and the central directory entries of a (non-zip64) zip. */
export function readZipCentralDirectory(bytes: Uint8Array): ArchiveEntry[] | undefined {
  const zip = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder("utf-8");
  const searchFrom = Math.max(0, bytes.length - 22 - 0xffff);
  let eocd = -1;
  for (let at = bytes.length - 22; at >= searchFrom; at -= 1) {
    if (zip.getUint32(at, true) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) return undefined;
  const count = zip.getUint16(eocd + 10, true);
  let offset = zip.getUint32(eocd + 16, true);
  const entries: ArchiveEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > bytes.length || zip.getUint32(offset, true) !== 0x02014b50) return undefined;
    const compressedBytes = zip.getUint32(offset + 20, true);
    const uncompressedBytes = zip.getUint32(offset + 24, true);
    const nameLength = zip.getUint16(offset + 28, true);
    const extraLength = zip.getUint16(offset + 30, true);
    const commentLength = zip.getUint16(offset + 32, true);
    if (offset + 46 + nameLength > bytes.length) return undefined;
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    entries.push({ name, compressedBytes, uncompressedBytes, isDirectory: name.endsWith("/") });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Refuses oversize, bomb-like, nested or path-escaping archives; otherwise lists the contents for the model. */
export function assessArchive(zip: Uint8Array, limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS): ArchiveAssessment {
  const entries = readZipCentralDirectory(zip);
  if (!entries) return { ok: false, reason: "This file is not a readable zip archive." };
  if (entries.length > limits.maxEntries) {
    return { ok: false, reason: `The archive holds ${entries.length} entries; the limit is ${limits.maxEntries}.` };
  }
  let total = 0;
  for (const entry of entries) {
    const parts = entry.name.split(/[\\/]/u);
    if (entry.name.startsWith("/") || /^[A-Za-z]:/u.test(entry.name) || parts.includes("..")) {
      return { ok: false, reason: `The archive entry "${entry.name}" points outside the archive folder.` };
    }
    if (!entry.isDirectory && NESTED_ARCHIVE.test(entry.name)) {
      return { ok: false, reason: `The archive contains another archive ("${entry.name}"); nested archives are not opened.` };
    }
    total += entry.uncompressedBytes;
    if (total > limits.maxTotalUncompressedBytes) {
      return { ok: false, reason: `The archive expands to more than ${Math.round(limits.maxTotalUncompressedBytes / 1024 / 1024)} MB.` };
    }
    if (entry.compressedBytes > 0 && entry.uncompressedBytes / entry.compressedBytes > limits.maxCompressionRatio) {
      return { ok: false, reason: `The archive entry "${entry.name}" compresses by more than ${limits.maxCompressionRatio}:1, which looks like an archive bomb.` };
    }
  }
  const listed = entries.slice(0, limits.maxListedEntries).map((entry) => `${entry.isDirectory ? "dir " : "file"} ${entry.name} (${entry.uncompressedBytes} bytes)`);
  const more = entries.length > limits.maxListedEntries ? `\n… and ${entries.length - limits.maxListedEntries} more entries` : "";
  return { ok: true, entries, listing: `${listed.join("\n")}${more}`, totalUncompressedBytes: total };
}

export interface FolderFileEntry {
  /** The path relative to the chosen folder, with `/` separators. */
  path: string;
  sizeBytes: number;
}

export type FolderListingAssessment =
  | { ok: true; listing: string; entryCount: number; totalBytes: number }
  | { ok: false; reason: string };

/**
 * Lists a chosen folder for the model as one attachment (row 2503). Nothing is read: the composer passes the
 * names and sizes Chromium already holds for the picked folder, so a folder with more entries or bytes than the
 * archive limits is refused with a plain message instead of building an unbounded listing.
 */
export function listFolderForAttachment(
  folderName: string,
  files: readonly FolderFileEntry[],
  limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS,
): FolderListingAssessment {
  if (files.length === 0) return { ok: false, reason: `The folder "${folderName}" is empty.` };
  if (files.length > limits.maxEntries) {
    return { ok: false, reason: `The folder holds ${files.length} files; the limit is ${limits.maxEntries}.` };
  }
  let total = 0;
  for (const file of files) {
    const parts = file.path.split("/");
    if (file.path.startsWith("/") || parts.includes("..")) {
      return { ok: false, reason: `The folder entry "${file.path}" points outside the folder.` };
    }
    total += file.sizeBytes;
    if (total > limits.maxTotalUncompressedBytes) {
      return { ok: false, reason: `The folder holds more than ${Math.round(limits.maxTotalUncompressedBytes / 1024 / 1024)} MB.` };
    }
  }
  const sorted = [...files].sort((left, right) => left.path.localeCompare(right.path));
  const listed = sorted.slice(0, limits.maxListedEntries).map((file) => `file ${file.path} (${file.sizeBytes} bytes)`);
  const more = sorted.length > limits.maxListedEntries ? `\n… and ${sorted.length - limits.maxListedEntries} more files` : "";
  return {
    ok: true,
    listing: `Folder ${folderName} (${sorted.length} files, ${total} bytes):\n${listed.join("\n")}${more}`,
    entryCount: sorted.length,
    totalBytes: total,
  };
}

/** The header and entry list a zip attachment gives the model (row 2503). */
export function describeArchiveForAttachment(fileName: string, entries: readonly ArchiveEntry[], listing: string, totalBytes: number): string {
  return `Zip archive ${fileName} (${entries.length} entries, ${totalBytes} bytes):\n${listing}`;
}
