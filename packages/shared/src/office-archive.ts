// Bounded ZIP reader and small XML scanner for Office Open XML documents (specs/document-reading.md).
// Used by `office-text.ts`; Node only (zlib).

import { extname } from "node:path";
import { inflateRawSync } from "node:zlib";

export const OFFICE_READ_MAX_INPUT_BYTES = 20 * 1024 * 1024;
export const OFFICE_ZIP_MAX_ENTRIES = 2_000;
export const OFFICE_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
export const OFFICE_ZIP_MAX_PART_BYTES = 32 * 1024 * 1024;
export const OFFICE_SHEET_MAX_SHEETS = 50;
export const OFFICE_SHEET_MAX_ROWS = 5_000;
export const OFFICE_SHEET_MAX_COLUMNS = 100;

export type OfficeDocumentKind = "docx" | "xlsx" | "pptx";

const OFFICE_EXTENSIONS: Readonly<Record<string, OfficeDocumentKind>> = {
  ".docx": "docx",
  ".docm": "docx",
  ".xlsx": "xlsx",
  ".xlsm": "xlsx",
  ".pptx": "pptx",
  ".pptm": "pptx",
};
const LEGACY_OFFICE_EXTENSIONS: Readonly<Record<string, string>> = {
  ".doc": ".docx",
  ".xls": ".xlsx",
  ".ppt": ".pptx",
};

export function officeDocumentKind(filePath: string): OfficeDocumentKind | null {
  return OFFICE_EXTENSIONS[extname(filePath).toLowerCase()] ?? null;
}

export function legacyOfficeReplacement(filePath: string): string | null {
  return LEGACY_OFFICE_EXTENSIONS[extname(filePath).toLowerCase()] ?? null;
}

export class OfficeDocumentError extends Error {}

// ---------------------------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------------------------

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export function readUint16(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

export function readUint32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) + bytes[offset + 3]! * 0x1000000;
}

/** Entries of a ZIP archive from its central directory. ZIP64 archives are refused. */
export function listZipEntries(bytes: Uint8Array): ZipEntry[] {
  const minimum = Math.max(0, bytes.length - 0xffff - 22);
  let end = -1;
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (readUint32(bytes, offset) === 0x06054b50) {
      end = offset;
      break;
    }
  }
  if (end < 0) throw new OfficeDocumentError("The file is not a valid Office document (no ZIP directory).");
  const count = readUint16(bytes, end + 10);
  const directoryOffset = readUint32(bytes, end + 16);
  if (count === 0xffff || directoryOffset === 0xffffffff) {
    throw new OfficeDocumentError("ZIP64 Office documents are not supported.");
  }
  if (count > OFFICE_ZIP_MAX_ENTRIES) {
    throw new OfficeDocumentError(`The document has more than ${OFFICE_ZIP_MAX_ENTRIES} parts.`);
  }
  const entries: ZipEntry[] = [];
  let offset = directoryOffset;
  const decoder = new TextDecoder();
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > bytes.length || readUint32(bytes, offset) !== 0x02014b50) {
      throw new OfficeDocumentError("The document's ZIP directory is damaged.");
    }
    const nameLength = readUint16(bytes, offset + 28);
    const extraLength = readUint16(bytes, offset + 30);
    const commentLength = readUint16(bytes, offset + 32);
    entries.push({
      method: readUint16(bytes, offset + 10),
      compressedSize: readUint32(bytes, offset + 20),
      uncompressedSize: readUint32(bytes, offset + 24),
      localHeaderOffset: readUint32(bytes, offset + 42),
      name: decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength)),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Reads named parts as text, within the per-part and total uncompressed limits. */
export class OfficeArchive {
  private readonly entries: Map<string, ZipEntry>;
  private totalRead = 0;

  constructor(private readonly bytes: Uint8Array) {
    this.entries = new Map(listZipEntries(bytes).map((entry) => [entry.name, entry]));
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  read(name: string): string | null {
    const content = this.readBytes(name);
    return content === null ? null : new TextDecoder().decode(content);
  }

  /** The uncompressed bytes of a part, within the same limits as `read`. */
  readBytes(name: string): Uint8Array | null {
    const entry = this.entries.get(name);
    if (!entry) return null;
    if (entry.uncompressedSize > OFFICE_ZIP_MAX_PART_BYTES) {
      throw new OfficeDocumentError(`The part ${name} is larger than ${OFFICE_ZIP_MAX_PART_BYTES / 1024 / 1024} MiB.`);
    }
    const offset = entry.localHeaderOffset;
    if (offset + 30 > this.bytes.length || readUint32(this.bytes, offset) !== 0x04034b50) {
      throw new OfficeDocumentError(`The part ${name} is damaged.`);
    }
    const dataStart = offset + 30 + readUint16(this.bytes, offset + 26) + readUint16(this.bytes, offset + 28);
    const data = this.bytes.subarray(dataStart, dataStart + entry.compressedSize);
    const remaining = OFFICE_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES - this.totalRead;
    const limit = Math.min(OFFICE_ZIP_MAX_PART_BYTES, remaining);
    let content: Uint8Array;
    if (entry.method === 0) {
      content = data;
    } else if (entry.method === 8) {
      try {
        content = inflateRawSync(data, { maxOutputLength: Math.max(1, limit) });
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "ERR_BUFFER_TOO_LARGE" || (error instanceof RangeError)) {
          throw new OfficeDocumentError("The document expands beyond the size limit for reading.");
        }
        throw new OfficeDocumentError(`The part ${name} could not be decompressed.`);
      }
    } else {
      throw new OfficeDocumentError(`The part ${name} uses an unsupported compression method.`);
    }
    if (content.length > limit) {
      throw new OfficeDocumentError("The document expands beyond the size limit for reading.");
    }
    this.totalRead += content.length;
    return content;
  }
}

// ---------------------------------------------------------------------------------------------
// XML
// ---------------------------------------------------------------------------------------------

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export function decodeXmlText(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/gu, (match, entity: string) => {
    if (entity.startsWith("#x")) return safeCodePoint(Number.parseInt(entity.slice(2), 16)) ?? match;
    if (entity.startsWith("#")) return safeCodePoint(Number.parseInt(entity.slice(1), 10)) ?? match;
    return XML_ENTITIES[entity] ?? match;
  });
}

export function safeCodePoint(value: number): string | undefined {
  return Number.isFinite(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : undefined;
}

export function attribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`, "u").exec(attributes);
  return match ? decodeXmlText(match[1]!) : undefined;
}

export interface XmlToken {
  closing: boolean;
  selfClosing: boolean;
  name: string;
  attributes: string;
  /** Text that follows the tag up to the next tag. */
  text: string;
}

const XML_NAME = /[A-Za-z_][\w.:-]*/uy;

/**
 * Tags of an XML part with the text after each, in one linear pass (a regular expression with a
 * lazy attribute group re-scans the rest of the part for every unclosed `<name`, which is
 * quadratic). A `<` not followed by a name (declarations, comments) is skipped with its text.
 */
export function* xmlTokens(xml: string): Generator<XmlToken> {
  let start = xml.indexOf("<");
  while (start >= 0) {
    const closing = xml[start + 1] === "/";
    XML_NAME.lastIndex = start + (closing ? 2 : 1);
    const name = XML_NAME.exec(xml)?.[0];
    if (!name) {
      start = xml.indexOf("<", start + 1);
      continue;
    }
    const nameEnd = XML_NAME.lastIndex;
    const end = xml.indexOf(">", nameEnd);
    // No later `>` means no later tag can be complete either.
    if (end < 0) return;
    let attributes = xml.slice(nameEnd, end);
    const selfClosing = attributes.endsWith("/");
    if (selfClosing) attributes = attributes.slice(0, -1);
    const next = xml.indexOf("<", end + 1);
    yield { closing, name, attributes, selfClosing, text: xml.slice(end + 1, next < 0 ? xml.length : next) };
    start = next;
  }
}

export function markdownCell(text: string): string {
  return text.replace(/\s+/gu, " ").replace(/\|/gu, "\\|").trim();
}

export function markdownTable(rows: readonly string[][]): string {
  const width = Math.max(0, ...rows.map((row) => row.length));
  if (width === 0) return "";
  const padded = rows.map((row) => [...row, ...Array<string>(width - row.length).fill("")].map(markdownCell));
  const [header, ...body] = padded;
  return [
    `| ${header!.join(" | ")} |`,
    `| ${header!.map(() => "---").join(" | ")} |`,
    ...body.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}
