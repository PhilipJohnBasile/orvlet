import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

const MODEL_METADATA = new Set([".orvlet-model.json", ".orvlet-structured-pruning.json", ".orvlet-lineage.json", ".orvlet-model-card.md"]);
const REPORT_FILE = /^\.orvlet-training-evaluation-[0-9a-f-]{36}\.json$/u;

/** Stable regular-file reads for training evaluation evidence (symbolic links refused). */
async function openRegularFile(path: string) {
  if (!constants.O_NOFOLLOW) throw new Error("The filesystem cannot safely reject symbolic links.");
  return open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
}

export async function readRegularFile(path: string): Promise<Buffer> {
  const handle = await openRegularFile(path);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("The evidence path is not a regular file.");
    const content = await handle.readFile();
    const after = await handle.stat();
    if (
      info.dev !== after.dev ||
      info.ino !== after.ino ||
      info.size !== after.size ||
      info.mtimeMs !== after.mtimeMs ||
      info.ctimeMs !== after.ctimeMs
    ) {
      throw new Error("The evidence file changed while it was being read.");
    }
    return content;
  } finally {
    await handle.close();
  }
}

export async function hashRegularFile(path: string): Promise<string> {
  const handle = await openRegularFile(path);
  const hash = createHash("sha256");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("The evidence path is not a regular file.");
    const stream = handle.createReadStream({ autoClose: false });
    for await (const chunk of stream) hash.update(chunk as Buffer);
    const after = await handle.stat();
    if (
      info.dev !== after.dev ||
      info.ino !== after.ino ||
      info.size !== after.size ||
      info.mtimeMs !== after.mtimeMs ||
      info.ctimeMs !== after.ctimeMs
    ) {
      throw new Error("The evidence file changed while it was being hashed.");
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

/** Hashes model files in a stable name order and refuses links or special files. */
export async function hashTrainingModelDirectory(root: string): Promise<string> {
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("The model folder is not a regular directory.");
  const hash = createHash("sha256");
  hash.update("orvlet-mlx-model-tree-v1\0");

  const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
    const before = await lstat(directory);
    if (!before.isDirectory() || before.isSymbolicLink()) throw new Error("The model tree contains a linked directory.");
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!relativeDirectory && MODEL_METADATA.has(entry.name)) continue;
      if (!relativeDirectory && REPORT_FILE.test(entry.name)) continue;
      const path = join(directory, entry.name);
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error("The model tree contains a symbolic link.");
      if (info.isDirectory()) {
        hash.update(`directory\0${relative}\0`);
        await visit(path, relative);
        continue;
      }
      if (!info.isFile()) throw new Error("The model tree contains a special file.");
      hash.update(`file\0${relative}\0${info.size}\0`);
      const before = `${info.size}:${info.mtimeMs}`;
      const fileHash = await hashRegularFile(path);
      const after = await lstat(path);
      if (!after.isFile() || `${after.size}:${after.mtimeMs}` !== before) throw new Error("The model tree changed while it was being hashed.");
      hash.update(fileHash);
      hash.update("\0");
    }
    const after = await lstat(directory);
    if (
      !after.isDirectory() ||
      after.isSymbolicLink() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw new Error("The model directory changed while it was being hashed.");
    }
  };

  await visit(root, "");
  return hash.digest("hex");
}
