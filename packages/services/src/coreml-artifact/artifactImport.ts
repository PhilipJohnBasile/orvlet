// Transactional import of a prebuilt Neural Engine artifact (row 2473, specs/coreml-artifact-import.md).
import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface ArtifactManifest {
  version: 1;
  artifacts: Record<string, { dir: string; importedAt: number }>;
}

export interface ArtifactImportChecks {
  /** Compiles the copied artifact once; returns the path of the compiled artifact inside the final folder. */
  compile(stagedPath: string): Promise<string>;
  /** True when the compiled artifact's outputs match the reference. */
  parity(compiledPath: string): Promise<boolean>;
  /** True when the compute plan places the model on the Neural Engine as expected. */
  placement(compiledPath: string): Promise<boolean>;
}

export type ArtifactImportResult = { ok: true; name: string; dir: string } | { ok: false; reason: string };

const MANIFEST = "manifest.json";

export async function readManifest(registry: string): Promise<ArtifactManifest> {
  try {
    const parsed = JSON.parse(await readFile(join(registry, MANIFEST), "utf8")) as ArtifactManifest;
    if (parsed?.version === 1 && typeof parsed.artifacts === "object" && parsed.artifacts !== null) return parsed;
  } catch {
    // A missing or unreadable manifest is an empty registry.
  }
  return { version: 1, artifacts: {} };
}

export async function importArtifact(options: {
  registry: string;
  name: string;
  source: string;
  checks: ArtifactImportChecks;
  now?: () => number;
  /** Test hook: runs after the checks pass and before publishing; throwing here simulates a kill (no cleanup). */
  beforePublish?: () => Promise<void>;
}): Promise<ArtifactImportResult> {
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(options.name)) return { ok: false, reason: "An artifact name is 1 to 64 letters, digits, dot, dash or underscore." };
  const id = randomUUID();
  const dir = `artifacts/${id}`;
  const finalPath = join(options.registry, dir);
  await mkdir(finalPath, { recursive: true });
  const cleanup = () => rm(finalPath, { recursive: true, force: true });
  try {
    await cp(options.source, join(finalPath, "source"), { recursive: true });
    const compiled = await options.checks.compile(join(finalPath, "source"));
    if (!(await options.checks.parity(compiled))) {
      await cleanup();
      return { ok: false, reason: "The parity gate failed; the previous artifact stays registered." };
    }
    if (!(await options.checks.placement(compiled))) {
      await cleanup();
      return { ok: false, reason: "The placement probe failed; the previous artifact stays registered." };
    }
  } catch (error) {
    await cleanup();
    return { ok: false, reason: `Import failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  await options.beforePublish?.();
  const manifest = await readManifest(options.registry);
  const previous = manifest.artifacts[options.name];
  manifest.artifacts[options.name] = { dir, importedAt: (options.now ?? Date.now)() };
  const temporary = join(options.registry, `${MANIFEST}.tmp-${id}`);
  await writeFile(temporary, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  await rename(temporary, join(options.registry, MANIFEST));
  if (previous) await rm(join(options.registry, previous.dir), { recursive: true, force: true });
  return { ok: true, name: options.name, dir };
}

/** After a kill: removes artifact folders and temp manifests the manifest does not name. Returns what it removed. */
export async function sweepUnregisteredArtifacts(registry: string): Promise<string[]> {
  const manifest = await readManifest(registry);
  const named = new Set(Object.values(manifest.artifacts).map((entry) => entry.dir.replace(/^artifacts\//u, "")));
  const removed: string[] = [];
  for (const entry of await readdir(join(registry, "artifacts")).catch(() => [] as string[])) {
    if (!named.has(entry)) {
      await rm(join(registry, "artifacts", entry), { recursive: true, force: true });
      removed.push(`artifacts/${entry}`);
    }
  }
  for (const entry of await readdir(registry).catch(() => [] as string[])) {
    if (entry.startsWith(`${MANIFEST}.tmp-`)) {
      await rm(join(registry, entry), { force: true });
      removed.push(entry);
    }
  }
  return removed;
}
