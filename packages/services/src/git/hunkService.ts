// Host-side hunk stage/unstage/revert, revert undo and blame (specs/review-and-diff.md).
// The renderer names hunks; the Host recomputes the diff, verifies fingerprints and builds the patch itself.
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GIT_BLAME_MAX_LINES,
  parseGitFilePatch,
  type GitApplyHunksRequest,
  type GitApplyHunksResult,
  type GitBlameRequest,
  type GitBlameResult,
  type GitDiffFilePatch,
  type GitDiffHunksRequest,
  type GitDiffHunksResult,
  type GitHunkSource,
  type GitUndoHunkRevertRequest,
  type GitUndoHunkRevertResult,
} from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { parseGitBlamePorcelain } from "./blame.js";
import { DEFAULT_GIT_COMMAND_TIMEOUT_MS, DEFAULT_GIT_DIFF_BYTES, DEFAULT_GIT_DIFF_TIMEOUT_MS } from "./config.js";
import { buildKeepBothPatch } from "./hunkKeepBoth.js";
import { buildHunkPatch, type HunkPatchSelection } from "./hunkPatch.js";
import {
  createGitCommandProvider,
  type GitCommandExecutionResult,
  type GitCommandProvider,
} from "./providers/gitCommandProvider.js";
import { normalizeInputPath } from "./repo/gitCliHelpers.js";
import type { GitCliRepo, GitResolvedRepository } from "./repo/gitCliTypes.js";

const log = createServiceLogger("git-hunks");

const UNDO_LIMIT = 20;
const UNDO_TTL_MS = 30 * 60_000;
const STALE_MESSAGE = "The file changed after the diff was loaded. Refresh and try again.";

interface UndoEntry {
  repoRoot: string;
  patch: string;
  createdAt: number;
}

export interface GitHunkService {
  getDiffHunks(params: GitDiffHunksRequest): Promise<GitDiffHunksResult>;
  applyHunks(params: GitApplyHunksRequest): Promise<GitApplyHunksResult>;
  undoHunkRevert(params: GitUndoHunkRevertRequest): Promise<GitUndoHunkRevertResult>;
  getBlame(params: GitBlameRequest): Promise<GitBlameResult>;
}

function stderrDetail(result: GitCommandExecutionResult): string {
  return (result.stderr || result.stdout).trim().slice(0, 4_000);
}

export function createGitHunkService(options: {
  repo: GitCliRepo;
  commandProvider?: GitCommandProvider;
  now?: () => number;
}): GitHunkService {
  const { repo } = options;
  const commandProvider = options.commandProvider ?? createGitCommandProvider();
  const now = options.now ?? Date.now;
  const undoEntries = new Map<string, UndoEntry>();

  function pruneUndo(): void {
    const cutoff = now() - UNDO_TTL_MS;
    for (const [token, entry] of undoEntries) {
      if (entry.createdAt < cutoff) undoEntries.delete(token);
    }
    while (undoEntries.size > UNDO_LIMIT) {
      const oldest = undoEntries.keys().next().value;
      if (oldest === undefined) break;
      undoEntries.delete(oldest);
    }
  }

  async function withPatchFile<T>(patch: string, run: (file: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-hunk-"));
    const file = join(dir, "change.patch");
    try {
      await writeFile(file, patch, { encoding: "utf8", mode: 0o600 });
      await chmod(file, 0o600);
      return await run(file);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function gitApply(repoRoot: string, args: string[], patchFile: string) {
    return await commandProvider.run({
      cwd: repoRoot,
      args: ["apply", ...args, "--whitespace=nowarn", "--", patchFile],
      timeoutMs: DEFAULT_GIT_COMMAND_TIMEOUT_MS,
    });
  }

  async function resolve(
    workspacePath: string,
  ): Promise<GitResolvedRepository | { status: "not-repository"; message: string }> {
    const resolution = await repo.resolveRepository(workspacePath);
    if (!resolution.isGitAvailable) {
      return { status: "not-repository", message: "Git is not available in this environment." };
    }
    if (!resolution.isRepository) {
      return { status: "not-repository", message: "This workspace is not inside a Git repository." };
    }
    return resolution;
  }

  async function readFilePatch(
    resolution: GitResolvedRepository,
    workspacePath: string,
    path: string,
    source: GitHunkSource,
  ): Promise<
    | { status: "ok"; file: GitDiffFilePatch; repoPath: string }
    | { status: "empty" }
    | { status: "refused"; message: string }
  > {
    let repoPath: string;
    try {
      repoPath = await normalizeInputPath(resolution, path);
    } catch (error) {
      return { status: "refused", message: error instanceof Error ? error.message : String(error) };
    }
    const status = await repo.getStatus(workspacePath);
    const entry = status.entries.find((candidate) => candidate.path === repoPath);
    if (entry?.isUntracked || entry?.isConflicted) {
      return {
        status: "refused",
        message: entry.isUntracked
          ? "Untracked files have no hunks. Stage the whole file."
          : "Resolve the conflict before staging parts of this file.",
      };
    }
    const pathspec = [repoPath];
    if (source === "staged" && entry?.originalPath) pathspec.push(entry.originalPath);
    const diff = await commandProvider.run({
      cwd: resolution.repoRoot,
      args: [
        "diff",
        ...(source === "staged" ? ["--cached"] : []),
        "--no-color",
        "--no-ext-diff",
        "--find-renames",
        "-U3",
        "--",
        ...pathspec,
      ],
      timeoutMs: DEFAULT_GIT_DIFF_TIMEOUT_MS,
      maxOutputBytes: DEFAULT_GIT_DIFF_BYTES,
    });
    if (diff.exitCode !== 0 || diff.outputTruncated) {
      return {
        status: "refused",
        message: diff.outputTruncated ? "The diff is too large for hunk operations." : "Git could not read the diff.",
      };
    }
    const file = parseGitFilePatch(diff.stdout);
    if (!file || file.hunks.length === 0) {
      return { status: "empty" };
    }
    if (file.isBinary) {
      return { status: "refused", message: "Binary files have no hunks." };
    }
    return { status: "ok", file, repoPath };
  }

  return {
    async getDiffHunks(params) {
      const resolution = await resolve(params.workspacePath);
      if ("status" in resolution) return { status: "unavailable", message: resolution.message };
      const read = await readFilePatch(resolution, params.workspacePath, params.path, params.source);
      if (read.status === "ok") return { status: "ok", file: read.file };
      if (read.status === "empty") return { status: "ok", file: null };
      return { status: "unavailable", message: read.message };
    },

    async applyHunks(params) {
      const resolution = await resolve(params.workspacePath);
      if ("status" in resolution) return resolution;
      if (params.action === "revert" && params.source !== "unstaged") {
        return { status: "refused", message: "Only unstaged changes can be reverted. Unstage first." };
      }
      if (params.action === "keepBoth" && params.source !== "unstaged") {
        return { status: "refused", message: "Keep both works on unstaged changes." };
      }
      if (params.hunks.length === 0) {
        return { status: "refused", message: "No hunk was selected." };
      }
      const read = await readFilePatch(resolution, params.workspacePath, params.path, params.source);
      if (read.status !== "ok") return read.status === "empty" ? { status: "stale", message: STALE_MESSAGE } : read;
      const { file, repoPath } = read;
      const selections: HunkPatchSelection[] = [];
      for (const requested of params.hunks) {
        const hunk = file.hunks.find(
          (candidate) =>
            candidate.fingerprint === requested.fingerprint &&
            candidate.oldStart === requested.oldStart &&
            candidate.oldLines === requested.oldLines &&
            candidate.newStart === requested.newStart &&
            candidate.newLines === requested.newLines,
        );
        if (!hunk) {
          return { status: "stale", message: STALE_MESSAGE };
        }
        const indices = requested.lineIndices;
        if (indices && indices.some((index) => !Number.isInteger(index) || index < 0 || index >= hunk.lines.length)) {
          return { status: "refused", message: "The line selection does not match the hunk." };
        }
        selections.push({ hunk, lineIndices: indices ? new Set(indices) : null });
      }
      if (params.action === "keepBoth") {
        if (selections.some((selection) => selection.lineIndices)) {
          return { status: "refused", message: "Keep both applies to whole changes, not selected lines." };
        }
        const keep = buildKeepBothPatch(repoPath, selections.map((selection) => selection.hunk));
        if (!keep) return { status: "refused", message: "This change removes no lines, so there is no original text to keep." };
        const kept = await withPatchFile(keep.patch, async (patchFile) => {
          const check = await gitApply(resolution.repoRoot, ["--check"], patchFile);
          return check.exitCode !== 0 ? check : await gitApply(resolution.repoRoot, [], patchFile);
        });
        repo.invalidate(params.workspacePath);
        log.info(undefined, "hunk operation", { action: "keepBoth", path: repoPath, hunks: selections.length, exitCode: kept.exitCode });
        if (kept.exitCode !== 0) {
          return {
            status: "conflict",
            message: "Git could not apply the change. The file may have changed; refresh and try again.",
            detail: stderrDetail(kept),
          };
        }
        return { status: "applied", changedLineCount: keep.restoredLineCount };
      }
      const built = buildHunkPatch({ file, selections, reverse: params.action !== "stage" });
      if (!built.ok) {
        return { status: "refused", message: built.message };
      }
      const applyArgs =
        params.action === "stage" ? ["--cached"] : params.action === "unstage" ? ["--cached", "-R"] : ["-R"];
      const outcome = await withPatchFile(built.patch, async (patchFile) => {
        const check = await gitApply(resolution.repoRoot, ["--check", ...applyArgs], patchFile);
        if (check.exitCode !== 0) return check;
        return await gitApply(resolution.repoRoot, applyArgs, patchFile);
      });
      repo.invalidate(params.workspacePath);
      log.info(undefined, "hunk operation", {
        action: params.action,
        source: params.source,
        path: repoPath,
        hunks: selections.length,
        exitCode: outcome.exitCode,
      });
      if (outcome.exitCode !== 0) {
        return {
          status: "conflict",
          message: "Git could not apply the change. The file may have changed; refresh and try again.",
          detail: stderrDetail(outcome),
        };
      }
      if (params.action !== "revert") {
        return { status: "applied", changedLineCount: built.changedLineCount };
      }
      pruneUndo();
      const undoToken = randomUUID();
      undoEntries.set(undoToken, { repoRoot: resolution.repoRoot, patch: built.patch, createdAt: now() });
      pruneUndo();
      return { status: "applied", undoToken, changedLineCount: built.changedLineCount };
    },

    async undoHunkRevert(params) {
      pruneUndo();
      const entry = undoEntries.get(params.undoToken);
      const resolution = await repo.resolveRepository(params.workspacePath);
      if (!entry || !resolution.isRepository || resolution.repoRoot !== entry.repoRoot) {
        return { status: "expired", message: "This revert can no longer be undone." };
      }
      const outcome = await withPatchFile(entry.patch, async (patchFile) => {
        const check = await gitApply(entry.repoRoot, ["--check"], patchFile);
        if (check.exitCode !== 0) return check;
        return await gitApply(entry.repoRoot, [], patchFile);
      });
      repo.invalidate(params.workspacePath);
      if (outcome.exitCode !== 0) {
        return {
          status: "conflict",
          message: "The file changed after the revert, so it cannot be undone automatically.",
          detail: stderrDetail(outcome),
        };
      }
      undoEntries.delete(params.undoToken);
      return { status: "applied" };
    },

    async getBlame(params) {
      const resolution = await resolve(params.workspacePath);
      if ("status" in resolution) return { status: "unavailable", message: resolution.message };
      const start = Math.max(1, Math.floor(params.startLine));
      const end = Math.min(Math.floor(params.endLine), start + GIT_BLAME_MAX_LINES - 1);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
        return { status: "unavailable", message: "The requested line range is empty." };
      }
      let repoPath: string;
      try {
        repoPath = await normalizeInputPath(resolution, params.path);
      } catch (error) {
        return { status: "unavailable", message: error instanceof Error ? error.message : String(error) };
      }
      const result = await commandProvider.run({
        cwd: resolution.repoRoot,
        args: ["blame", "--porcelain", "-L", `${start},${end}`, "--", repoPath],
        timeoutMs: DEFAULT_GIT_DIFF_TIMEOUT_MS,
        maxOutputBytes: DEFAULT_GIT_DIFF_BYTES,
      });
      if (result.exitCode !== 0) {
        const detail = stderrDetail(result);
        if (/no such path|no such ref|has only \d+ lines?/i.test(detail)) {
          // Untracked files and ranges past the end have nothing to blame.
          return {
            status: "unavailable",
            message: /has only/i.test(detail) ? "No blame for these lines." : "This file is not tracked by Git.",
          };
        }
        return { status: "unavailable", message: detail || "Git blame failed." };
      }
      return { status: "ok", lines: parseGitBlamePorcelain(result.stdout) };
    },
  };
}
