/** Retain available pinned-source and Go dependency notices before disposable build trees go away. */
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensureOllamaLicenseDirectory } from "./managedOllamaPaths.js";

const MAX_ENTRIES = 100_000;
const MAX_BYTES = 32 * 1024 ** 2;
const MAX_FILE_BYTES = 2 * 1024 ** 2;
const NOTICE_NAME = /^(?:python-license\.txt|licen[cs]e|copying|notice|copyright)(?:[._-].*)?$/iu;

export async function retainOllamaNotices(buildDirectory: string, revision: string, dependencyRoot = "go/pkg/mod",
  limits: { readonly maxFileBytes?: number; readonly maxBytes?: number } = {}): Promise<void> {
  const maxFileBytes = limits.maxFileBytes ?? MAX_FILE_BYTES;
  const maxBytes = limits.maxBytes ?? MAX_BYTES;
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1 || maxFileBytes > 32 * 1024 ** 2
    || !Number.isSafeInteger(maxBytes) || maxBytes < maxFileBytes || maxBytes > 64 * 1024 ** 2) {
    throw new Error("Invalid bounded notice retention limits.");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  let entries = 0;
  const visit = async (root: string, relative: string, origin: string): Promise<void> => {
    const children = await readdir(join(root, relative), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" && relative === "") return [];
      throw error;
    });
    for (const child of children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (++entries > MAX_ENTRIES) throw new Error("Ollama license collection exceeded its entry limit; the build was not accepted.");
      if (child.name === ".git" || child.name === "cache" || child.isSymbolicLink()) continue;
      const name = join(relative, child.name);
      if (child.isDirectory()) { await visit(root, name, origin); continue; }
      if (!child.isFile() || !NOTICE_NAME.test(child.name)) continue;
      const path = join(root, name);
      if ((await lstat(path)).size > maxFileBytes) throw new Error("An Ollama dependency notice exceeds the file limit; the build was not accepted.");
      const content = await readFile(path);
      const heading = Buffer.from(`\n----- ${origin}/${name} -----\n`);
      bytes += heading.length + content.length;
      if (bytes > maxBytes) throw new Error("Ollama dependency notices exceeded the retention limit; the build was not accepted.");
      chunks.push(heading, content);
    }
  };
  await visit(join(buildDirectory, "src"), "", "source");
  await visit(join(buildDirectory, dependencyRoot), "", dependencyRoot);
  if (!chunks.length) throw new Error("Ollama's license notices could not be retained; the build was not accepted.");
  const content = Buffer.concat(chunks);
  const hash = createHash("sha256").update(content).digest("hex");
  const directory = await ensureOllamaLicenseDirectory(dirname(buildDirectory));
  const path = join(directory, `${revision}-${hash}.txt`);
  try {
    await writeFile(path, content, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !content.equals(await readFile(path))) {
      throw new Error("Ollama's retained notice bundle has changed; existing data was preserved and the build was not accepted.");
    }
  }
}
