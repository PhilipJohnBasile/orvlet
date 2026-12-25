import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, open, realpath, readdir, rename, rm, unlink } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

const FILE_LIMIT = 1024 * 1024;

/** Private atomic file operations for the Main-owned synthetic training store. */
export class SyntheticRecipeFilesV153Row1421 {
  readonly root: string;
  readonly recipes: string;
  readonly runs: string;
  readonly exports: string;

  constructor(root: string) {
    const base = resolve(root);
    this.root = base;
    this.recipes = join(base, "recipes");
    this.runs = join(base, "runs");
    this.exports = join(base, "exports");
  }

  async prepare(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const rootInfo = await lstat(this.root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("Synthetic training data folders must be regular directories.");
    await chmod(this.root, 0o700);
    const rootReal = await realpath(this.root);
    for (const path of [this.recipes, this.runs, this.exports]) {
      await mkdir(path, { recursive: true, mode: 0o700 });
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Synthetic training data folders must be regular directories.");
      await chmod(path, 0o700);
      const actual = await realpath(path);
      if (actual !== join(rootReal, path.split(sep).at(-1) ?? "")) {
        throw new Error("Synthetic training data folders must not redirect outside their owner directory.");
      }
    }
  }

  async read(path: string): Promise<string> {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > FILE_LIMIT) throw new Error("Synthetic training data file is too large or is not a regular file.");
      const chunks: Buffer[] = [];
      let length = 0;
      const buffer = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
        if (length > FILE_LIMIT) throw new Error("Synthetic training data file is too large or is not a regular file.");
        chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
      }
      return Buffer.concat(chunks, length).toString("utf8");
    } finally {
      await handle.close();
    }
  }

  async write(path: string, content: string, replace: boolean): Promise<void> {
    const temporary = join(dirname(path), `.pending-${randomUUID()}`);
    try {
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        await handle.writeFile(content, { encoding: "utf8" });
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (replace) await rename(temporary, path);
      else {
        await link(temporary, path);
        await unlink(temporary);
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async list(directory: string, filename: RegExp): Promise<string[]> {
    return (await readdir(directory)).filter((name) => filename.test(name)).sort();
  }
}
