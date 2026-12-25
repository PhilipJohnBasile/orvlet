// Host-side merge-conflict review and resolution (specs/merge-conflicts.md). The renderer names
// hunks and choices; the Host re-reads the file, checks its fingerprint and writes it. Nothing here
// commits, continues, skips or aborts the operation.
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  applyConflictChoices,
  attachConflictBases,
  GIT_CONFLICT_MAX_FILE_BYTES,
  hasConflictMarkers,
  parseConflictMarkers,
  type GitConflictFile,
  type GitConflictFileRequest,
  type GitConflictMarkResolvedRequest,
  type GitConflictMutationResult,
  type GitConflictOperation,
  type GitConflictResolveHunksRequest,
  type GitConflictSaveRequest,
  type GitConflictState,
  type GitConflictStateRequest,
} from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { DEFAULT_GIT_COMMAND_TIMEOUT_MS, isPathInWorkspaceScope, normalizeGitPath, toWorkspaceRelativeGitPath } from "./config.js";
import { createGitCommandProvider, type GitCommandProvider } from "./providers/gitCommandProvider.js";
import { normalizeInputPath } from "./repo/gitCliHelpers.js";
import type { GitCliRepo, GitResolvedRepository } from "./repo/gitCliTypes.js";

const log = createServiceLogger("git-conflicts");

const STALE_MESSAGE = "The file changed after it was loaded. Review it again.";
const OPERATION_MARKERS: readonly [string, GitConflictOperation][] = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
];

export interface GitConflictService {
  getConflictState(params: GitConflictStateRequest): Promise<GitConflictState>;
  getConflictFile(params: GitConflictFileRequest): Promise<GitConflictFile>;
  resolveConflictHunks(params: GitConflictResolveHunksRequest): Promise<GitConflictMutationResult>;
  saveConflictFile(params: GitConflictSaveRequest): Promise<GitConflictMutationResult>;
  markConflictResolved(params: GitConflictMarkResolvedRequest): Promise<GitConflictMutationResult>;
}

interface UnmergedEntry {
  /** Repository-relative path. */
  path: string;
  stages: Partial<Record<1 | 2 | 3, string>>;
}

export function fingerprintOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** `git ls-files -u -z` → one entry per path with the object id of each stage. */
export function parseUnmergedEntries(output: string): UnmergedEntry[] {
  const byPath = new Map<string, UnmergedEntry>();
  for (const record of output.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [, objectId, stageText] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    const stage = Number(stageText);
    if (!objectId || !path || (stage !== 1 && stage !== 2 && stage !== 3)) continue;
    const entry = byPath.get(path) ?? { path, stages: {} };
    entry.stages[stage] = objectId;
    byPath.set(path, entry);
  }
  return [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path));
}

function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8192).includes(0);
}

export function createGitConflictService(options: {
  repo: GitCliRepo;
  commandProvider?: GitCommandProvider;
}): GitConflictService {
  const { repo } = options;
  const commandProvider = options.commandProvider ?? createGitCommandProvider();

  // Reads run at `read` (specs/git-hardening.md); only the confirmed "mark resolved" is a user action.
  async function git(
    repoRoot: string,
    args: string[],
    maxOutputBytes?: number,
    userAction?: { workspacePath: string },
  ) {
    return await commandProvider.run({
      cwd: repoRoot,
      args: ["-c", "core.quotepath=false", ...args],
      timeoutMs: DEFAULT_GIT_COMMAND_TIMEOUT_MS,
      ...(maxOutputBytes ? { maxOutputBytes } : {}),
      ...(userAction ? { trust: "user-action" as const, workspace: userAction } : {}),
    });
  }

  async function resolveRepository(workspacePath: string): Promise<GitResolvedRepository | null> {
    const resolution = await repo.resolveRepository(workspacePath);
    return resolution.isGitAvailable && resolution.isRepository ? resolution : null;
  }

  async function readOperation(resolution: GitResolvedRepository): Promise<GitConflictOperation | null> {
    const result = await git(resolution.repoRoot, ["rev-parse", "--absolute-git-dir"]);
    if (result.exitCode !== 0) return null;
    const gitDir = result.stdout.trim();
    for (const [name, operation] of OPERATION_MARKERS) {
      if (await stat(join(gitDir, name)).then(() => true, () => false)) return operation;
    }
    return null;
  }

  async function readUnmerged(resolution: GitResolvedRepository, repoPath?: string): Promise<UnmergedEntry[]> {
    const result = await git(resolution.repoRoot, ["ls-files", "-u", "-z", "--full-name", "--", repoPath ?? "."]);
    if (result.exitCode !== 0) throw new Error(`Git could not list the conflicted files: ${result.stderr.trim()}`);
    return parseUnmergedEntries(result.stdout).filter((entry) =>
      isPathInWorkspaceScope(entry.path, resolution.workspaceInRepoPath),
    );
  }

  async function diff3Of(resolution: GitResolvedRepository, entry: UnmergedEntry): Promise<string | null> {
    const { 1: base, 2: ours, 3: theirs } = entry.stages;
    if (!base || !ours || !theirs) return null;
    const result = await git(
      resolution.repoRoot,
      ["merge-file", "-p", "--diff3", "--object-id", ours, base, theirs],
      GIT_CONFLICT_MAX_FILE_BYTES * 3,
    );
    // merge-file exits with the number of conflicts; a negative or signal exit is a failure.
    if (result.exitCode === null || result.exitCode < 0 || result.exitCode > 127 || result.outputTruncated) {
      log.info("merge-file could not compute the base", { exitCode: result.exitCode });
      return null;
    }
    return result.stdout;
  }

  /** The conflicted file's absolute path, or a refusal. */
  async function locate(
    params: GitConflictFileRequest,
  ): Promise<
    | { resolution: GitResolvedRepository; repoPath: string; absolutePath: string; entry: UnmergedEntry }
    | { refused: string; notConflicted?: boolean }
  > {
    const resolution = await resolveRepository(params.workspacePath);
    if (!resolution) return { refused: "This workspace is not inside a Git repository." };
    let repoPath: string;
    try {
      repoPath = await normalizeInputPath(resolution, params.path);
    } catch (error) {
      return { refused: error instanceof Error ? error.message : String(error) };
    }
    const entry = (await readUnmerged(resolution, repoPath)).find((candidate) => candidate.path === repoPath);
    if (!entry) return { refused: `${repoPath} is not conflicted.`, notConflicted: true };
    return {
      resolution,
      repoPath,
      absolutePath: resolve(resolution.repoRoot, ...normalizeGitPath(repoPath).split("/")),
      entry,
    };
  }

  async function readCurrent(absolutePath: string): Promise<Buffer | null> {
    try {
      return await readFile(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  /** Writes next to the file and renames over it, keeping the file mode. */
  async function writeAtomically(absolutePath: string, content: string): Promise<string> {
    const mode = (await stat(absolutePath)).mode & 0o7777;
    const temporary = join(dirname(absolutePath), `.${basename(absolutePath)}.orvlet-${randomUUID()}.tmp`);
    const bytes = Buffer.from(content, "utf8");
    try {
      await writeFile(temporary, bytes, { mode });
      await rename(temporary, absolutePath);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    return fingerprintOf(bytes);
  }

  async function writeChecked(
    params: GitConflictFileRequest & { expectedFingerprint: string },
    compute: (text: string) => { ok: true; content: string } | GitConflictMutationResult,
  ): Promise<GitConflictMutationResult> {
    const located = await locate(params);
    if ("refused" in located) {
      return { status: located.notConflicted ? "not-conflicted" : "refused", message: located.refused };
    }
    const bytes = await readCurrent(located.absolutePath);
    if (!bytes || fingerprintOf(bytes) !== params.expectedFingerprint) return { status: "stale", message: STALE_MESSAGE };
    if (isBinary(bytes)) return { status: "refused", message: "Binary files cannot be edited here." };
    const computed = compute(bytes.toString("utf8"));
    if (!("ok" in computed)) return computed;
    try {
      const fingerprint = await writeAtomically(located.absolutePath, computed.content);
      repo.invalidate(params.workspacePath);
      return { status: "ok", fingerprint };
    } catch (error) {
      return { status: "failed", message: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    async getConflictState(params) {
      const resolution = await resolveRepository(params.workspacePath);
      if (!resolution) return { operation: null, files: [] };
      const [operation, entries] = await Promise.all([readOperation(resolution), readUnmerged(resolution)]);
      return {
        operation,
        files: entries.map((entry) => ({
          path: resolve(resolution.repoRoot, ...normalizeGitPath(entry.path).split("/")),
          workspaceRelativePath: toWorkspaceRelativeGitPath(entry.path, resolution.workspaceInRepoPath),
        })),
      };
    },

    async getConflictFile(params) {
      const located = await locate(params);
      if ("refused" in located) throw new Error(located.refused);
      const operation = await readOperation(located.resolution);
      const base = { path: located.absolutePath, hunks: [], malformed: false, hasMarkers: false, operation };
      const bytes = await readCurrent(located.absolutePath);
      if (!bytes) return { ...base, kind: "missing", content: null, fingerprint: null };
      const fingerprint = fingerprintOf(bytes);
      if (bytes.byteLength > GIT_CONFLICT_MAX_FILE_BYTES) return { ...base, kind: "too-large", content: null, fingerprint };
      if (isBinary(bytes)) return { ...base, kind: "binary", content: null, fingerprint };
      const content = bytes.toString("utf8");
      const parsed = parseConflictMarkers(content);
      const needsBase = parsed.hunks.some((hunk) => hunk.base === null);
      const hunks = needsBase ? attachConflictBases(parsed.hunks, await diff3Of(located.resolution, located.entry)) : parsed.hunks;
      return {
        ...base,
        kind: "text",
        content,
        fingerprint,
        hunks,
        malformed: parsed.malformed,
        ...(parsed.malformedReason ? { malformedReason: parsed.malformedReason } : {}),
        hasMarkers: hasConflictMarkers(content),
      };
    },

    async resolveConflictHunks(params) {
      if (params.choices.length === 0) return { status: "refused", message: "Choose at least one conflict." };
      return await writeChecked(params, (text) => {
        const result = applyConflictChoices(text, params.choices);
        if (result.ok) return result;
        return { status: result.reason === "malformed" ? "malformed" : "stale", message: result.message };
      });
    },

    async saveConflictFile(params) {
      return await writeChecked(params, () => ({ ok: true, content: params.content }));
    },

    async markConflictResolved(params) {
      if ((params as { confirmed?: unknown }).confirmed !== true) {
        return { status: "refused", message: "Marking a file resolved needs the user's confirmation." };
      }
      const located = await locate(params);
      if ("refused" in located) {
        return { status: located.notConflicted ? "not-conflicted" : "refused", message: located.refused };
      }
      const bytes = await readCurrent(located.absolutePath);
      if (bytes && !isBinary(bytes) && hasConflictMarkers(bytes.toString("utf8")) && params.allowMarkers !== true) {
        return { status: "markers-present", message: "The file still contains conflict markers." };
      }
      // `-A` records a deleted side as a removal; only this one path is staged.
      const result = await git(located.resolution.repoRoot, ["add", "-A", "--", located.repoPath], undefined, {
        workspacePath: params.workspacePath,
      });
      repo.invalidate(params.workspacePath);
      if (result.exitCode !== 0) {
        return { status: "failed", message: (result.stderr || result.stdout).trim().slice(0, 2_000) || "git add failed." };
      }
      log.info("conflict marked resolved", { path: located.repoPath });
      return { status: "ok", fingerprint: bytes ? fingerprintOf(bytes) : null };
    },
  };
}
