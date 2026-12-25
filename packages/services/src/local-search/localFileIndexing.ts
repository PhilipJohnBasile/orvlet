// Local file search on the Local Host (specs/local-file-search.md): the indexing helpers — the
// folder walk, document text extraction and the engine-ready image bytes. Split out of
// localFileSearchService.ts to keep both files inside the repository's file-size limit.
import { execFile } from "node:child_process";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { LOCAL_SEARCH_TEXT_CHARS, isPlainTextDocument, localSearchExtension, localSearchKind } from "@orvlet/shared/local-file-search";

const MAX_DEPTH = 12;

/** The PDF text helper accepts these image types directly; other images are converted with sips. */
export const ENGINE_IMAGE_TYPES = new Set(["jpg", "jpeg", "png", "gif", "webp"]);

export function run(file: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim().slice(0, 500)));
      else resolve(String(stdout));
    });
  });
}

export function mimeOf(extension: string): string {
  return extension === "png" ? "image/png" : extension === "gif" ? "image/gif" : extension === "webp" ? "image/webp" : "image/jpeg";
}

/** Every indexable file under a chosen folder, deepest last; dot-folders, symlinks and other
 * kinds are skipped. */
export async function* walk(folder: string, signal: AbortSignal): AsyncGenerator<string> {
  const root = await realpath(folder);
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    if (signal.aborted) return;
    const { dir, depth } = stack.pop()!;
    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const path = join(dir, name);
      const info = await lstat(path).catch(() => undefined);
      if (!info || info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        if (depth < MAX_DEPTH) stack.push({ dir: path, depth: depth + 1 });
      } else if (info.isFile() && localSearchKind(name)) {
        yield path;
      }
    }
  }
}

/** The text of an indexed document, bounded; undefined for kinds without a text helper. */
export async function documentText(
  path: string,
  helpers: {
    pdfText?: (path: string, signal?: AbortSignal) => Promise<{ pages: Array<{ text: string }> }>;
    officeText?: (bytes: Uint8Array, kind: "docx" | "pptx" | "xlsx", signal?: AbortSignal) => Promise<string>;
  },
  signal: AbortSignal,
): Promise<string | undefined> {
  const extension = localSearchExtension(path);
  if (isPlainTextDocument(path)) return (await readFile(path, "utf8")).slice(0, LOCAL_SEARCH_TEXT_CHARS);
  if (extension === "pdf" && helpers.pdfText) {
    return (await helpers.pdfText(path, signal)).pages.map((page) => page.text).join("\n").slice(0, LOCAL_SEARCH_TEXT_CHARS);
  }
  if ((extension === "docx" || extension === "pptx" || extension === "xlsx") && helpers.officeText) {
    return (await helpers.officeText(new Uint8Array(await readFile(path)), extension, signal)).slice(0, LOCAL_SEARCH_TEXT_CHARS);
  }
  return undefined;
}

/** JPEG/PNG/GIF/WebP bytes the engine accepts; other images are converted with sips. */
export async function engineImage(path: string, work: string, signal: AbortSignal): Promise<{ mimeType: string; bytes: Uint8Array }> {
  const extension = localSearchExtension(path);
  if (ENGINE_IMAGE_TYPES.has(extension)) return { mimeType: mimeOf(extension), bytes: new Uint8Array(await readFile(path)) };
  const converted = join(work, `${crypto.randomUUID()}.jpg`);
  await run("/usr/bin/sips", ["-s", "format", "jpeg", "-Z", "1024", path, "--out", converted], signal);
  return { mimeType: "image/jpeg", bytes: new Uint8Array(await readFile(converted)) };
}
