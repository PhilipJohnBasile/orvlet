import { constants } from "node:fs";
import { lstat, link, mkdir, open, opendir, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, extname, join } from "node:path";
import {
  FONT_FILE_MAX_BYTES,
  FONT_LIBRARY_MAX_FACES,
  fontLibraryIdSchema,
  importedFontIdSchema,
  openWeightFont,
  type DownloadableFontId,
  type FontLibraryEntry,
  type FontLibraryId,
  type ImportedFontId,
} from "@orvlet/shared/open-weight-fonts";
import { FONT_DOWNLOADS } from "./fontDownloads.js";

type FontExtension = ".woff2" | ".ttf" | ".otf";
type ImportFile = { id: ImportedFontId; name: string; extension: FontExtension; data: Buffer };
type StoredFont = {
  entry: FontLibraryEntry;
  path: string;
  extension: FontExtension;
  sha256: string;
};
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function extensionOf(path: string): FontExtension {
  const extension = extname(path).toLowerCase();
  if (extension === ".woff2" || extension === ".ttf" || extension === ".otf") return extension;
  throw new Error("Choose a WOFF2, TTF, or OTF font file.");
}

function fontName(value: string): string {
  return (
    value
      .replace(/[^\p{L}\p{N} ._()-]/gu, " ")
      .replace(/\s+/g, " ")
      .slice(0, 40)
      .trim() || "Imported font"
  );
}

export function validateFontFile(data: Buffer, extension: FontExtension): void {
  const invalid = () => new Error("The file is damaged or does not match its font extension.");
  if (data.length < 12 || data.length > FONT_FILE_MAX_BYTES) throw invalid();
  const signature = data.readUInt32BE();
  const trueType = 0x00010000;
  const openType = 0x4f54544f; // OTTO
  if (extension === ".woff2") {
    if (data.length < 48 || signature !== 0x774f4632 || data.readUInt32BE(8) !== data.length)
      throw invalid();
    const flavor = data.readUInt32BE(4);
    const expandedBytes = data.readUInt32BE(16);
    if (
      (flavor !== trueType && flavor !== openType) ||
      expandedBytes < 12 ||
      expandedBytes > 16 * 1024 * 1024 ||
      data.readUInt16BE(12) === 0 ||
      data.readUInt16BE(14) !== 0 ||
      data.readUInt32BE(20) > data.length - 48
    ) {
      throw invalid();
    }
    return;
  }
  if (signature !== (extension === ".ttf" ? trueType : openType)) throw invalid();
  const tableCount = data.readUInt16BE(4);
  const directoryEnd = 12 + 16 * tableCount;
  if (tableCount === 0 || directoryEnd > data.length) throw invalid();
  const tags = new Set<number>();
  for (let at = 12; at < directoryEnd; at += 16) {
    const tag = data.readUInt32BE(at);
    const offset = data.readUInt32BE(at + 8);
    const length = data.readUInt32BE(at + 12);
    if (tags.has(tag) || offset < directoryEnd || offset + length > data.length) throw invalid();
    tags.add(tag);
  }
}

async function readFont(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    const { size } = info;
    if (!info.isFile() || size < 12 || size > FONT_FILE_MAX_BYTES) {
      throw new Error("Choose a regular font file no larger than 2 MiB.");
    }
    const buffer = Buffer.alloc(size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== size) throw new Error("The font changed while it was being read.");
    return buffer.subarray(0, size);
  } finally {
    await file.close();
  }
}

function fromFilename(directory: string, filename: string): StoredFont | undefined {
  const extension = extname(filename);
  if (extension !== ".woff2" && extension !== ".ttf" && extension !== ".otf") return;
  const stem = basename(filename, extension);
  const separator = stem.indexOf("--");
  const rawId = separator === -1 ? stem : stem.slice(0, separator);
  const name = separator === -1 ? undefined : stem.slice(separator + 2);
  const id = fontLibraryIdSchema.safeParse(rawId).data;
  if (!id) return;
  const path = join(directory, filename);
  if (importedFontIdSchema.safeParse(id).success) {
    if (name && name === fontName(name))
      return { entry: { id, name, weight: "400" }, path, extension, sha256: id.slice(6) };
    return;
  }
  if (extension !== ".woff2" || name !== undefined) return;
  const font = openWeightFont(id);
  const descriptor = FONT_DOWNLOADS[id as DownloadableFontId];
  if (font && descriptor)
    return {
      entry: { id, name: font.name, weight: descriptor.weight },
      path,
      extension,
      sha256: descriptor.sha256,
    };
}

async function downloadFont(id: DownloadableFontId, fetchAsset: typeof fetch): Promise<Buffer> {
  const descriptor = FONT_DOWNLOADS[id];
  const response = await fetchAsset(descriptor.url, {
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  const body = response.body;
  if (!response.ok || !body) {
    await body?.cancel();
    throw new Error("The font download failed. Try again when you are online.");
  }
  const data = Buffer.alloc(descriptor.bytes);
  let offset = 0;
  for await (const chunk of body) {
    if (offset + chunk.length > data.length)
      throw new Error("The download did not match the pinned font.");
    data.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== data.length || sha256(data) !== descriptor.sha256)
    throw new Error("The download did not match the pinned font.");
  validateFontFile(data, ".woff2");
  return data;
}

export class LocalFontStore {
  private queue = Promise.resolve();

  constructor(
    readonly directory: string,
    private readonly fetchAsset: typeof fetch = fetch,
  ) {}

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async ensureFolder(create: boolean): Promise<boolean> {
    for (const path of [dirname(this.directory), this.directory]) {
      if (create)
        await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!info) return false;
      if (!info.isDirectory()) throw new Error("The local fonts path must be a real directory.");
    }
    return true;
  }

  private async files(): Promise<Map<FontLibraryId, StoredFont>> {
    const result = new Map<FontLibraryId, StoredFont>();
    if (!(await this.ensureFolder(false))) return result;
    for await (const item of await opendir(this.directory)) {
      if (!item.isFile()) continue;
      const font = fromFilename(this.directory, item.name);
      if (font) result.set(font.entry.id, font);
      if (result.size >= FONT_LIBRARY_MAX_FACES) break;
    }
    return result;
  }

  async list(): Promise<FontLibraryEntry[]> {
    return [...(await this.files()).values()]
      .map(({ entry }) => entry)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async findPath(id: FontLibraryId): Promise<string | undefined> {
    return (await this.files()).get(id)?.path;
  }

  async read(id: FontLibraryId): Promise<Buffer | null> {
    const font = (await this.files()).get(id);
    if (!font) return null;
    try {
      const data = await readFont(font.path);
      validateFontFile(data, font.extension);
      return sha256(data) === font.sha256 ? data : null;
    } catch {
      return null;
    }
  }

  private async publish(filename: string, data: Buffer): Promise<void> {
    await this.ensureFolder(true);
    const temp = join(this.directory, `.font-${randomUUID()}.tmp`);
    try {
      await writeFile(temp, data, { flag: "wx", mode: 0o600 });
      await link(temp, join(this.directory, filename));
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  private requireRoom(files: Map<FontLibraryId, StoredFont>): void {
    if (files.size >= FONT_LIBRARY_MAX_FACES)
      throw new Error("Remove a local font to make room for another.");
  }

  install(id: DownloadableFontId): Promise<boolean> {
    return this.mutate(async () => {
      const files = await this.files();
      if (files.has(id)) return false;
      this.requireRoom(files);
      await this.publish(`${id}.woff2`, await downloadFont(id, this.fetchAsset));
      return true;
    });
  }

  async prepareImport(path: string): Promise<ImportFile> {
    const extension = extensionOf(path);
    const data = await readFont(path);
    validateFontFile(data, extension);
    return {
      extension,
      data,
      id: `local-${sha256(data)}`,
      name: fontName(basename(path, extname(path))),
    };
  }

  importFont(file: ImportFile): Promise<boolean> {
    return this.mutate(async () => {
      const files = await this.files();
      if (files.has(file.id)) return false;
      this.requireRoom(files);
      await this.publish(`${file.id}--${file.name}${file.extension}`, file.data);
      return true;
    });
  }

  remove(id: FontLibraryId): Promise<boolean> {
    return this.mutate(async () => {
      const font = (await this.files()).get(id);
      if (!font) return false;
      await unlink(font.path);
      return true;
    });
  }
}
