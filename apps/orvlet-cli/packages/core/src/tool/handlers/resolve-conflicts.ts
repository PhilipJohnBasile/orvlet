// ============================================================
// ResolveConflicts — the workspace's merge conflicts with base, ours and theirs
// (specs/merge-conflicts.md). Read-only: it never stages, commits, continues or aborts.
// ============================================================

import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  isFileSystemPortError,
  RESOLVE_CONFLICTS_TOOL_NAME,
  ResolveConflictsInputJsonSchema,
  ResolveConflictsInputSchema,
  ResolveConflictsOutputJsonSchema,
  ResolveConflictsOutputSchema,
  type ResolveConflictsOutput,
} from "@orvlet/contracts";
import {
  attachConflictBases,
  describeConflictOperation,
  GIT_CONFLICT_MAX_FILE_BYTES,
  parseConflictMarkers,
  type GitConflictHunk,
  type GitConflictOperation,
} from "@orvlet/shared";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { runReadOnlyGit } from "../git-read.js";
import { toolTrace } from "../multi-file-change.js";
import type { ToolEntry, ToolExecutionContext, ToolHandler, ToolHandlerFailure } from "../types.js";

export const RESOLVE_CONFLICTS_MAX_FILES = 20;
export const RESOLVE_CONFLICTS_MAX_HUNKS = 50;
export const RESOLVE_CONFLICTS_MAX_SIDE_LINES = 200;

const OPERATION_MARKERS: readonly [string, GitConflictOperation][] = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
];

const DESCRIPTION = [
  "Lists the merge, rebase or cherry-pick conflicts of the workspace: for each conflicted file, each conflict with its",
  "line range and the base, ours (current) and theirs (incoming) text. Read-only. Resolve a conflict by editing the file",
  "so no conflict marker remains; never stage, commit, continue or abort — the user marks files resolved.",
].join(" ");

const CLOSING_NOTE =
  "Edit the files to remove every conflict marker. Do not stage, commit, continue or abort; the user marks files resolved.";

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

interface Unmerged {
  repoPath: string;
  stages: Partial<Record<1 | 2 | 3, string>>;
}

function parseUnmerged(output: string): Unmerged[] {
  const byPath = new Map<string, Unmerged>();
  for (const record of output.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [, objectId, stageText] = record.slice(0, tab).split(" ");
    const repoPath = record.slice(tab + 1);
    const stage = Number(stageText);
    if (!objectId || !repoPath || (stage !== 1 && stage !== 2 && stage !== 3)) continue;
    const entry = byPath.get(repoPath) ?? { repoPath, stages: {} };
    entry.stages[stage] = objectId;
    byPath.set(repoPath, entry);
  }
  return [...byPath.values()].sort((left, right) => left.repoPath.localeCompare(right.repoPath));
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

async function exists(context: ToolExecutionContext, path: string): Promise<boolean> {
  try {
    await context.fileSystemPort!.stat({ path, trace: toolTrace(context) }, { signal: context.abortSignal });
    return true;
  } catch {
    return false;
  }
}

async function realPathOf(context: ToolExecutionContext, path: string): Promise<string> {
  try {
    const info = await context.fileSystemPort!.stat({ path, trace: toolTrace(context) }, { signal: context.abortSignal });
    return info.realPath ?? path;
  } catch {
    return path;
  }
}

function capSide(lines: readonly string[]): { lines: string[]; cut: boolean } {
  return lines.length > RESOLVE_CONFLICTS_MAX_SIDE_LINES
    ? { lines: lines.slice(0, RESOLVE_CONFLICTS_MAX_SIDE_LINES), cut: true }
    : { lines: [...lines], cut: false };
}

function toOutputHunk(hunk: GitConflictHunk): ResolveConflictsOutput["files"][number]["hunks"][number] {
  const ours = capSide(hunk.ours);
  const theirs = capSide(hunk.theirs);
  const base = hunk.base ? capSide(hunk.base) : null;
  const truncated = ours.cut || theirs.cut || Boolean(base?.cut);
  return {
    index: hunk.index,
    startLine: hunk.startLine,
    endLine: hunk.endLine,
    oursLabel: hunk.oursLabel,
    theirsLabel: hunk.theirsLabel,
    ours: ours.lines,
    theirs: theirs.lines,
    base: base ? base.lines : null,
    ...(truncated ? { truncated } : {}),
  };
}

const resolveConflictsHandler: ToolHandler = async (input, context) => {
  const parsed = ResolveConflictsInputSchema.parse(input);
  if (!context.fileSystemPort) return failure("ResolveConflicts needs file access in this session.");
  const gitDir = await runReadOnlyGit(context, ["rev-parse", "--absolute-git-dir"], { toolName: RESOLVE_CONFLICTS_TOOL_NAME });
  if (!gitDir.ok) return failure(`This workspace is not a Git repository (${gitDir.message}).`);
  const top = await runReadOnlyGit(context, ["rev-parse", "--show-toplevel"], { toolName: RESOLVE_CONFLICTS_TOOL_NAME });
  if (!top.ok) return failure(`Git could not find the repository root (${top.message}).`);
  const repoRoot = top.stdout.trim();

  let operation: GitConflictOperation | null = null;
  for (const [name, candidate] of OPERATION_MARKERS) {
    if (await exists(context, join(gitDir.stdout.trim(), name))) {
      operation = candidate;
      break;
    }
  }

  const requested = parsed.path?.trim() ? resolve(context.workingDirectory, parsed.path.trim()) : undefined;
  const listed = await runReadOnlyGit(context, ["ls-files", "-u", "-z", "--full-name", "--", requested ? relative(context.workspaceRoot, requested) || "." : "."], {
    toolName: RESOLVE_CONFLICTS_TOOL_NAME,
  });
  if (!listed.ok) return failure(`Git could not list the conflicted files (${listed.message}).`);
  // Git reports the real path of the repository (/private/var/… for /var/…); paths are shown and
  // read in the workspace root's own spelling.
  const rootReal = await realPathOf(context, context.workspaceRoot);
  const entries = parseUnmerged(listed.stdout).flatMap((entry) => {
    const real = resolve(repoRoot, ...entry.repoPath.split("/"));
    if (isInside(context.workspaceRoot, real)) return [{ ...entry, absolute: real }];
    if (isInside(rootReal, real)) return [{ ...entry, absolute: join(context.workspaceRoot, relative(rootReal, real)) }];
    return [];
  });

  const files: ResolveConflictsOutput["files"] = [];
  for (const entry of entries.slice(0, RESOLVE_CONFLICTS_MAX_FILES)) {
    const shown = relative(context.workingDirectory, entry.absolute) || entry.repoPath;
    if (isSecretFilePath(entry.absolute) && requested !== entry.absolute) {
      files.push({ path: shown, status: "secret", reason: "Left out: may contain secrets. Read it to ask the user.", hunks: [] });
      continue;
    }
    if (!(await exists(context, entry.absolute))) {
      files.push({ path: shown, status: "missing", reason: "One side deleted this file; decide whether to keep or delete it.", hunks: [] });
      continue;
    }
    let content: string;
    try {
      const read = await context.fileSystemPort.readTextFile({ path: entry.absolute, trace: toolTrace(context) }, { signal: context.abortSignal });
      if (read.truncated || read.sizeBytes > GIT_CONFLICT_MAX_FILE_BYTES) {
        files.push({ path: shown, status: "too-large", reason: "The file is larger than 2 MiB.", hunks: [] });
        continue;
      }
      content = read.content;
    } catch (error) {
      const binary = isFileSystemPortError(error) && /binary/iu.test(error.message);
      files.push({
        path: shown,
        status: binary ? "binary" : "unreadable",
        reason: binary ? "Binary file: choose a side with the user." : error instanceof Error ? error.message : String(error),
        hunks: [],
      });
      continue;
    }
    const markers = parseConflictMarkers(content);
    if (markers.malformed) {
      files.push({ path: shown, status: "malformed", reason: markers.malformedReason ?? "Malformed conflict markers.", hunks: [] });
      continue;
    }
    let hunks = markers.hunks;
    const { 1: base, 2: ours, 3: theirs } = entry.stages;
    if (hunks.some((hunk) => hunk.base === null) && base && ours && theirs) {
      const merged = await runReadOnlyGit(context, ["merge-file", "-p", "--diff3", "--object-id", ours, base, theirs], {
        toolName: RESOLVE_CONFLICTS_TOOL_NAME,
        maxBytes: GIT_CONFLICT_MAX_FILE_BYTES * 3,
        okExitCodes: (code) => code >= 0 && code < 128,
      });
      hunks = attachConflictBases(hunks, merged.ok ? merged.stdout : null);
    }
    files.push({
      path: shown,
      status: "text",
      hunks: hunks.slice(0, RESOLVE_CONFLICTS_MAX_HUNKS).map(toOutputHunk),
      ...(hunks.length > RESOLVE_CONFLICTS_MAX_HUNKS ? { hunksOmitted: hunks.length - RESOLVE_CONFLICTS_MAX_HUNKS } : {}),
    });
  }
  const output: ResolveConflictsOutput = {
    operation,
    files,
    filesOmitted: Math.max(0, entries.length - RESOLVE_CONFLICTS_MAX_FILES),
  };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = ResolveConflictsOutputSchema.safeParse(output);
  if (!parsed.success) return "No conflicts.";
  const { operation, files, filesOmitted } = parsed.data;
  if (files.length === 0) {
    return operation
      ? `${describeConflictOperation(operation)} in progress, but no file has unresolved conflicts. The user can continue the operation.`
      : "No conflicted files.";
  }
  const total = files.length + filesOmitted;
  const lines = [
    `${operation ? `${describeConflictOperation(operation)} in progress` : "Unresolved conflicts"}: ${total} conflicted file(s).`,
  ];
  if (operation === "rebase") {
    lines.push("During a rebase, ours is the branch being rebased onto and theirs is the commit being replayed.");
  }
  for (const file of files) {
    lines.push("", `## ${file.path}${file.status === "text" ? ` (${file.hunks.length + (file.hunksOmitted ?? 0)} conflict(s))` : ""}`);
    if (file.status !== "text") {
      lines.push(`${file.status}: ${file.reason ?? ""}`.trim());
      continue;
    }
    for (const hunk of file.hunks) {
      lines.push(`### Conflict ${hunk.index + 1} (lines ${hunk.startLine}-${hunk.endLine})`);
      lines.push(`<<<<<<< ours${hunk.oursLabel ? ` (${hunk.oursLabel})` : ""}`, ...hunk.ours);
      if (hunk.base) lines.push("||||||| base", ...hunk.base);
      else lines.push("||||||| base unavailable");
      lines.push("=======", ...hunk.theirs, `>>>>>>> theirs${hunk.theirsLabel ? ` (${hunk.theirsLabel})` : ""}`);
      if (hunk.truncated) lines.push(`(Cut at ${RESOLVE_CONFLICTS_MAX_SIDE_LINES} lines per side; Read the file for the rest.)`);
    }
    if (file.hunksOmitted) lines.push(`(${file.hunksOmitted} more conflict(s) in this file; Read it for the rest.)`);
  }
  if (filesOmitted > 0) lines.push("", `${filesOmitted} more conflicted file(s): call ResolveConflicts with path for each.`);
  lines.push("", CLOSING_NOTE);
  return lines.join("\n");
}

export const resolveConflictsToolEntry: ToolEntry = {
  capability: "List the workspace's merge conflicts with base, ours and theirs (read-only Git)",
  metadata: {
    name: RESOLVE_CONFLICTS_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 60_000,
    maxOutputBytes: 400_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
    allowedInPlanMode: true,
  },
  handler: resolveConflictsHandler,
  formatModelContent,
  inputSchema: ResolveConflictsInputJsonSchema,
  outputSchema: ResolveConflictsOutputJsonSchema,
  runtimeInputSchema: ResolveConflictsInputSchema,
  runtimeOutputSchema: ResolveConflictsOutputSchema,
  permission: {
    permission: "read",
    reason: "ResolveConflicts only reads the conflicted files and the Git index",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["path", "input"],
    alwaysAllowPatternSources: ["path", "input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 400_000, maxModelBytes: 100_000, strategy: "truncate", preview: { maxBytes: 100_000, direction: "head" } },
  timeout: { defaultMs: 60_000, maxMs: 60_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "ResolveConflicts was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
