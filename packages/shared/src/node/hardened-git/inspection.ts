// What a repository would run on a user action, so the user can decide whether to trust it
// (specs/git-hardening.md, "What needs trust"): its program-naming configuration, its hook files,
// and the working-tree files those hooks and values refer to (husky's `.husky/pre-commit`,
// `./scripts/lint.sh`). A change to any of them changes the digest and asks again.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isExecutingEntry, isRepositoryScope, type GitConfigScope, type RepositoryGitProfile } from "./policy.js";

export type GitRepositoryTrustItem =
  | { kind: "config"; scope: GitConfigScope; key: string; value: string | null; origin: string }
  | { kind: "hook"; name: string; path: string; sha256: string }
  | { kind: "file"; path: string; sha256: string };

export interface GitRepositoryTrustInspection {
  items: GitRepositoryTrustItem[];
  /** SHA-256 over every item; a changed digest asks again. Empty items give an empty digest. */
  digest: string;
  /** The repository's top folder (or common directory for a bare repository); the decision key when no identity is given. */
  repositoryRoot: string | null;
}

export interface RepositoryLocations {
  commonDirectory: string;
  topLevel: string | null;
}

/** Referenced files hashed per repository, and the most bytes read from one. */
const MAX_REFERENCED_FILES = 64;
const MAX_REFERENCED_BYTES = 1024 * 1024;
/** Hooks and referenced scripts are followed this many levels deep. */
const REFERENCE_DEPTH = 2;

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function sha256Of(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function hookFiles(directory: string): Promise<Array<{ name: string; path: string; sha256: string }>> {
  let names: string[];
  try {
    if (!(await stat(directory)).isDirectory()) return [];
    names = await readdir(directory);
  } catch {
    return [];
  }
  const hooks: Array<{ name: string; path: string; sha256: string }> = [];
  for (const name of names.sort()) {
    if (name.endsWith(".sample") || name.startsWith(".")) continue;
    const path = join(directory, name);
    if (!(await isExecutableFile(path))) continue;
    hooks.push({ name, path, sha256: await sha256Of(path) });
  }
  return hooks;
}

/** The hooks folder the repository controls, or null when the user's absolute hooks path is used. */
export function repositoryHooksDirectory(profile: RepositoryGitProfile, locations: RepositoryLocations): string | null {
  const hooksPath = profile.entries.filter((entry) => entry.key === "core.hookspath").at(-1);
  if (!hooksPath || hooksPath.value === null || hooksPath.value === "") return join(locations.commonDirectory, "hooks");
  if (isAbsolute(hooksPath.value)) return isRepositoryScope(hooksPath.scope) ? hooksPath.value : null;
  return resolve(locations.topLevel ?? locations.commonDirectory, hooksPath.value);
}

export function trustDigest(items: readonly GitRepositoryTrustItem[]): string {
  if (items.length === 0) return "";
  const hash = createHash("sha256");
  for (const item of items) {
    const parts =
      item.kind === "config"
        ? ["config", item.scope, item.key, item.value ?? "\u0001"]
        : item.kind === "hook"
          ? ["hook", item.name, item.sha256]
          : ["file", item.path, item.sha256];
    hash.update(parts.join("\0")).update("\n");
  }
  return hash.digest("hex");
}

/** Path-like words of a hook script or a configuration value (`./x.sh`, `scripts/lint`, `.husky/h`). */
export function referencedPathWords(text: string): string[] {
  const words = new Set<string>();
  for (const match of text.matchAll(/(?:^|[\s'"`=;(|&<>{}$])((?:\.{1,2}\/|\/|[\w.-]+\/)[\w./@+-]*[\w@+-])/gu)) words.add(match[1]!);
  return [...words];
}

async function insideRepository(root: string, candidate: string): Promise<string | null> {
  try {
    const real = await realpath(candidate);
    const realRoot = await realpath(root);
    const rel = relative(realRoot, real);
    if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) return null;
    const info = await stat(real);
    return info.isFile() && info.size <= MAX_REFERENCED_BYTES ? real : null;
  } catch {
    return null;
  }
}

/** Working-tree files the hooks and program values refer to, followed `REFERENCE_DEPTH` levels. */
async function referencedFiles(root: string, texts: string[], seeds: string[]): Promise<Array<{ path: string; sha256: string }>> {
  const found = new Map<string, string>();
  let frontier = texts;
  const add = async (path: string) => {
    if (found.has(path) || found.size >= MAX_REFERENCED_FILES) return false;
    found.set(path, await sha256Of(path));
    return true;
  };
  for (const seed of seeds) {
    const inside = await insideRepository(root, seed);
    if (inside) await add(inside);
  }
  for (let depth = 0; depth < REFERENCE_DEPTH && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const text of frontier) {
      for (const word of referencedPathWords(text)) {
        const inside = await insideRepository(root, isAbsolute(word) ? word : resolve(root, word));
        if (inside && (await add(inside))) next.push(await readFile(inside, "utf8").catch(() => ""));
      }
    }
    frontier = next;
  }
  return [...found].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, sha256]) => ({ path, sha256 }));
}

/** husky keeps its shims in `.husky/_` and the scripts they run next to it: all of them count. */
async function huskyScripts(hooksDirectory: string): Promise<string[]> {
  if (basename(hooksDirectory) !== "_") return [];
  const parent = dirname(hooksDirectory);
  const names = await readdir(parent).catch(() => [] as string[]);
  const files: string[] = [];
  for (const name of names.sort()) {
    const path = join(parent, name);
    if ((await stat(path).catch(() => null))?.isFile()) files.push(path);
  }
  return files;
}

/** What a repository would run on a user action: its program keys, hook files and the files they use. */
export async function inspectRepositoryTrust(profile: RepositoryGitProfile, locations: RepositoryLocations): Promise<GitRepositoryTrustInspection> {
  // Git writes `core.worktree` into every absorbed submodule's configuration itself.
  const configs = profile.entries.filter(
    (entry) => isRepositoryScope(entry.scope) && isExecutingEntry(entry) && !(entry.submodule && entry.key === "core.worktree"),
  );
  const items: GitRepositoryTrustItem[] = configs.map((entry) => ({ kind: "config", scope: entry.scope, key: entry.key, value: entry.value, origin: entry.origin }));
  const directory = repositoryHooksDirectory(profile, locations);
  const hooks = directory ? await hookFiles(directory) : [];
  for (const hook of hooks) items.push({ kind: "hook", ...hook });
  if (locations.topLevel) {
    const texts = [
      ...configs.map((entry) => entry.value ?? ""),
      ...(await Promise.all(hooks.map((hook) => readFile(hook.path, "utf8").catch(() => "")))),
    ];
    const seeds = directory ? await huskyScripts(directory) : [];
    const hookPaths = new Set(hooks.map((hook) => hook.path));
    for (const file of await referencedFiles(locations.topLevel, texts, seeds)) {
      if (!hookPaths.has(file.path)) items.push({ kind: "file", ...file });
    }
  }
  return { items, digest: trustDigest(items), repositoryRoot: locations.topLevel ?? locations.commonDirectory };
}
