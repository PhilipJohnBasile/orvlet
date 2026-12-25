/** A record-anchored inventory bounds validation and removal of source and private Python files. */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink, writeFile, unlink, rmdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { MANAGED_ENGINE_INCOMPLETE_MARKER, type ManagedEngineBuild } from "@orvlet/shared/managed-engine-installs";
import { sha256File } from "./managedEngineFileHash.js";

const INVENTORY = ".orvlet-files.json";
const entrySchema = z.strictObject({
  path: z.string().min(1).max(2048).refine((p) => !p.startsWith("/") && !p.split("/").some((v) => !v || v === "." || v === "..")),
  kind: z.enum(["file", "directory", "link"]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(), target: z.string().max(2048).optional(),
});
type Entry = z.infer<typeof entrySchema>;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function walk(root: string, prefix = "", entries: Entry[] = []): Promise<Entry[]> {
  for (const name of (await readdir(join(root, prefix))).sort()) {
    if (!prefix && [INVENTORY, MANAGED_ENGINE_INCOMPLETE_MARKER].includes(name)) continue;
    const path = prefix ? `${prefix}/${name}` : name;
    if (entries.length >= 100_000) throw new Error("oMLX tree exceeds the bounded inventory limit.");
    const full = join(root, path);
    const info = await lstat(full);
    if (info.isDirectory()) {
      entries.push({ path, kind: "directory" });
      await walk(root, path, entries);
    } else if (info.isFile() && info.nlink === 1) entries.push({ path, kind: "file", sha256: await sha256File(full) });
    else if (info.isSymbolicLink()) {
      const target = await readlink(full);
      if (!resolve(full, "..", target).startsWith(resolve(root) + sep)) throw new Error("oMLX tree has an external symbolic link.");
      entries.push({ path, kind: "link", target });
    } else throw new Error("oMLX tree has a special file or hard link; it was preserved.");
  }
  return entries;
}

export async function sealOmlxTree(root: string): Promise<string> {
  const bytes = Buffer.from(JSON.stringify(await walk(root)) + "\n");
  if (bytes.length > 32 * 1024 ** 2) throw new Error("oMLX inventory exceeds its size limit.");
  await writeFile(join(root, INVENTORY), bytes, { flag: "wx", mode: 0o600 });
  return digest(bytes);
}

export async function validateOmlxTree(build: ManagedEngineBuild, retry: boolean): Promise<Entry[]> {
  const root = build.installPath;
  const info = await lstat(join(root, INVENTORY)).catch((e: NodeJS.ErrnoException) => {
    if (retry && e.code === "ENOENT") return undefined;
    throw e;
  });
  if (!info) {
    if ((await readdir(root)).length !== 0) throw new Error("oMLX removal inventory is missing from a nonempty build.");
    return [];
  }
  if (!info.isFile() || info.nlink !== 1 || info.size > 32 * 1024 ** 2) throw new Error("oMLX inventory is linked, invalid or oversized.");
  const bytes = await readFile(join(root, INVENTORY));
  if (digest(bytes) !== build.treeSha256) throw new Error("oMLX inventory does not match the recorded seal.");
  const expected = z.array(entrySchema).max(100_000).parse(JSON.parse(bytes.toString("utf8")));
  const actual = await walk(root);
  const map = new Map(expected.map((e) => [e.path, e]));
  if (map.size !== expected.length) throw new Error("oMLX inventory contains duplicate paths.");
  for (const entry of actual) {
    if (JSON.stringify(entry) !== JSON.stringify(map.get(entry.path))) throw new Error(`oMLX build contains changed or unrecognized data: ${entry.path}.`);
  }
  if (!retry && actual.length !== expected.length) throw new Error("oMLX build files are missing.");
  return actual;
}

export async function removeOmlxTree(build: ManagedEngineBuild): Promise<void> {
  const entries = await validateOmlxTree(build, true);
  // The inventory remains until all children are gone, so an interrupted removal can be retried.
  for (const entry of entries.filter((e) => e.kind !== "directory")) await unlink(join(build.installPath, entry.path));
  for (const entry of entries.filter((e) => e.kind === "directory").sort((a, b) => b.path.length - a.path.length)) await rmdir(join(build.installPath, entry.path));
  for (const name of [MANAGED_ENGINE_INCOMPLETE_MARKER, INVENTORY]) {
    await unlink(join(build.installPath, name)).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
  }
  await rmdir(build.installPath);
}
