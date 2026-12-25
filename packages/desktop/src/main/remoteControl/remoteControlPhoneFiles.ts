/**
 * Phone workspace, files part (row 3218, specs/remote-control.md, "Opt-in phone pages"): path containment,
 * the secret-file rule and the previews. Pure helpers plus small async readers; Electron-free.
 */
import { open, readdir, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";

export const TEXT_PREVIEW_MAX_BYTES = 512 * 1024;
export const MEDIA_MAX_BYTES = 25 * 1024 * 1024;
export const CSV_MAX_ROWS = 200;
export const CSV_MAX_COLUMNS = 50;
export const ZIP_MAX_ENTRIES = 500;
export const LIST_MAX_ENTRIES = 1000;

const SECRET_NAME =
  /^(\.env(\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx|jks|keystore|kdbx)|.*(secret|credential|token|password)s?(\..*)?)$/iu;

/** True for a file that may hold secrets. The phone never receives its contents. */
export function mayHoldSecrets(name: string): boolean {
  const base = basename(name);
  return SECRET_NAME.test(base) && !/\.(md|txt)$/iu.test(base);
}

export class PathRefused extends Error {}

/** Resolves `rel` inside `root`, following symbolic links, and refuses anything that leaves it. */
export async function resolveInside(root: string, rel: string): Promise<{ absolute: string; relative: string }> {
  if (rel.includes("\0") || rel.length > 4096 || isAbsolute(rel)) throw new PathRefused("That path is not inside the project.");
  const parts = rel.split(/[\\/]+/u).filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) throw new PathRefused("That path is not inside the project.");
  if (parts[0] === ".git") throw new PathRefused("The repository's own folder is not shown.");
  const realRoot = await realpath(root);
  const target = await realpath(join(realRoot, ...parts)).catch(() => {
    throw new PathRefused("That file is not there.");
  });
  const inside = relative(realRoot, target);
  if (inside.startsWith("..") || isAbsolute(inside)) throw new PathRefused("That path is not inside the project.");
  if (inside.split(sep)[0] === ".git") throw new PathRefused("The repository's own folder is not shown.");
  return { absolute: target, relative: inside.split(sep).join("/") };
}

export interface DirectoryEntry {
  name: string;
  kind: "dir" | "file";
  size: number;
  secret?: true;
}

export async function listDirectory(root: string, rel: string): Promise<{ path: string; entries: DirectoryEntry[]; truncated: boolean }> {
  const resolved = await resolveInside(root, rel);
  const names = await readdir(resolved.absolute, { withFileTypes: true });
  const entries: DirectoryEntry[] = [];
  for (const entry of names) {
    if (entry.name === ".git") continue;
    if (entries.length >= LIST_MAX_ENTRIES) return { path: resolved.relative, entries: sortEntries(entries), truncated: true };
    const info = await stat(join(resolved.absolute, entry.name)).catch(() => null);
    if (!info) continue;
    const dir = info.isDirectory();
    entries.push({ name: entry.name, kind: dir ? "dir" : "file", size: dir ? 0 : info.size, ...(!dir && mayHoldSecrets(entry.name) ? { secret: true as const } : {}) });
  }
  return { path: resolved.relative, entries: sortEntries(entries), truncated: false };
}

function sortEntries(entries: DirectoryEntry[]): DirectoryEntry[] {
  return entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp" };
const AUDIO_TYPES: Record<string, string> = { ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg", ".flac": "audio/flac" };
const VIDEO_TYPES: Record<string, string> = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".m4v": "video/mp4", ".webm": "video/webm" };

export type FilePreview =
  | { kind: "secret"; name: string; message: string }
  | { kind: "text" | "markdown"; name: string; text: string; truncated: boolean; language: string }
  | { kind: "csv"; name: string; rows: string[][]; truncated: boolean }
  | { kind: "image" | "audio" | "video"; name: string; contentType: string; size: number }
  | { kind: "pdf"; name: string; size: number; contentType: "application/pdf" }
  | { kind: "zip"; name: string; size: number; entries: Array<{ name: string; size: number; directory: boolean }>; truncated: boolean }
  | { kind: "binary"; name: string; size: number };

/** Parses CSV text into rows (quoted fields, doubled quotes, CRLF). */
export function parseCsv(text: string, maxRows = CSV_MAX_ROWS): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let truncated = false;
  const pushRow = () => {
    row.push(field);
    field = "";
    rows.push(row.slice(0, CSV_MAX_COLUMNS));
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"' && field === "") quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      pushRow();
      if (rows.length >= maxRows) {
        truncated = i < text.length - 1;
        return { rows, truncated };
      }
    } else field += char;
  }
  if (field !== "" || row.length > 0) pushRow();
  return { rows, truncated };
}

/** Lists the entries of a zip file from its central directory. Nothing is extracted. */
export function listZipEntries(bytes: Uint8Array): { entries: Array<{ name: string; size: number; directory: boolean }>; truncated: boolean } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65_535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const entries: Array<{ name: string; size: number; directory: boolean }> = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });
  for (let n = 0; n < count; n++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) return entries.length ? { entries, truncated: true } : null;
    const size = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (entries.length >= ZIP_MAX_ENTRIES) return { entries, truncated: true };
    entries.push({ name: name.slice(0, 300), size, directory: name.endsWith("/") });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return { entries, truncated: false };
}

function languageOf(name: string): string {
  const ext = extname(name).slice(1).toLowerCase();
  return ext || "text";
}

async function readHead(absolute: string, max: number): Promise<{ bytes: Buffer; size: number }> {
  const handle = await open(absolute, "r");
  try {
    const info = await handle.stat();
    const length = Math.min(info.size, max);
    const bytes = Buffer.alloc(length);
    await handle.read(bytes, 0, length, 0);
    return { bytes, size: info.size };
  } finally {
    await handle.close();
  }
}

/** What the phone may see of one file. Secret-looking files return a refusal, never content. */
export async function previewFile(root: string, rel: string): Promise<FilePreview> {
  const resolved = await resolveInside(root, rel);
  const name = basename(resolved.absolute);
  const info = await stat(resolved.absolute);
  if (!info.isFile()) throw new PathRefused("That is not a file.");
  if (mayHoldSecrets(name)) return { kind: "secret", name, message: "This file may contain secrets. Open it on your Mac." };
  const ext = extname(name).toLowerCase();
  if (IMAGE_TYPES[ext]) return { kind: "image", name, contentType: IMAGE_TYPES[ext]!, size: info.size };
  if (AUDIO_TYPES[ext]) return { kind: "audio", name, contentType: AUDIO_TYPES[ext]!, size: info.size };
  if (VIDEO_TYPES[ext]) return { kind: "video", name, contentType: VIDEO_TYPES[ext]!, size: info.size };
  if (ext === ".pdf") return { kind: "pdf", name, size: info.size, contentType: "application/pdf" };
  if (ext === ".zip") {
    if (info.size > 200 * 1024 * 1024) return { kind: "binary", name, size: info.size };
    const { bytes } = await readHead(resolved.absolute, 200 * 1024 * 1024);
    const listed = listZipEntries(bytes);
    return listed ? { kind: "zip", name, size: info.size, ...listed } : { kind: "binary", name, size: info.size };
  }
  const { bytes } = await readHead(resolved.absolute, TEXT_PREVIEW_MAX_BYTES);
  if (bytes.subarray(0, 8000).includes(0)) return { kind: "binary", name, size: info.size };
  const text = bytes.toString("utf8");
  const truncated = info.size > TEXT_PREVIEW_MAX_BYTES;
  if (ext === ".csv") return { kind: "csv", name, ...parseCsv(text), ...(truncated ? { truncated: true } : {}) } as FilePreview;
  if (ext === ".md" || ext === ".markdown") return { kind: "markdown", name, text, truncated, language: "markdown" };
  return { kind: "text", name, text, truncated, language: languageOf(name) };
}

/** The bytes of a media file or PDF, for the phone to show or download. Secret-looking files are refused. */
export async function readMediaFile(root: string, rel: string): Promise<{ bytes: Buffer; contentType: string; name: string }> {
  const preview = await previewFile(root, rel);
  if (preview.kind !== "image" && preview.kind !== "audio" && preview.kind !== "video" && preview.kind !== "pdf") throw new PathRefused("That file is not media.");
  if (preview.size > MEDIA_MAX_BYTES) throw new PathRefused("That file is larger than 25 MB. Open it on your Mac.");
  const resolved = await resolveInside(root, rel);
  const { bytes } = await readHead(resolved.absolute, MEDIA_MAX_BYTES);
  return { bytes, contentType: preview.contentType, name: preview.name };
}
