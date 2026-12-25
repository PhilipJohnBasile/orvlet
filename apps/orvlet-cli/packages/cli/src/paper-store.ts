// Files of `orvlet paper` (specs/latex-paper-workspace.md): project loading, the comment store in
// `<project>/.orvlet/paper/comments.json`, build output, and the backed-up single-span source repair.
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  emptyPaperCommentStore,
  paperCommentStoreSchema,
  paperReviewBundleSchema,
  type PaperCommentStore,
  type PaperReviewBundle,
} from "@orvlet/shared/latex-paper-comments";
import { lineColumnAt } from "@orvlet/shared/latex-paper-bibtex";
import { maskLatex, type PaperSources } from "@orvlet/shared/latex-paper-project";

export class PaperStoreError extends Error {}

const TEXT_EXTENSIONS = new Set([".tex", ".bib", ".sty", ".cls", ".bbx"]);
const SKIP_DIRECTORIES = new Set([".git", "node_modules", ".orvlet"]);
export const MAX_PROJECT_FILES = 2000;
export const MAX_PROJECT_TEXT_BYTES = 8 * 1024 * 1024;

export function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const toPosix = (path: string) => path.split(sep).join("/");
const extensionOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
};

export interface LoadedPaperProject {
  directory: string;
  sources: PaperSources;
  /** SHA-256 of each loaded text file's bytes as they are on disk. */
  sha256: ReadonlyMap<string, string>;
}

// A byte-order mark stays part of the text, so writing the text back reproduces it.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Byte offset of the first byte that is not part of a valid UTF-8 sequence, or -1. */
export function firstInvalidUtf8Offset(bytes: Uint8Array): number {
  let index = 0;
  while (index < bytes.length) {
    const lead = bytes[index] as number;
    if (lead < 0x80) {
      index += 1;
      continue;
    }
    let length: number;
    let low = 0x80;
    let high = 0xbf;
    if (lead >= 0xc2 && lead <= 0xdf) length = 2;
    else if (lead >= 0xe0 && lead <= 0xef) {
      length = 3;
      if (lead === 0xe0) low = 0xa0;
      if (lead === 0xed) high = 0x9f;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      length = 4;
      if (lead === 0xf0) low = 0x90;
      if (lead === 0xf4) high = 0x8f;
    } else return index;
    if (index + length > bytes.length) return index;
    for (let next = 1; next < length; next += 1) {
      const byte = bytes[index + next] as number;
      const [min, max] = next === 1 ? [low, high] : [0x80, 0xbf];
      if (byte < min || byte > max) return index;
    }
    index += length;
  }
  return -1;
}

/** Decodes a source file: exact text for UTF-8, or a lossy text plus the first invalid byte. */
export function decodePaperSource(bytes: Uint8Array): { text: string; invalidAt?: { line: number; column: number } } {
  const invalid = firstInvalidUtf8Offset(bytes);
  if (invalid < 0) return { text: strictUtf8.decode(bytes) };
  const prefix = strictUtf8.decode(bytes.subarray(0, invalid));
  return { text: Buffer.from(bytes).toString("utf8"), invalidAt: lineColumnAt(prefix, prefix.length) };
}

/** Loads text sources and lists every path below `directory` (specs: "Project loading"). */
export async function loadPaperProject(directory: string, options: { root?: string; outDirectory: string }): Promise<LoadedPaperProject> {
  const files = new Map<string, string>();
  const hashes = new Map<string, string>();
  const nonUtf8 = new Map<string, { line: number; column: number }>();
  const paths = new Set<string>();
  const outRelative = toPosix(relative(directory, options.outDirectory));
  let textBytes = 0;
  const walk = async (absolute: string) => {
    const entries = await readdir(absolute, { withFileTypes: true });
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const child = join(absolute, entry.name);
      const relativePath = toPosix(relative(directory, child));
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name) || relativePath === outRelative) continue;
        await walk(child);
        continue;
      }
      if (!entry.isFile()) continue;
      paths.add(relativePath);
      if (paths.size > MAX_PROJECT_FILES) throw new PaperStoreError(`The project has more than ${MAX_PROJECT_FILES} files; run in the paper's own folder.`);
      if (!TEXT_EXTENSIONS.has(extensionOf(relativePath))) continue;
      const bytes = await readFile(child);
      textBytes += bytes.byteLength;
      if (textBytes > MAX_PROJECT_TEXT_BYTES) throw new PaperStoreError(`The project's LaTeX and BibTeX text exceeds ${MAX_PROJECT_TEXT_BYTES} bytes.`);
      const decoded = decodePaperSource(bytes);
      files.set(relativePath, decoded.text);
      hashes.set(relativePath, sha256(bytes));
      if (decoded.invalidAt) nonUtf8.set(relativePath, decoded.invalidAt);
    }
  };
  await walk(directory);
  let root = options.root ? toPosix(options.root).replace(/^\.\//u, "") : undefined;
  if (root) {
    if (!files.has(root)) throw new PaperStoreError(`Root file ${root} is not a .tex file in ${directory}.`);
  } else if (files.has("main.tex")) {
    root = "main.tex";
  } else {
    const candidates = [...files].filter(([path, text]) => path.endsWith(".tex") && maskLatex(text).includes("\\documentclass")).map(([path]) => path);
    if (candidates.length === 0) throw new PaperStoreError(`No main.tex or .tex file with \\documentclass in ${directory}; pass --root <file>.`);
    if (candidates.length > 1) throw new PaperStoreError(`Several root candidates (${candidates.join(", ")}); pass --root <file>.`);
    root = candidates[0] as string;
  }
  return { directory, sources: { root, files, paths, ...(nonUtf8.size > 0 ? { nonUtf8 } : {}) }, sha256: hashes };
}

export function paperStatePaths(directory: string) {
  const state = join(directory, ".orvlet", "paper");
  return { state, comments: join(state, "comments.json"), backups: join(state, "backups") };
}

export async function readCommentStore(directory: string): Promise<PaperCommentStore> {
  const path = paperStatePaths(directory).comments;
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyPaperCommentStore();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PaperStoreError(`${path} is not valid JSON; it was left unchanged.`);
  }
  const result = paperCommentStoreSchema.safeParse(parsed);
  if (!result.success) throw new PaperStoreError(`${path} is not a valid comment store (${result.error.issues[0]?.message ?? "invalid"}); it was left unchanged.`);
  return result.data;
}

/** Reads, updates and atomically replaces the comment store under its file lock. */
export async function updateCommentStore<T>(directory: string, update: (store: PaperCommentStore) => { store: PaperCommentStore; result: T }): Promise<T> {
  const path = paperStatePaths(directory).comments;
  await mkdir(dirname(path), { recursive: true });
  return await withFileLock(path, async () => {
    const current = await readCommentStore(directory);
    const { store, result } = update(current);
    const validated = paperCommentStoreSchema.parse(store);
    await atomicWritePrivateTextFile(path, `${JSON.stringify(validated, null, 2)}\n`);
    return result;
  });
}

export async function readReviewBundle(path: string): Promise<PaperReviewBundle> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new PaperStoreError(`Review bundle ${path} does not exist.`);
    throw new PaperStoreError(`Review bundle ${path} is not valid JSON.`);
  }
  const result = paperReviewBundleSchema.safeParse(parsed);
  if (!result.success) throw new PaperStoreError(`${path} is not a valid review bundle (${result.error.issues[0]?.path.join(".") ?? ""}: ${result.error.issues[0]?.message ?? "invalid"}).`);
  return result.data;
}

export async function writeNewFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PaperStoreError(`${path} already exists; choose another file name.`);
    throw error;
  }
}

export async function writeBuildOutput(outDirectory: string, html: string, log: string): Promise<{ html: string; log: string }> {
  await mkdir(outDirectory, { recursive: true });
  const htmlPath = join(outDirectory, "paper.html");
  const logPath = join(outDirectory, "compile-log.json");
  for (const [path, content] of [[htmlPath, html], [logPath, log]] as const) {
    const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
    await rename(temp, path);
  }
  return { html: htmlPath, log: logPath };
}

export interface PaperSourceEdit {
  /** Relative posix path of the source. */
  file: string;
  /** The decoded text the edit was planned against. */
  before: string;
  start: number;
  end: number;
  replacement: string;
}

export interface AppliedRepair {
  backup: string;
  sourceSha256Before: string;
  sourceSha256After: string;
}

/**
 * Applies one planned single-span edit (a repair or a dictation) with a byte-exact backup and a
 * byte-level read-back check (specs/latex-paper-workspace.md, "Repair"). The source must be valid
 * UTF-8: its bytes are compared, copied and restored as bytes, never as decoded text.
 */
export async function applyPaperSourceEdit(directory: string, edit: PaperSourceEdit, now: Date): Promise<AppliedRepair> {
  const source = join(directory, ...edit.file.split("/"));
  const info = await lstat(source);
  if (!info.isFile()) throw new PaperStoreError(`${edit.file} is not a regular file; the edit was refused.`);
  const original = await readFile(source);
  if (firstInvalidUtf8Offset(original) >= 0) {
    throw new PaperStoreError(`${edit.file} is not valid UTF-8, so it cannot be rewritten without changing its other bytes; nothing was written. Convert it to UTF-8 (for example with iconv) first.`);
  }
  if (strictUtf8.decode(original) !== edit.before) throw new PaperStoreError(`${edit.file} changed while the edit was planned; nothing was written.`);
  const prefix = Buffer.from(edit.before.slice(0, edit.start), "utf8");
  const suffix = Buffer.from(edit.before.slice(edit.end), "utf8");
  const expected = Buffer.concat([prefix, Buffer.from(edit.replacement, "utf8"), suffix]);
  // The span must sit on character boundaries of the original bytes.
  if (!original.subarray(0, prefix.length).equals(prefix) || !original.subarray(original.length - suffix.length).equals(suffix)) {
    throw new PaperStoreError(`The planned edit of ${edit.file} does not split its bytes cleanly; nothing was written.`);
  }
  const stamp = now.toISOString().replace(/[:.]/gu, "-");
  const backup = join(paperStatePaths(directory).backups, stamp, ...edit.file.split("/"));
  await mkdir(dirname(backup), { recursive: true });
  await writeFile(backup, original, { flag: "wx", mode: 0o444 });
  if (!(await readFile(backup)).equals(original)) throw new PaperStoreError(`The backup ${backup} does not match ${edit.file}; nothing was written.`);
  const temp = join(dirname(source), `.${edit.file.split("/").pop() ?? "source"}.${process.pid}.${Date.now()}.orvlet-repair.tmp`);
  await writeFile(temp, expected, { flag: "wx", mode: info.mode & 0o777 });
  try {
    await rename(temp, source);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  const written = await readFile(source);
  const intact = written.length === prefix.length + Buffer.byteLength(edit.replacement, "utf8") + suffix.length &&
    written.subarray(0, prefix.length).equals(original.subarray(0, prefix.length)) &&
    written.subarray(written.length - suffix.length).equals(original.subarray(original.length - suffix.length)) &&
    written.equals(expected);
  if (!intact) {
    await writeFile(source, original);
    throw new PaperStoreError(`The written ${edit.file} did not match the planned single edit; the original was restored from ${backup}.`);
  }
  const mode = (await stat(source)).mode & 0o777;
  if (mode !== (info.mode & 0o777)) await chmod(source, info.mode & 0o777);
  return { backup, sourceSha256Before: sha256(original), sourceSha256After: sha256(written) };
}
