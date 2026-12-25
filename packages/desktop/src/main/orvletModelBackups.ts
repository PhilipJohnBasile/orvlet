/**
 * Row 2666: the disk a model keeps for previous revisions. The engine stores each verified revision under
 * `<models>/.revisions/<sha256>` and links the model's folder at the one in use, so a revision that no model links
 * is a backup a rollback can still reach. Nothing here touches a linked revision.
 */
import { readdir, readlink, rm, stat, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { OrvletEngineModel, OrvletEngineModelBackups } from "@orvlet/shared/orvlet-engine";

const REVISION = /^[0-9a-f]{64}$/u;

/** The distinct models folders the listed Orvlet models live in. */
async function modelsRoots(models: readonly OrvletEngineModel[]): Promise<string[]> {
  const roots = new Set<string>();
  for (const model of models) {
    if (model.source !== "orvlet") continue;
    const root = dirname(model.path);
    try {
      const entries = await readdir(root);
      if (entries.includes(".revisions")) roots.add(root);
    } catch {
      // A model that disappeared between listing and scanning adds no root.
    }
  }
  return [...roots];
}

async function bytesOf(path: string): Promise<number> {
  const info = await stat(path);
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    total += await bytesOf(join(path, entry.name));
  }
  return total;
}

/** Every kept revision no installed model links to, with the folders whose previous revision it is. */
export async function readModelBackups(models: readonly OrvletEngineModel[]): Promise<OrvletEngineModelBackups> {
  const items: OrvletEngineModelBackups["items"] = [];
  for (const root of await modelsRoots(models)) {
    const revisionsDirectory = join(root, ".revisions");
    let revisions: string[];
    try {
      revisions = (await readdir(revisionsDirectory)).filter((name) => REVISION.test(name));
    } catch {
      continue;
    }
    const linked = new Set<string>();
    for (const model of models) {
      if (model.source !== "orvlet" || dirname(model.path) !== root) continue;
      try {
        if ((await stat(model.path)).isDirectory() && (await readlink(model.path))) {
          linked.add(model.path.split("/").pop() ?? "");
        }
      } catch {
        // Not a link (a plain folder) and therefore not content-addressed.
      }
      try {
        const target = await readlink(model.path);
        const digest = target.split("/").filter(Boolean).pop();
        if (digest && REVISION.test(digest)) linked.add(digest);
      } catch {
        // Plain folders have no link target.
      }
    }
    const previous = new Map<string, string[]>();
    // The engine writes `.revisions/.previous-<folder>` (specs/model-revision-store.md); older
    // installs may have left the marker in the models root, so both are read.
    for (const directory of [revisionsDirectory, root]) {
      for (const name of await readdir(directory).catch(() => [] as string[])) {
        if (!name.startsWith(".previous-")) continue;
        try {
          const digest = (await readFile(join(directory, name), "utf8")).trim();
          previous.set(digest, [...(previous.get(digest) ?? []), name.slice(".previous-".length)]);
        } catch {
          // A marker that cannot be read names no backup.
        }
      }
    }
    for (const revision of revisions) {
      if (linked.has(revision)) continue;
      items.push({
        revision,
        bytes: await bytesOf(join(revisionsDirectory, revision)).catch(() => 0),
        folders: previous.get(revision) ?? [],
      });
    }
  }
  return { totalBytes: items.reduce((total, item) => total + item.bytes, 0), items };
}

/** Deletes every unlinked revision and the previous-revision markers that named it; linked revisions stay. */
export async function clearModelBackups(models: readonly OrvletEngineModel[]): Promise<OrvletEngineModelBackups> {
  const backups = await readModelBackups(models);
  const byRevision = new Set(backups.items.map((item) => item.revision));
  for (const root of await modelsRoots(models)) {
    for (const item of backups.items) {
      await rm(join(root, ".revisions", item.revision), { recursive: true, force: true }).catch(() => undefined);
    }
    for (const name of await readdir(root).catch(() => [] as string[])) {
      if (!name.startsWith(".previous-")) continue;
      try {
        const digest = (await readFile(join(root, name), "utf8")).trim();
        if (byRevision.has(digest)) await rm(join(root, name), { force: true });
      } catch {
        // A marker that cannot be read is left alone.
      }
    }
    for (const name of await readdir(join(root, ".revisions")).catch(() => [] as string[])) {
      if (!name.startsWith(".previous-")) continue;
      try {
        const digest = (await readFile(join(root, ".revisions", name), "utf8")).trim();
        if (byRevision.has(digest)) await rm(join(root, ".revisions", name), { force: true });
      } catch {
        // A marker that cannot be read is left alone.
      }
    }
  }
  return readModelBackups(models);
}
