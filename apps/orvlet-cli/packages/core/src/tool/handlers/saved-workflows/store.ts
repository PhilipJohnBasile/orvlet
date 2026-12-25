// ============================================================
// Saved workflows - storage layer (action domain root directory) + parse / aggregate / write)
// ============================================================
//
// All fs operations are **synchronous**. The reason is obvious: the `prepareApproval` confirmation window contract is synchronous (core of
// ToolEntry note: it inspects the input the executor already holds), and the `saved` source
// A started run must read the script **beforehand** in the window — without a script, there is no cause map, and the user sees an empty window
// This file is local and isolated, and the cost of a synchronous KB read is much lower than opening another path for approval.
// Core handlers follow the same precedent (readFileSync in bash-git-runtime-safety.ts).

import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { mkdirGuarded, writeFileGuarded } from "@orvlet/shared/command-sandbox-spawn";
import { join } from "node:path";
import {
  SAVED_WORKFLOW_FILE_EXTENSION,
  SAVED_WORKFLOW_GLOBAL_DIR,
  SAVED_WORKFLOW_MAX_NAME_CHARS,
  SAVED_WORKFLOW_PROJECT_DIR,
  isValidSavedWorkflowName,
  type SavedWorkflowEntry,
  type SavedWorkflowInvalidEntry,
  type SavedWorkflowMeta,
  type SavedWorkflowScope,
  type SavedWorkflowShadowing,
} from "@orvlet/contracts";
import { parseSavedWorkflow, serializeSavedWorkflow } from "./frontmatter.js";

/** A search root: action domain label + absolute directory path. */
export interface SavedWorkflowRoot {
  scope: SavedWorkflowScope;
  dir: string;
}

/**
 * `savedWorkflowRoots` / optional parameter of the derived function. `homeDir` is injected only for testing: production always
 * uses `os.homedir()` (the home directory of the machine where the agent process runs, **not** any configured `storage.dir`).
 */
export interface SavedWorkflowRootsOptions {
  homeDir?: string;
}

/**
 * The search roots for this session, **ordered by priority**: `[project, global]`.
 *
 * The project root is the session directory `.orvlet/workflows/`; the global archive is in the home directory `~/.orvlet/workflows/`.
 * Searches are first-wins: the project one always wins entirely (same-name entries are shadowed).
 */
export function savedWorkflowRoots(
  cwd: string,
  options?: SavedWorkflowRootsOptions,
): SavedWorkflowRoot[] {
  return [
    { scope: "project", dir: join(cwd, SAVED_WORKFLOW_PROJECT_DIR) },
    { scope: "global", dir: join(options?.homeDir ?? homedir(), SAVED_WORKFLOW_GLOBAL_DIR) },
  ];
}

/** Looks up the roots for an individual action domain. Once the action domain is known, `savedWorkflowRoots` must contain it. */
export function savedWorkflowRoot(
  cwd: string,
  scope: SavedWorkflowScope,
  options?: SavedWorkflowRootsOptions,
): SavedWorkflowRoot {
  const root = savedWorkflowRoots(cwd, options).find((candidate) => candidate.scope === scope);
  // `scope` is a member of `SavedWorkflowScope`; `roots` covers all members, so `find` will not fail.
  return root!;
}

/** Analysis of a successfully saved definition. */
export interface ResolvedSavedWorkflow {
  name: string;
  path: string;
  scope: SavedWorkflowScope;
  meta: SavedWorkflowMeta;
  script: string;
  /**
   * The original document (metadata blocks) + the original text, **verbatim**. The draft is copied from it: the copy must carry the newly read bytes.
   * In the same way, reordering once more moves the `args` default values, comments, and hand-written YAML edits into the copy, and
   * this copy is what the next model's `path` returns.
   */
  source: string;
  /** The line number before the original text; add it when the diagnosis is converted to a file line (see {@link parseSavedWorkflow}). */
  bodyLineOffset: number;
}

export type SavedWorkflowResolveFailure =
  | { ok: false; reason: "invalid_name"; detail: string }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "parse_error"; path: string; detail: string }
  | { ok: false; reason: "read_error"; path: string; detail: string };

export type SavedWorkflowResolveResult =
  | ({ ok: true } & ResolvedSavedWorkflow)
  | SavedWorkflowResolveFailure;

export interface SavedWorkflowListResult {
  entries: SavedWorkflowEntry[];
  invalid: SavedWorkflowInvalidEntry[];
}

/** The name → The name is passed {@link isValidSavedWorkflowName}, It is no longer underground here. */
export function savedWorkflowFileName(name: string): string {
  return `${name}${SAVED_WORKFLOW_FILE_EXTENSION}`;
}

/**
 * Canonical root paths ensure save and read operations resolve identical locations.
 */
export function savedWorkflowPath(root: SavedWorkflowRoot, name: string): string {
  return join(root.dir, savedWorkflowFileName(name));
}

/**
 * The name of a saved one workflow.
 *
 * Name first legality check and reboot path: this order is the path
 * through the defensive line itself, not the entrance sanitation small
 * section —
 * `../../.ssh/id_rsa` joining in join There is a complete way to read.
 *
 * given `scope`: Look at the center and `saved.scope` Not to give: two in order first-wins.
 */
export function resolveSavedWorkflow(options: {
  cwd: string;
  name: string;
  scope?: SavedWorkflowScope;
  homeDir?: string;
}): SavedWorkflowResolveResult {
  const { cwd, name, scope, homeDir } = options;
  if (!isValidSavedWorkflowName(name)) {
    return {
      ok: false,
      reason: "invalid_name",
      detail: `workflow names may only contain letters, digits, '.', '-' and '_', and must be 1-${SAVED_WORKFLOW_MAX_NAME_CHARS} characters`,
    };
  }

  const roots =
    scope === undefined
      ? savedWorkflowRoots(cwd, { homeDir })
      : [savedWorkflowRoot(cwd, scope, { homeDir })];

  for (const root of roots) {
    const path = savedWorkflowPath(root, name);
    let source: string;
    try {
      source = readFileSync(path, "utf8");
    } catch (error) {
      // This one is not it, see the next one. the rest read error (autorization, is the directory) is**This is**Question of documents, not to say
      // As if not found — "not found" it will send users to check a real
      // name.
      if (isNotFound(error)) continue;
      return { ok: false, reason: "read_error", path, detail: describeError(error) };
    }

    const parsed = parseSavedWorkflow(source);
    if (!parsed.ok) {
      return { ok: false, reason: "parse_error", path, detail: parsed.detail };
    }
    return {
      ok: true,
      name,
      path,
      scope: root.scope,
      meta: parsed.meta,
      script: parsed.script,
      source,
      bodyLineOffset: parsed.bodyLineOffset,
    };
  }

  return { ok: false, reason: "not_found" };
}

/**
 * The definition of depth (deep) 1 The plain scan, not submitted to the subcatalog).
 *
 * The bad documents `invalid` Instead of mistake: these files are managed by the user, and a mistake should not let the whole list disappear.
 *
 * Not to give `scope`: two in order, the same name first-wins, the
 * covered one **no** appeared in the list — the list to say
 * is"What will the name run to?", rather than"There are several disks on the disk". given `scope`: Just wash that one,**No**to cover
 * (The general group of the center should see that section that is covered by the project archive).
 */
export function listSavedWorkflows(options: {
  cwd: string;
  scope?: SavedWorkflowScope;
  homeDir?: string;
}): SavedWorkflowListResult {
  const entries: SavedWorkflowEntry[] = [];
  const invalid: SavedWorkflowInvalidEntry[] = [];
  const claimed = new Set<string>();

  const roots =
    options.scope === undefined
      ? savedWorkflowRoots(options.cwd, { homeDir: options.homeDir })
      : [savedWorkflowRoot(options.cwd, options.scope, { homeDir: options.homeDir })];

  for (const root of roots) {
    let fileNames: string[];
    try {
      fileNames = readdirSync(root.dir);
    } catch (error) {
      // The directory does not exist is normal (the majority of the items are not saved) workflow), Not a mistake.
      if (isNotFound(error)) continue;
      invalid.push({ path: root.dir, reason: describeError(error) });
      continue;
    }

    // readdir The order depends on the file system; the order makes the list consistent on two machines.
    for (const fileName of [...fileNames].sort()) {
      if (!fileName.endsWith(SAVED_WORKFLOW_FILE_EXTENSION)) continue;
      const name = fileName.slice(0, -SAVED_WORKFLOW_FILE_EXTENSION.length);
      const path = join(root.dir, fileName);

      if (!isValidSavedWorkflowName(name)) {
        invalid.push({ path, reason: "file name is not a usable workflow name" });
        continue;
      }
      // It has been recognized by the role fields of higher priority: this part cannot run, nor is it listed.
      if (claimed.has(name)) continue;

      let source: string;
      try {
        source = readFileSync(path, "utf8");
      } catch (error) {
        // Items of the directory exist but cannot be read (sub directory,
        // permissions) — not "no", is "broken".
        invalid.push({ path, reason: describeError(error) });
        continue;
      }

      const parsed = parseSavedWorkflow(source);
      if (!parsed.ok) {
        invalid.push({ path, reason: `${parsed.reason}: ${parsed.detail}` });
        continue;
      }

      claimed.add(name);
      entries.push({
        name,
        description: parsed.meta.description,
        ...(parsed.meta.whenToUse === undefined ? {} : { whenToUse: parsed.meta.whenToUse }),
        ...(parsed.meta.args === undefined ? {} : { args: parsed.meta.args }),
        scope: root.scope,
        path,
      });
    }
  }

  return { entries, invalid };
}

/**
 * Writes saved workflow definition without overwriting existing files.
 *
 * `scope` which of them has been determined (absolute) `project`, the
 * field of action is **choice of writing** and — model
 * in SaveWorkflow I will fill it.
 */
export async function saveSavedWorkflow(options: {
  cwd: string;
  name: string;
  meta: SavedWorkflowMeta;
  script: string;
  scope?: SavedWorkflowScope;
  homeDir?: string;
}): Promise<{ path: string; scope: SavedWorkflowScope; overwritten: boolean }> {
  const root = savedWorkflowRoot(options.cwd, options.scope ?? "project", {
    homeDir: options.homeDir,
  });
  const path = savedWorkflowPath(root, options.name);
  // Through the guarded write path (specs/tool-approvals.md): a project `.orvlet` linked into Orvlet's
  // storage cannot turn a project workflow into a global one.
  await mkdirGuarded(root.dir);
  const overwritten = fileExists(path);
  await writeFileGuarded(path, serializeSavedWorkflow(options.meta, options.script));
  return { path, scope: root.scope, overwritten };
}

/** If the target is already present (confirm the window to be"covered"and"New construction"There are two things to say: lack of project archives. */
export function savedWorkflowExists(options: {
  cwd: string;
  name: string;
  scope?: SavedWorkflowScope;
  homeDir?: string;
}): boolean {
  if (!isValidSavedWorkflowName(options.name)) return false;
  const root = savedWorkflowRoot(options.cwd, options.scope ?? "project", {
    homeDir: options.homeDir,
  });
  return fileExists(savedWorkflowPath(root, options.name));
}

/**
 * preserved `scope` When the other file has already the same name defined (cover facts, to confirm the window display).
 *
 * Save the project archive and the entire archive has the same name → `hides_global`(Project archive wins in this project; save the entire archive and the project archive has already been
 * The same name → `hidden_by_project`(This is not the case. (not the two) → `undefined`.
 */
export function findSavedWorkflowShadowing(options: {
  cwd: string;
  name: string;
  scope: SavedWorkflowScope;
  homeDir?: string;
}): SavedWorkflowShadowing | undefined {
  if (!isValidSavedWorkflowName(options.name)) return undefined;
  const otherScope: SavedWorkflowScope = options.scope === "project" ? "global" : "project";
  const otherRoot = savedWorkflowRoot(options.cwd, otherScope, { homeDir: options.homeDir });
  if (!fileExists(savedWorkflowPath(otherRoot, options.name))) return undefined;
  return options.scope === "project" ? "hides_global" : "hidden_by_project";
}

/** Transfer the overall archive to the results of the project archive. */
export type SavedWorkflowMoveResult =
  | { ok: true; from: string; to: string }
  | { ok: false; reason: "invalid_name"; detail: string }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "target_exists"; path: string }
  | { ok: false; reason: "read_error" | "write_error"; path: string; detail: string };

/**
 * Bring the whole root `name` to move `cwd` The project (**Only this direction**).
 *
 * The Reverse (Project)→Not transfer documents: the project archive mostly quotes the route of this warehouse / Commandment / The agreement, by by by, is
 * A global definition that is inevitably bad in another project. that is always a model summary (“upgrade to global”): GUI Opening in the project
 * New session send a general reminder, model time SaveWorkflow All posts tagged: total→Project is specialized, a global definition falls into a project, so it is still transferring documents.
 *
 * **Moving by day**(No parse, No reserialize): frontmatter not existing scope, Moving is transferring documents.
 * `renameSync` Preferred equipment ( EXDEV)Back to Reading→Writing→Remove: The target is already existing and refuses (not covered: covered is
 * SaveWorkflow the name first passes legal check — the path passes the
 * defensive line itself.
 */
export function moveSavedWorkflow(options: {
  cwd: string;
  name: string;
  homeDir?: string;
}): SavedWorkflowMoveResult {
  const { cwd, name, homeDir } = options;
  if (!isValidSavedWorkflowName(name)) {
    return {
      ok: false,
      reason: "invalid_name",
      detail: `workflow names may only contain letters, digits, '.', '-' and '_', and must be 1-${SAVED_WORKFLOW_MAX_NAME_CHARS} characters`,
    };
  }

  const fromRoot = savedWorkflowRoot(cwd, "global", { homeDir });
  const toRoot = savedWorkflowRoot(cwd, "project", { homeDir });
  const fromPath = savedWorkflowPath(fromRoot, name);
  const toPath = savedWorkflowPath(toRoot, name);

  if (!fileExists(fromPath)) return { ok: false, reason: "not_found" };
  if (fileExists(toPath)) return { ok: false, reason: "target_exists", path: toPath };

  try {
    mkdirSync(toRoot.dir, { recursive: true });
  } catch (error) {
    return { ok: false, reason: "write_error", path: toPath, detail: describeError(error) };
  }

  try {
    renameSync(fromPath, toPath);
    return { ok: true, from: fromPath, to: toPath };
  } catch (error) {
    // When cross-powered devices (e.g. different loading points in the home directory and the project section) rename The newspaper EXDEV: read→Writing→fallback relocation of deleted entries,
    // Read each of the mistakes, so that the upper layer"The source cannot be read"and"The goal cannot enter"Say to two things.
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EXDEV") {
      return { ok: false, reason: "write_error", path: toPath, detail: describeError(error) };
    }
  }

  let bytes: Buffer;
  try {
    bytes = readFileSync(fromPath);
  } catch (error) {
    return { ok: false, reason: "read_error", path: fromPath, detail: describeError(error) };
  }
  try {
    writeFileSync(toPath, bytes);
    unlinkSync(fromPath);
  } catch (error) {
    return { ok: false, reason: "write_error", path: toPath, detail: describeError(error) };
  }
  return { ok: true, from: fromPath, to: toPath };
}

function fileExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isNotFound(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  // ENOTDIR: The road is a document (`.orvlet/workflows` The document is found in the search and
  // "The catalogue does not exist"It is the same thing.
  return code === "ENOENT" || code === "ENOTDIR";
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
