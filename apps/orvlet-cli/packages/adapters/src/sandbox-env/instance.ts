// Instance folders of portable sandbox environments (specs/portable-sandbox-environments.md):
// preflight of declared inputs (fail closed before anything is created), building a new instance,
// clearing caches and removing only an owned instance.
import { chmod, lstat, mkdir, readdir, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SandboxEnvManifest } from "./manifest.js";
import { requireSecrets } from "./manifest.js";
import {
  INSTANCE_PREFIX,
  instanceFolder,
  instanceMarkerSchema,
  writeJsonAtomic,
  type InstanceMarker,
  type SandboxEnvPaths,
} from "./store.js";
import { bundleDigest, containedPath, copyFileVerified, copyVerified, fileSha256, listTree } from "./tree.js";

/** Upper bound for one bundle or one snapshot (bytes). */
export const SANDBOX_ENV_MAX_TREE_BYTES = 256 * 1024 * 1024;

export interface InstanceLayout {
  root: string;
  meta: string;
  work: string;
  tmp: string;
  mounts: string;
  bundles: string;
}

export function instanceLayout(root: string): InstanceLayout {
  return {
    root,
    meta: join(root, "meta"),
    work: join(root, "work"),
    tmp: join(root, "tmp"),
    mounts: join(root, "mounts"),
    bundles: join(root, "bundles"),
  };
}

export interface PreflightResult {
  /** Real paths of the mount sources, by mount name. */
  mounts: Map<string, string>;
  secrets: Map<string, string>;
}

/**
 * Checks every declared input before an instance is created or restored: mount sources exist as
 * folders or files, secrets are available, staged files and bundles match their pinned digests.
 * Throws on the first problem; nothing is created.
 */
export async function preflightInputs(manifest: SandboxEnvManifest, env: NodeJS.ProcessEnv): Promise<PreflightResult> {
  const mounts = new Map<string, string>();
  for (const mount of manifest.mounts) {
    const real = await realpath(mount.source).catch(() => undefined);
    if (!real) throw new Error(`Mount "${mount.name}" is missing: ${mount.source} does not exist. Nothing was changed.`);
    mounts.set(mount.name, real);
  }
  const secrets = requireSecrets(manifest, env);
  for (const entry of manifest.staged) {
    const info = await lstat(entry.source).catch(() => undefined);
    if (!info?.isFile()) throw new Error(`Staged file ${entry.source} is missing or not a regular file. Nothing was changed.`);
    if ((await fileSha256(entry.source)) !== entry.sha256) {
      throw new Error(`Staged file ${entry.source} does not match its pinned digest. Nothing was changed.`);
    }
  }
  for (const bundle of manifest.bundles) {
    const digest = await bundleDigest(bundle.source, SANDBOX_ENV_MAX_TREE_BYTES).catch((error: unknown) => {
      throw new Error(`Bundle ${bundle.kind}/${bundle.name} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (digest !== bundle.sha256) {
      throw new Error(`Bundle ${bundle.kind}/${bundle.name} does not match its pinned digest. Nothing was changed.`);
    }
  }
  return { mounts, secrets };
}

/**
 * Checks, before anything is changed, that the declared cache paths of `previous` and the staged
 * targets of `next` resolve inside the work folder without a symbolic link in any component (a
 * command may have planted one) and that every existing staged target is a regular file.
 */
export async function checkWorkPaths(layout: InstanceLayout, previous: SandboxEnvManifest, next: SandboxEnvManifest): Promise<void> {
  for (const cache of previous.cachePaths) await containedPath(layout.work, cache, `Cache path ${cache}`);
  for (const entry of next.staged) {
    const target = await containedPath(layout.work, entry.target, `Staged target ${entry.target}`);
    if (target.info && !target.info.isFile()) throw new Error(`Staged target ${entry.target} is not a regular file. Nothing was changed.`);
  }
}

/** Copies staged inputs and pinned bundles into an instance (again checking every digest). */
export async function installInputs(layout: InstanceLayout, manifest: SandboxEnvManifest): Promise<void> {
  for (const entry of manifest.staged) {
    const info = await stat(entry.source);
    await copyFileVerified(
      { root: dirname(entry.source), rel: basename(entry.source) },
      { root: layout.work, rel: entry.target },
      entry.sha256,
      info.mode & 0o777,
      `Staged target ${entry.target}`,
    );
  }
  for (const bundle of manifest.bundles) {
    const destination = join(layout.bundles, bundle.kind, bundle.name);
    await rm(destination, { recursive: true, force: true });
    const files = await listTree(bundle.source, SANDBOX_ENV_MAX_TREE_BYTES);
    // A single-file bundle lists itself with an empty path and is copied to `destination`.
    await copyVerified(bundle.source, destination, files);
    // Bundles are read-only inside the instance (the folder is also outside the writable roots).
    for (const file of files) await chmod(join(destination, ...(file.path ? file.path.split("/") : [])), file.mode & 0o555);
  }
}

/** Creates a new instance folder with its marker, mount links and inputs. Removes it again on failure. */
export async function buildInstance(
  paths: SandboxEnvPaths,
  manifest: SandboxEnvManifest,
  marker: InstanceMarker,
  preflight: PreflightResult,
): Promise<InstanceLayout> {
  const layout = instanceLayout(instanceFolder(paths, marker.instanceId));
  await mkdir(paths.instancesRoot, { recursive: true, mode: 0o700 });
  // `mkdir` without recursive fails if the folder exists: an id is never reused.
  await mkdir(layout.root, { mode: 0o700 });
  try {
    for (const folder of [layout.meta, layout.work, layout.tmp, layout.mounts, layout.bundles]) {
      await mkdir(folder, { mode: 0o700 });
    }
    await writeJsonAtomic(join(layout.meta, "instance.json"), marker);
    for (const mount of manifest.mounts) await symlink(preflight.mounts.get(mount.name)!, join(layout.mounts, mount.name));
    await installInputs(layout, manifest);
    return layout;
  } catch (error) {
    await rm(layout.root, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Removes the declared cache paths in the work folder (incompatible after a setup change). Every
 * path is resolved without following links before anything is removed; a link anywhere on a cache
 * path refuses the whole operation. `rm` removes links inside a cache folder, never their targets.
 */
export async function clearCaches(layout: InstanceLayout, manifest: SandboxEnvManifest): Promise<string[]> {
  const present: { cache: string; path: string }[] = [];
  for (const cache of manifest.cachePaths) {
    const resolved = await containedPath(layout.work, cache, `Cache path ${cache}`);
    if (resolved.info) present.push({ cache, path: resolved.path });
  }
  for (const { path } of present) await rm(path, { recursive: true, force: true });
  return present.map(({ cache }) => cache);
}

/** Whether the instance folder exists and carries this environment's marker for `instanceId`. */
export async function readOwnedMarker(
  paths: SandboxEnvPaths,
  name: string,
  instanceId: string,
): Promise<{ state: "live"; layout: InstanceLayout; marker: InstanceMarker } | { state: "missing" } | { state: "foreign"; reason: string }> {
  const layout = instanceLayout(instanceFolder(paths, instanceId));
  const info = await lstat(layout.root).catch(() => undefined);
  if (!info) return { state: "missing" };
  if (info.isSymbolicLink() || !info.isDirectory()) return { state: "foreign", reason: `${layout.root} is not a real folder` };
  if ((await realpath(layout.root)) !== join(await realpath(paths.instancesRoot), `${INSTANCE_PREFIX}${instanceId}`)) {
    return { state: "foreign", reason: `${layout.root} resolves outside the instances folder` };
  }
  const metaInfo = await lstat(layout.meta).catch(() => undefined);
  if (!metaInfo?.isDirectory() || metaInfo.isSymbolicLink()) return { state: "foreign", reason: "the instance marker folder is missing" };
  const text = await readFile(join(layout.meta, "instance.json"), "utf8").catch(() => undefined);
  const parsed = text ? instanceMarkerSchema.safeParse(JSON.parse(text)) : undefined;
  if (!parsed?.success || parsed.data.name !== name || parsed.data.instanceId !== instanceId) {
    return { state: "foreign", reason: "the instance marker does not name this environment and instance" };
  }
  return { state: "live", layout, marker: parsed.data };
}

/** Removes exactly one owned instance folder; refuses anything else. */
export async function removeOwnedInstance(paths: SandboxEnvPaths, name: string, instanceId: string): Promise<boolean> {
  const owned = await readOwnedMarker(paths, name, instanceId);
  if (owned.state === "missing") return false;
  if (owned.state === "foreign") throw new Error(`Refusing to remove ${instanceFolder(paths, instanceId)}: ${owned.reason}.`);
  // Bundles are read-only; make folders writable again so removal succeeds.
  await makeRemovable(owned.layout.root);
  await rm(owned.layout.root, { recursive: true, force: false });
  return true;
}

async function makeRemovable(folder: string): Promise<void> {
  const info = await lstat(folder);
  if (info.isSymbolicLink() || !info.isDirectory()) return;
  await chmod(folder, 0o700);
  for (const entry of await readdir(folder)) await makeRemovable(join(folder, entry));
}

/** Other instance folders (hidden from this instance's commands). */
export async function siblingInstances(paths: SandboxEnvPaths, instanceId: string): Promise<string[]> {
  const entries = await readdir(paths.instancesRoot).catch(() => [] as string[]);
  return entries
    .filter((entry) => entry.startsWith(INSTANCE_PREFIX) && entry !== `${INSTANCE_PREFIX}${instanceId}`)
    .map((entry) => join(paths.instancesRoot, entry));
}
