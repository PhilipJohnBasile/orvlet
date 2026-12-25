// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// File side of template-preserving PowerPoint revisions (specs/document-reading.md, "Template-preserving
// revisions"): reads the reference once, computes the revision in memory, refuses to commit when the
// reference changed meanwhile or the caller cancelled, and writes the output atomically (temporary file
// in the output directory, then rename). The reference is never written. Node only, asynchronous I/O.
import { createHash, randomBytes } from "node:crypto";
import { open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { OFFICE_READ_MAX_INPUT_BYTES } from "./office-archive.js";
import { PptxRevisionError, revisePptxTemplate, type PptxRevisionReport, type PptxRevisionRequest } from "./pptx-template-writer.js";

export interface RevisePptxFileOptions {
  source: string;
  output: string;
  request: PptxRevisionRequest;
  /** Installed font families; `listInstalledFontFamilies()` reads them from the standard folders. */
  availableFonts?: readonly string[];
  overwrite?: boolean;
  signal?: AbortSignal;
  /** Called after the revision is staged and before it is committed (progress reporting, tests). */
  onPrepared?: () => Promise<void> | void;
}

export interface RevisePptxFileResult {
  output: string;
  bytes: number;
  sourceSha256: string;
  outputSha256: string;
  report: PptxRevisionReport;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new PptxRevisionError("The revision was cancelled; nothing was written.");
}

async function readReference(path: string): Promise<{ bytes: Buffer; mtimeMs: number; size: number }> {
  const info = await stat(path);
  if (!info.isFile()) throw new PptxRevisionError("The reference is not a regular file.");
  if (info.size > OFFICE_READ_MAX_INPUT_BYTES) throw new PptxRevisionError("The reference is larger than 20 MiB.");
  return { bytes: await readFile(path), mtimeMs: info.mtimeMs, size: info.size };
}

/**
 * Writes a template-preserving revision of `source` to `output`. Throws PptxRevisionError when the
 * request cannot be applied, the reference changed while the revision was prepared, the output
 * exists (without `overwrite`) or the signal aborted; in every failure case no output is left.
 */
export async function revisePptxFile(options: RevisePptxFileOptions): Promise<RevisePptxFileResult> {
  const source = resolve(options.source);
  const output = resolve(options.output);
  if (source === output) throw new PptxRevisionError("The revision must be written to a new file; the reference is never overwritten.");
  const sourceExt = extname(source).toLowerCase();
  const outputExt = extname(output).toLowerCase();
  if (![".pptx", ".pptm"].includes(sourceExt)) throw new PptxRevisionError("The reference must be a .pptx or .pptm file.");
  if (outputExt !== sourceExt) throw new PptxRevisionError(`The output must keep the reference's ${sourceExt} extension.`);
  throwIfAborted(options.signal);

  const reference = await readReference(source);
  const sourceSha256 = sha256(reference.bytes);
  throwIfAborted(options.signal);
  const revision = revisePptxTemplate(reference.bytes, options.request, { availableFonts: options.availableFonts });
  throwIfAborted(options.signal);

  const temporary = join(dirname(output), `.${basename(output)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const handle = await open(temporary, "wx", 0o644);
    try {
      await handle.writeFile(revision.bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await options.onPrepared?.();
    throwIfAborted(options.signal);
    const now = await stat(source);
    if (now.size !== reference.size || now.mtimeMs !== reference.mtimeMs || sha256(await readFile(source)) !== sourceSha256) {
      throw new PptxRevisionError("The reference changed while the revision was being prepared; nothing was written. Review the new version and try again.");
    }
    if (!options.overwrite) {
      const existing = await stat(output).catch(() => null);
      if (existing) throw new PptxRevisionError(`${output} already exists; choose another name or allow overwriting.`);
    }
    throwIfAborted(options.signal);
    await rename(temporary, output);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return { output, bytes: revision.bytes.length, sourceSha256, outputSha256: sha256(revision.bytes), report: revision.report };
}

// ---------------------------------------------------------------------------------------------
// Installed fonts (for missing-font disclosure)
// ---------------------------------------------------------------------------------------------

export function defaultFontDirectories(platform: NodeJS.Platform = process.platform, home = homedir()): string[] {
  if (platform === "darwin") return ["/System/Library/Fonts", "/System/Library/Fonts/Supplemental", "/Library/Fonts", join(home, "Library/Fonts")];
  if (platform === "win32") return [join(process.env.WINDIR ?? "C:\\Windows", "Fonts"), join(process.env.LOCALAPPDATA ?? join(home, "AppData/Local"), "Microsoft/Windows/Fonts")];
  return ["/usr/share/fonts", "/usr/local/share/fonts", join(home, ".local/share/fonts"), join(home, ".fonts")];
}

function utf16be(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) text += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
  return text;
}

/** Family names (name IDs 1 and 16) in an sfnt `name` table. */
export function nameTableFamilies(table: Uint8Array): string[] {
  if (table.length < 6) return [];
  const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
  const count = view.getUint16(2);
  const strings = view.getUint16(4);
  const names = new Set<string>();
  for (let n = 0; n < count; n += 1) {
    const entry = 6 + n * 12;
    if (entry + 12 > table.length) break;
    const platformId = view.getUint16(entry);
    const nameId = view.getUint16(entry + 6);
    const length = view.getUint16(entry + 8);
    const start = strings + view.getUint16(entry + 10);
    if ((nameId !== 1 && nameId !== 16) || start + length > table.length) continue;
    const raw = table.subarray(start, start + length);
    const name = platformId === 3 || platformId === 0 ? utf16be(raw) : platformId === 1 ? String.fromCharCode(...raw) : "";
    if (name.trim()) names.add(name.trim());
  }
  return [...names];
}

type ReadAt = (offset: number, length: number) => Promise<Uint8Array>;

async function sfntFamilies(readAt: ReadAt, offset: number): Promise<string[]> {
  const header = await readAt(offset, 12);
  if (header.length < 12) return [];
  const tables = Math.min(new DataView(header.buffer, header.byteOffset, 12).getUint16(4), 256);
  const directory = await readAt(offset + 12, tables * 16);
  const view = new DataView(directory.buffer, directory.byteOffset, directory.byteLength);
  for (let i = 0; i + 16 <= directory.length; i += 16) {
    if (String.fromCharCode(...directory.subarray(i, i + 4)) !== "name") continue;
    const length = Math.min(view.getUint32(i + 12), 1024 * 1024);
    return nameTableFamilies(await readAt(view.getUint32(i + 8), length));
  }
  return [];
}

/** Family names declared by a .ttf, .otf or .ttc file, reading only its header and name tables. */
export async function fontFileFamilies(path: string): Promise<string[]> {
  const handle = await open(path, "r");
  try {
    const readAt: ReadAt = async (offset, length) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    };
    const head = await readAt(0, 12);
    if (head.length < 12) return [];
    if (String.fromCharCode(...head.subarray(0, 4)) !== "ttcf") return await sfntFamilies(readAt, 0);
    const count = Math.min(new DataView(head.buffer, head.byteOffset, 12).getUint32(8), 64);
    const offsets = await readAt(12, count * 4);
    const view = new DataView(offsets.buffer, offsets.byteOffset, offsets.byteLength);
    const names = new Set<string>();
    for (let i = 0; i + 4 <= offsets.length; i += 4) for (const name of await sfntFamilies(readAt, view.getUint32(i))) names.add(name);
    return [...names];
  } finally {
    await handle.close();
  }
}

/** Installed font families found in the standard font folders (bounded walk, asynchronous reads). */
export async function listInstalledFontFamilies(directories: readonly string[] = defaultFontDirectories(), maxFiles = 4000): Promise<string[]> {
  const families = new Set<string>();
  let files = 0;
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > 3 || files >= maxFiles) return;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (files >= maxFiles) return;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (/\.(?:ttf|otf|ttc)$/iu.test(entry.name)) {
        files += 1;
        for (const name of await fontFileFamilies(path).catch(() => [])) families.add(name);
      }
    }
  };
  for (const directory of directories) await walk(directory, 0);
  return [...families].sort((a, b) => a.localeCompare(b));
}
