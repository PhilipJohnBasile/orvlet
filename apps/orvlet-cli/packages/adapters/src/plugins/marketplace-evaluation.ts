import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isOfficialMarketplaceId } from "@orvlet/contracts";
import { sanitizePluginId } from "./helpers.js";
import type { InstalledPluginRecord, InstalledPluginEvaluationSnapshot, EvaluationTreeEntry } from "./marketplace-types.js";
import { INSTALLED_PLUGINS_FILE } from "./marketplace-policy.js";
import { saveInstalledPlugins, normalizeInstalledPluginsState } from "./marketplace-records.js";

export async function readEvaluationTree(root: string): Promise<EvaluationTreeEntry[]> {
  const entries: EvaluationTreeEntry[] = [];
  let bytes = 0;
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("Plugin comparison sources and data must be real directories without symbolic links.");
    }
    const names = (await readdir(directory)).sort();
    for (const name of names) {
      const path = prefix ? `${prefix}/${name}` : name;
      const fullPath = join(directory, name);
      const before = await lstat(fullPath);
      if (before.isSymbolicLink() || (!before.isDirectory() && !before.isFile())) {
        throw new Error("Plugin comparison sources and data cannot contain symbolic links or special files.");
      }
      if (entries.length >= 1_000) throw new Error("Plugin comparison closure exceeds 1,000 entries.");
      if (before.isDirectory()) {
        entries.push({ path, kind: "directory" });
        await visit(fullPath, path);
      } else {
        bytes += before.size;
        if (bytes > 50 * 1024 * 1024) throw new Error("Plugin comparison closure exceeds 50 MiB.");
        const handle = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const opened = await handle.stat();
          if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev) {
            throw new Error("Plugin comparison input changed while it was read.");
          }
          const content = Buffer.alloc(before.size);
          let offset = 0;
          while (offset < content.length) {
            const result = await handle.read(content, offset, content.length - offset, offset);
            if (!result.bytesRead) throw new Error("Plugin comparison input changed while it was read.");
            offset += result.bytesRead;
          }
          const after = await handle.stat();
          if (content.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.mode !== before.mode) {
            throw new Error("Plugin comparison input changed while it was read.");
          }
          entries.push({ path, kind: "file", mode: before.mode & 0o777, bytes: content });
        } finally {
          await handle.close();
        }
      }
    }
  };
  await visit(root, "");
  return entries;
}

export function evaluationTreeHash(entries: readonly EvaluationTreeEntry[]): string {
  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update(JSON.stringify(entry.kind === "file"
      ? [entry.path, entry.kind, entry.mode, entry.bytes.length, createHash("sha256").update(entry.bytes).digest("hex")]
      : [entry.path, entry.kind]));
    hash.update("\n");
  }
  return hash.digest("hex");
}

export async function writeEvaluationTree(root: string, entries: readonly EvaluationTreeEntry[]): Promise<void> {
  await mkdir(root, { mode: 0o700 });
  for (const entry of entries) {
    const target = join(root, ...entry.path.split("/"));
    if (entry.kind === "directory") await mkdir(target, { mode: 0o700 });
    else {
      await writeFile(target, entry.bytes, { flag: "wx", mode: 0o600 });
      await chmod(target, entry.mode);
    }
  }
}

/** No install, recovery, marketplace refresh or shared write is performed by this owner call. */
export async function createInstalledPluginEvaluationSnapshot(input: {
  pluginId: string;
  storageRoot: string;
}): Promise<InstalledPluginEvaluationSnapshot> {
  const installedPath = join(input.storageRoot, INSTALLED_PLUGINS_FILE);
  const installedBytes = await readFile(installedPath).catch((error: NodeJS.ErrnoException) => {
    // No installed-plugin records yet: nothing is installed, so the target cannot be either.
    if (error.code === "ENOENT") throw new Error("The comparison plugin must be installed locally with one exact ID.");
    throw error;
  });
  const records = normalizeInstalledPluginsState(JSON.parse(installedBytes.toString("utf8"))).plugins;
  if (records.some((record) => record.dependencies !== undefined && (!Array.isArray(record.dependencies) || record.dependencies.some((dependency: unknown) => typeof dependency !== "string")))) {
    throw new Error("Installed plugin dependency records are invalid for comparison.");
  }
  if (!/^[a-z0-9][a-z0-9._-]{0,127}@[a-z0-9][a-z0-9._-]{0,127}$/u.test(input.pluginId)) {
    throw new Error("--compare-plugin requires an exact installed name@marketplace ID.");
  }
  const selected = records.filter((record) => record.id === input.pluginId);
  if (selected.length !== 1) throw new Error("The comparison plugin must be installed locally with one exact ID.");
  const target = selected[0]!;
  if (isOfficialMarketplaceId(target.marketplace)) {
    throw new Error("Builtin plugin comparison is not supported: ordinary reseeding can replace its pinned source.");
  }
  if (records.some((record) => record.id !== target.id && record.dependencies?.some((dependency) => dependency === target.id || (record.marketplace === target.marketplace && dependency === target.name)))) {
    throw new Error("The comparison plugin has installed dependents; baseline removal would change another plugin's configuration.");
  }
  const ids = new Set<string>();
  const dataIds = new Set<string>();
  const dataRoot = join(input.storageRoot, "data");
  const dataInfo = await lstat(dataRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const data = dataInfo ? await readEvaluationTree(dataRoot) : [];
  if (dataInfo && evaluationTreeHash(data) !== evaluationTreeHash(await readEvaluationTree(dataRoot))) {
    throw new Error("Installed plugin data changed while its comparison snapshot was captured.");
  }
  let entryCount = data.length;
  let byteCount = data.reduce((total, entry) => total + (entry.kind === "file" ? entry.bytes.length : 0), 0);
  const captured: { record: InstalledPluginRecord; source: EvaluationTreeEntry[] }[] = [];
  for (const record of records) {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}@[a-z0-9][a-z0-9._-]{0,127}$/u.test(record.id) || record.id !== `${record.name}@${record.marketplace}` || ids.has(record.id) || dataIds.has(sanitizePluginId(record.id)) || !isAbsolute(record.installPath)) {
      throw new Error("Installed plugin identities or local paths are invalid or ambiguous for comparison.");
    }
    ids.add(record.id);
    dataIds.add(sanitizePluginId(record.id));
    const source = await readEvaluationTree(record.installPath);
    if (evaluationTreeHash(source) !== evaluationTreeHash(await readEvaluationTree(record.installPath))) {
      throw new Error("Installed plugin source changed while its comparison snapshot was captured.");
    }
    entryCount += source.length;
    byteCount += source.reduce((total, entry) => total + (entry.kind === "file" ? entry.bytes.length : 0), 0);
    if (entryCount > 1_000 || byteCount > 50 * 1024 * 1024) {
      throw new Error("Installed plugin comparison snapshot exceeds 1,000 entries or 50 MiB in total.");
    }
    captured.push({ record: structuredClone(record), source });
  }
  if (!(await readFile(installedPath)).equals(installedBytes)) {
    throw new Error("Installed plugin records changed while the comparison snapshot was captured.");
  }
  const sourceHash = evaluationTreeHash(captured.find((entry) => entry.record.id === target.id)!.source);
  const root = await mkdtemp(join(tmpdir(), "orvlet-eval-plugin-"));
  let disposed = false;
  return Object.freeze({
    id: target.id,
    name: target.name,
    marketplace: target.marketplace,
    sourceHash,
    async materialize(condition: "baseline" | "treatment") {
      if (disposed) throw new Error("The plugin comparison snapshot is already disposed.");
      if (condition !== "baseline" && condition !== "treatment") throw new Error("Invalid plugin comparison condition.");
      const storageRoot = await mkdtemp(join(root, `${condition}-`));
      const pluginStorageRoot = join(storageRoot, "cli", "plugins");
      try {
        await mkdir(join(pluginStorageRoot, "sources"), { recursive: true, mode: 0o700 });
        await writeEvaluationTree(join(pluginStorageRoot, "data"), data);
        const materialized: InstalledPluginRecord[] = [];
        let targetRoot: string | null = null;
        for (const entry of captured) {
          if (condition === "baseline" && entry.record.id === target.id) continue;
          const installPath = join(pluginStorageRoot, "sources", sanitizePluginId(entry.record.id));
          await writeEvaluationTree(installPath, entry.source);
          if (evaluationTreeHash(await readEvaluationTree(installPath)) !== evaluationTreeHash(entry.source)) {
            throw new Error("Materialized plugin source does not match the captured bytes and modes.");
          }
          materialized.push({ ...entry.record, installPath });
          if (entry.record.id === target.id) targetRoot = installPath;
        }
        await saveInstalledPlugins(pluginStorageRoot, { version: 1, plugins: materialized });
        return Object.freeze({ storageRoot, pluginStorageRoot, targetRoot });
      } catch (error) {
        await rm(storageRoot, { recursive: true, force: true });
        throw error;
      }
    },
    async dispose() {
      disposed = true;
      await rm(root, { recursive: true, force: true });
    },
  });
}
