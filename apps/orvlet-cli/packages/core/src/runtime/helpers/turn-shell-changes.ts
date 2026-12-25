// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shell-inclusive turn receipts (specs/review-and-diff.md, "Last turn"; specs/interrupted-turns.md).
// A main turn's worktree is captured as a Git tree when the turn starts and again when its last
// model response completes; the files that differ, and are not already recorded by a file tool,
// join the turn's change summary with origin "shell". Edits of other tasks running in the same
// worktree during the turn cannot be told apart and are listed too (documented limit).
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { TurnFileChangeSummary, TurnFileChangeSummaryItem } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { TurnWorktreeTreeCapture } from "../types.js";
import { isInsideTaskScratchDirectory, resolveRuntimeTaskScratchDirectory } from "./task-scratch.js";

const START_CAPTURE_TIMEOUT_MS = 10_000;
const MAX_SHELL_ITEMS = 500;

type ShellRuntime = Pick<
  AgentRuntimeInternal,
  "sessionId" | "workspaceRoot" | "currentTurnStartTree" | "turnWorktreeTreePort" | "workingDirectory" | "config"
>;

function failure(error: unknown): { ok: false; reason: string } {
  return { ok: false, reason: error instanceof Error ? error.message.split("\n")[0]! : String(error) };
}

async function guarded(run: () => Promise<TurnWorktreeTreeCapture>): Promise<TurnWorktreeTreeCapture> {
  try {
    return await run();
  } catch (error) {
    return failure(error);
  }
}

/**
 * Captures the worktree at the start of a main turn. Never throws; the result is kept on the
 * runtime until the turn's summary is built. Subagent turns and turns without a port are skipped.
 */
export async function captureTurnStartTree(runtime: ShellRuntime): Promise<void> {
  runtime.currentTurnStartTree = undefined;
  const port = runtime.turnWorktreeTreePort;
  if (!port || runtime.config.taskType === "subagent_child") return;
  const folder = resolve(runtime.workingDirectory);
  const pending = guarded(() => port.capture(folder));
  const timeout = new Promise<TurnWorktreeTreeCapture>((done) => {
    setTimeout(() => done({ ok: false, reason: "The snapshot at turn start did not finish in time." }), START_CAPTURE_TIMEOUT_MS).unref?.();
  });
  const start = await Promise.race([pending, timeout]);
  runtime.currentTurnStartTree = Promise.resolve(start);
}

async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    try {
      return join(await realpath(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

/**
 * The summary of a finished main turn: file-tool changes plus the shell-made changes found by
 * comparing the start and end trees. A path recorded by a file tool is listed once, with the file
 * tool's numbers. Without a usable capture the summary is today's file-tool-only one, marked
 * `shell.status: "unavailable"` when a capture was expected.
 */
export async function buildTurnSummaryWithShellChanges(
  runtime: ShellRuntime,
  base: TurnFileChangeSummary | undefined,
  signal: AbortSignal,
): Promise<TurnFileChangeSummary | undefined> {
  const port = runtime.turnWorktreeTreePort;
  const pendingStart = runtime.currentTurnStartTree;
  if (!port || !pendingStart) return base;
  const start = await pendingStart;
  signal.throwIfAborted();
  if (!start) return base;
  const unavailable = (reason: string): TurnFileChangeSummary | undefined =>
    base ? { ...base, shell: { status: "unavailable", reason } } : undefined;
  if (!start.ok) return unavailable(start.reason);
  const end = await guarded(() => port.capture(start.handle.folder));
  signal.throwIfAborted();
  if (!end.ok) return unavailable(end.reason);
  if (end.handle.root !== start.handle.root || end.handle.scope !== start.handle.scope) {
    return unavailable("The work tree changed during the turn.");
  }
  let changes;
  try {
    changes = start.handle.tree === end.handle.tree ? [] : await port.diff(start.handle, end.handle);
  } catch (error) {
    return unavailable(failure(error).reason);
  }
  const shell = {
    status: "tracked" as const,
    root: end.handle.root,
    scope: end.handle.scope,
    startTree: start.handle.tree,
    endTree: end.handle.tree,
  };

  const recorded = new Set<string>();
  for (const { path } of base?.items ?? []) {
    signal.throwIfAborted();
    recorded.add(path);
    recorded.add(await canonical(path));
  }
  const scratch = resolveRuntimeTaskScratchDirectory(runtime);
  const workspace = resolve(runtime.workingDirectory);
  const realWorkspace = await canonical(workspace);
  const items: TurnFileChangeSummaryItem[] = [];
  for (const change of changes) {
    const real = join(end.handle.root, change.path);
    const path = real.startsWith(realWorkspace + sep) ? join(workspace, real.slice(realWorkspace.length + 1)) : real;
    if (recorded.has(path) || recorded.has(real)) continue;
    if (isInsideTaskScratchDirectory(path, scratch)) continue;
    items.push({ additions: change.additions, deletions: change.deletions, path, origin: "shell", treePath: change.path, writeCount: 1 });
    if (items.length >= MAX_SHELL_ITEMS) break;
  }
  if (items.length === 0) return base ? { ...base, shell } : undefined;
  const all = [...(base?.items ?? []), ...items].sort((a, b) => a.path.localeCompare(b.path));
  return {
    additions: all.reduce((total, item) => total + item.additions, 0),
    deletions: all.reduce((total, item) => total + item.deletions, 0),
    files: all.length,
    items: all,
    shell,
  };
}
