// ============================================================
// Saved workflows - whole-file writes with version history (specs/visual-workflow-editor.md)
// ============================================================
//
// The visual editor writes the whole file (metadata and script). Before a different file replaces
// the current one, the current bytes are kept as a version under `.orvlet/workflow-versions/<name>/`
// (project) or `~/.orvlet/workflow-versions/<name>/` (global), so an earlier version can be shown
// and restored. The versions directory is not a workflows root: listing, resolving and starting
// saved workflows never see it. Writes are optimistic: the caller names the SHA-256 of the file it
// edited (or null for a new file) and a different file on disk is a conflict, never overwritten.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkdirGuarded, writeFileGuarded } from "@orvlet/shared/command-sandbox-spawn";
import {
  isValidSavedWorkflowName,
  type SavedWorkflowMeta,
  type SavedWorkflowScope,
} from "@orvlet/contracts";
import { parseSavedWorkflow, serializeSavedWorkflow } from "./frontmatter.js";
import { savedWorkflowPath, savedWorkflowRoot, type SavedWorkflowRoot } from "./store.js";

/** Versions kept per workflow; older ones are removed when a new version is kept. */
export const SAVED_WORKFLOW_MAX_VERSIONS = 50;
const VERSIONS_DIR_NAME = "workflow-versions";
const VERSION_FILE_PATTERN = /^(\d{8}T\d{9}Z)-([0-9a-f]{12})\.dwf\.ts$/;

export function sha256OfSavedWorkflowSource(source: string): string {
  return createHash("sha256").update(source, "utf8").digest("hex");
}

/** `<root>/../workflow-versions/<name>` — beside the workflows directory, never inside it. */
export function savedWorkflowVersionsDir(root: SavedWorkflowRoot, name: string): string {
  return join(dirname(root.dir), VERSIONS_DIR_NAME, name);
}

export interface SavedWorkflowVersionEntry {
  /** File name without extension; stable, sortable and safe to pass back. */
  id: string;
  savedAt: number;
  sha256: string;
  description: string;
}

export type SavedWorkflowWriteFailure =
  | { ok: false; reason: "invalid_name"; detail: string }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "conflict"; detail: string; currentSha256: string | null }
  | { ok: false; reason: "parse_error" | "read_error"; detail: string };

export type SavedWorkflowWriteResult =
  | {
      ok: true;
      path: string;
      sha256: string;
      /** The version that now holds the replaced file; absent when nothing was replaced. */
      keptVersionId?: string;
    }
  | SavedWorkflowWriteFailure;

interface TargetOptions {
  cwd: string;
  name: string;
  scope?: SavedWorkflowScope;
  homeDir?: string;
  /** Injected only by tests. */
  now?: () => number;
}

function target(options: TargetOptions): { root: SavedWorkflowRoot; path: string } {
  const root = savedWorkflowRoot(options.cwd, options.scope ?? "project", { homeDir: options.homeDir });
  return { root, path: savedWorkflowPath(root, options.name) };
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function versionId(now: number, sha256: string): string {
  // 20261010T153000123Z: sorts by time as text.
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace(".", "");
  return `${stamp}-${sha256.slice(0, 12)}`;
}

/**
 * Writes `source` as the whole saved-workflow file after checking `expectedSha256` against the file
 * on disk. A replaced file is kept as a version first. Identical bytes are a no-op.
 */
async function writeSourceWithHistory(
  options: TargetOptions & { source: string; expectedSha256: string | null },
): Promise<SavedWorkflowWriteResult> {
  if (!isValidSavedWorkflowName(options.name)) {
    return { ok: false, reason: "invalid_name", detail: `Invalid workflow name: ${options.name}` };
  }
  const { root, path } = target(options);
  let current: string | undefined;
  try {
    current = readOptional(path);
  } catch (error) {
    return { ok: false, reason: "read_error", detail: describe(error) };
  }
  const currentSha256 = current === undefined ? null : sha256OfSavedWorkflowSource(current);
  if (currentSha256 !== options.expectedSha256) {
    return {
      ok: false,
      reason: "conflict",
      currentSha256,
      detail:
        currentSha256 === null
          ? "The workflow no longer exists on disk."
          : options.expectedSha256 === null
            ? "A workflow with this name already exists."
            : "The workflow changed on disk after it was opened.",
    };
  }
  const sha256 = sha256OfSavedWorkflowSource(options.source);
  if (current === options.source) return { ok: true, path, sha256 };

  let keptVersionId: string | undefined;
  if (current !== undefined) {
    const versionsDir = savedWorkflowVersionsDir(root, options.name);
    keptVersionId = versionId((options.now ?? Date.now)(), currentSha256!);
    await mkdirGuarded(versionsDir);
    await writeFileGuarded(join(versionsDir, `${keptVersionId}.dwf.ts`), current);
    pruneVersions(versionsDir);
  }
  await mkdirGuarded(root.dir);
  await writeFileGuarded(path, options.source);
  return { ok: true, path, sha256, ...(keptVersionId === undefined ? {} : { keptVersionId }) };
}

/** Saves metadata and script as the whole file (the visual editor's save). */
export async function writeSavedWorkflowWithHistory(
  options: TargetOptions & { meta: SavedWorkflowMeta; script: string; expectedSha256: string | null },
): Promise<SavedWorkflowWriteResult> {
  return await writeSourceWithHistory({
    ...options,
    source: serializeSavedWorkflow(options.meta, options.script),
  });
}

function versionFiles(versionsDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(versionsDir);
  } catch {
    return [];
  }
  return names.filter((file) => VERSION_FILE_PATTERN.test(file)).sort().reverse();
}

function pruneVersions(versionsDir: string): void {
  for (const file of versionFiles(versionsDir).slice(SAVED_WORKFLOW_MAX_VERSIONS)) {
    try {
      unlinkSync(join(versionsDir, file));
    } catch {
      // A version that cannot be removed only costs disk space; the next save tries again.
    }
  }
}

/** Kept versions, newest first. A file that does not parse is listed with an empty description. */
export function listSavedWorkflowVersions(
  options: TargetOptions,
): { ok: true; versions: SavedWorkflowVersionEntry[] } | { ok: false; reason: "invalid_name"; detail: string } {
  if (!isValidSavedWorkflowName(options.name)) {
    return { ok: false, reason: "invalid_name", detail: `Invalid workflow name: ${options.name}` };
  }
  const versionsDir = savedWorkflowVersionsDir(target(options).root, options.name);
  const versions: SavedWorkflowVersionEntry[] = [];
  for (const file of versionFiles(versionsDir)) {
    const match = VERSION_FILE_PATTERN.exec(file)!;
    let source: string;
    try {
      source = readFileSync(join(versionsDir, file), "utf8");
    } catch {
      continue;
    }
    const parsed = parseSavedWorkflow(source);
    const stamp = match[1]!;
    versions.push({
      id: file.slice(0, -".dwf.ts".length),
      savedAt: Date.parse(
        `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}.${stamp.slice(15, 18)}Z`,
      ),
      sha256: sha256OfSavedWorkflowSource(source),
      description: parsed.ok ? parsed.meta.description : "",
    });
  }
  return { ok: true, versions };
}

/** One kept version's parsed contents. */
export function readSavedWorkflowVersion(
  options: TargetOptions & { versionId: string },
):
  | { ok: true; source: string; meta: SavedWorkflowMeta; script: string; sha256: string }
  | SavedWorkflowWriteFailure {
  if (!isValidSavedWorkflowName(options.name)) {
    return { ok: false, reason: "invalid_name", detail: `Invalid workflow name: ${options.name}` };
  }
  // The id is checked against the version pattern before it becomes a path.
  if (!VERSION_FILE_PATTERN.test(`${options.versionId}.dwf.ts`)) return { ok: false, reason: "not_found" };
  const file = join(savedWorkflowVersionsDir(target(options).root, options.name), `${options.versionId}.dwf.ts`);
  let source: string | undefined;
  try {
    source = readOptional(file);
  } catch (error) {
    return { ok: false, reason: "read_error", detail: describe(error) };
  }
  if (source === undefined) return { ok: false, reason: "not_found" };
  const parsed = parseSavedWorkflow(source);
  if (!parsed.ok) return { ok: false, reason: "parse_error", detail: parsed.reason };
  return { ok: true, source, meta: parsed.meta, script: parsed.script, sha256: sha256OfSavedWorkflowSource(source) };
}

/** Makes a kept version current again; the file it replaces becomes a version itself. */
export async function restoreSavedWorkflowVersion(
  options: TargetOptions & { versionId: string; expectedSha256: string | null },
): Promise<SavedWorkflowWriteResult> {
  const version = readSavedWorkflowVersion(options);
  if (!version.ok) return version;
  return await writeSourceWithHistory({ ...options, source: version.source });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
