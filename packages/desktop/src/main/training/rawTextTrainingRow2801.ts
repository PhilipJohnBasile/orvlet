/**
 * Continued pretraining input (row 2801, specs/train-continued-pretraining-row2801.md): copies the chosen raw text
 * folder (or file) and the replay file into the job's private directory, so a later change or removal of the
 * originals cannot alter a running or resumed job. Only regular, non-symlink text files are taken.
 */
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";

/** Same suffixes the worker reads (`TEXT_SUFFIXES` in orvlet_pretrain_mix.py). */
const TEXT_SUFFIXES = new Set([".txt", ".md", ".py", ".js", ".ts", ".tsx", ".json", ".jsonl", ".rs", ".go", ".c", ".h", ".cpp", ".java", ".swift", ".html", ".css", ".csv"]);
const MAX_FILES = 20_000;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

export interface RawTextInput {
  readonly name: string;
  readonly sha256: string;
  readonly files: number;
  /** Copies the text into `dataDirectory` and the replay file into its sibling `replay` directory; returns the replay copy. */
  stage(dataDirectory: string): Promise<{ replayFile?: string }>;
}

async function listTextFiles(root: string): Promise<{ path: string; size: number }[]> {
  const found: { path: string; size: number }[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && TEXT_SUFFIXES.has(extname(entry.name).toLowerCase())) {
        found.push({ path, size: (await lstat(path)).size });
        if (found.length > MAX_FILES) throw new Error(`The text folder has more than ${MAX_FILES.toLocaleString("en-US")} text files.`);
      }
    }
  };
  await walk(root);
  return found;
}

async function digest(paths: readonly string[], root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const path of paths) hash.update(relative(root, path)).update("\0").update(await readFile(path)).update("\0");
  return hash.digest("hex");
}

/** Reads and admits a raw text source; throws a user-facing message when it holds no usable text. */
export async function readRawTextInput(source: string, replayFile: string | undefined): Promise<RawTextInput> {
  const info = await lstat(source).catch(() => undefined);
  if (!info || info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error(`${source} is not a text folder or file.`);
  const root = info.isDirectory() ? await realpath(source) : dirname(source);
  const files = info.isDirectory() ? await listTextFiles(root) : [{ path: source, size: info.size }];
  if (files.length === 0) throw new Error(`${source} holds no text files (${[...TEXT_SUFFIXES].join(" ")}).`);
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL_BYTES) throw new Error("The text is larger than 1 GB; split it into smaller sets.");
  if (files.every((file) => file.size === 0)) throw new Error(`${source} holds only empty files.`);
  if (replayFile !== undefined) {
    const replayInfo = await lstat(replayFile).catch(() => undefined);
    if (!replayInfo?.isFile()) throw new Error(`${replayFile} is not a replay file.`);
  }
  const paths = files.map((file) => file.path);
  return {
    name: basename(source),
    sha256: await digest(paths, root),
    files: files.length,
    async stage(dataDirectory) {
      for (const file of paths) {
        const target = join(dataDirectory, relative(root, file));
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await copyFile(file, target);
      }
      if (replayFile === undefined) return {};
      const target = join(dirname(dataDirectory), "replay", basename(replayFile));
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await copyFile(replayFile, target);
      return { replayFile: target };
    },
  };
}
