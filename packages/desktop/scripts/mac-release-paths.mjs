import { createReadStream } from "node:fs";
import { opendir, readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// macOS uses a two-character shard and a 30-character per-user directory.
const tempPrefix = "/var/folders/";
const tempRoot = /\/var\/folders\/[a-z0-9_]{2}\/[a-z0-9_-]{30}(?![a-z0-9_-])/iu;

async function containsPath(path, patterns, overlap) {
  let tail = Buffer.alloc(0);
  for await (const chunk of createReadStream(path)) {
    const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    if (patterns.some((value) => bytes.includes(value))) return true;
    if (bytes.includes(tempPrefix) && tempRoot.test(bytes.toString("latin1"))) return true;
    tail = bytes.subarray(Math.max(0, bytes.length - overlap));
  }
  return false;
}

/** Check the actual signed bytes, including helper debug maps, extensions and app.asar. */
export async function assertReleasePathPrivacy({ app, workspace, home = homedir() }) {
  const roots = [resolve(home), resolve(workspace)];
  const patterns = [...new Set(roots.flatMap((root) => [root, pathToFileURL(root).pathname]))];
  const overlap = Math.max(tempPrefix.length + 3 + 30, ...patterns.map((value) => Buffer.byteLength(value) - 1));

  async function visit(directory) {
    for await (const entry of await opendir(directory)) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      if (entry.isSymbolicLink()) {
        const target = await readlink(path);
        if (!tempRoot.test(target) && !patterns.some((value) => target.includes(value))) continue;
      } else if (!entry.isFile() || !(await containsPath(path, patterns, overlap))) {
        continue;
      }
      throw new Error(`Local build path in ${relative(app, path)}. Rebuild the resource before notarization.`);
    }
  }

  await visit(app);
}
