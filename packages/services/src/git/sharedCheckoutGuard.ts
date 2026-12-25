/**
 * Shared-checkout active-turn ref-switch admission guard (specs/worktrees.md, row #3291).
 *
 * Switching branches in a shared Git checkout moves `HEAD` for every task using that checkout,
 * including turns currently running or archived tasks with still-active turns. Independent linked
 * worktrees resolve to distinct checkout roots and switch freely. Remote workspaces with identical
 * filesystem paths are isolated by `workspaceIdentity?.trim() || workspacePath`.
 */
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";

export interface ActiveCheckoutTask {
  readonly taskId: string;
  readonly title: string;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
}

export interface SharedCheckoutCheckTarget {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
}

export interface SharedCheckoutGuardResult {
  readonly allowed: boolean;
  readonly blockingTasks: readonly ActiveCheckoutTask[];
  readonly message?: string;
}

export interface SharedCheckoutGuard {
  checkRefSwitch(target: SharedCheckoutCheckTarget, requestingTaskId?: string): Promise<SharedCheckoutGuardResult>;
}

/** A worktree claimed mid-operation must survive both the failed switch and rollback. */
export async function checkoutRefusal(guard: SharedCheckoutGuard | undefined, workspacePath: string): Promise<string | null> {
  if (!guard) return null;
  try {
    const admission = await guard.checkRefSwitch({ workspacePath });
    return admission.allowed ? null : admission.message?.trim() || "The checkout is busy.";
  } catch {
    return "Could not verify whether another task is using the checkout.";
  }
}

function normalizePath(value: string): string {
  const resolved = resolve(value);
  return resolved === "/" ? resolved : resolved.replace(/\/+$/u, "");
}

function isSameOrInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

function isRemoteIdentity(target: SharedCheckoutCheckTarget): boolean {
  const id = target.workspaceIdentity?.trim();
  return Boolean(id && id !== target.workspacePath);
}

/**
 * Formats a clear English refusal naming the blocking task(s) in a shared checkout.
 */
export function describeBusySharedCheckout(titles: readonly string[]): string {
  const unique = [...new Set(titles.map((title) => title.trim() || "Untitled task"))];
  const quoted = unique.map((title) => `'${title}'`);
  const names =
    quoted.length <= 2
      ? quoted.join(" and ")
      : `${quoted.slice(0, 2).join(", ")} and ${quoted.length - 2} more`;
  return `${names} ${quoted.length === 1 ? "is" : "are"} still working in this checkout. Wait for ${quoted.length === 1 ? "it" : "them"} to finish, or use a worktree for a separate branch.`;
}

/**
 * Pure matching helper determining which active tasks share a resolved checkout root.
 *
 * - For remote workspaces (where `workspaceIdentity` differs from `workspacePath`), ONLY tasks with
 *   the exact same `workspaceIdentity` match — never tasks on another machine that happen to share
 *   the same path string.
 * - For local workspaces, tasks match when their resolved repository root equals `targetRoot` (or,
 *   when no Git root is provided, when their normalized path equals `targetPath`), ignoring any
 *   remote tasks.
 */
export function busyTasksInSharedCheckout(input: {
  readonly target: SharedCheckoutCheckTarget;
  readonly targetRoot: string | null;
  readonly activeTasks: readonly (ActiveCheckoutTask & { readonly resolvedRoot?: string | null })[];
}): readonly ActiveCheckoutTask[] {
  const targetIdentity = input.target.workspaceIdentity?.trim() || input.target.workspacePath;
  const targetIsRemote = isRemoteIdentity(input.target);
  const targetNormPath = normalizePath(input.target.workspacePath);
  const targetNormRoot = input.targetRoot ? normalizePath(input.targetRoot) : null;

  const matched = new Map<string, ActiveCheckoutTask>();
  for (const task of input.activeTasks) {
    const taskIdentity = task.workspaceIdentity?.trim() || task.workspacePath;
    const taskIsRemote = isRemoteIdentity(task);

    if (targetIsRemote || taskIsRemote) {
      // Remote workspaces never collide by filesystem path alone.
      if (targetIdentity === taskIdentity) {
        matched.set(task.taskId, task);
      }
      continue;
    }

    const taskNormPath = normalizePath(task.workspacePath);
    const taskNormRoot = task.resolvedRoot ? normalizePath(task.resolvedRoot) : null;

    if (targetNormRoot !== null && taskNormRoot !== null) {
      if (targetNormRoot === taskNormRoot) {
        matched.set(task.taskId, task);
      }
      continue;
    }

    if (targetNormRoot !== null) {
      if (isSameOrInside(targetNormRoot, taskNormPath)) {
        matched.set(task.taskId, task);
      }
      continue;
    }

    if (taskNormPath === targetNormPath) {
      matched.set(task.taskId, task);
    }
  }
  return [...matched.values()];
}

async function resolveCanonicalPath(path: string): Promise<string> {
  try {
    return normalizePath(await realpath(path));
  } catch {
    return normalizePath(path);
  }
}

async function resolveGitTopLevel(
  git: GitCommandProvider,
  cwd: string,
): Promise<string | null> {
  try {
    const result = await git.run({
      cwd,
      args: ["rev-parse", "--show-toplevel"],
      trust: "read",
      timeoutMs: 5_000,
    });
    if (result.exitCode !== 0) return null;
    const top = result.stdout.trim();
    if (!top) return null;
    return await resolveCanonicalPath(top);
  } catch {
    return null;
  }
}

export function createSharedCheckoutGuard(ports: {
  git: GitCommandProvider;
  listActiveTasks(): Promise<readonly ActiveCheckoutTask[]>;
}): SharedCheckoutGuard {
  return {
    async checkRefSwitch(target: SharedCheckoutCheckTarget, requestingTaskId?: string): Promise<SharedCheckoutGuardResult> {
      const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
      const activeTasks = (await ports.listActiveTasks()).filter(task =>
        !requestingTaskId || task.taskId !== requestingTaskId ||
        (task.workspaceIdentity?.trim() || task.workspacePath) !== workspaceKey);
      if (activeTasks.length === 0) {
        return { allowed: true, blockingTasks: [] };
      }

      if (isRemoteIdentity(target)) {
        const blocking = busyTasksInSharedCheckout({
          target,
          targetRoot: null,
          activeTasks,
        });
        return blocking.length === 0
          ? { allowed: true, blockingTasks: [] }
          : {
              allowed: false,
              blockingTasks: blocking,
              message: describeBusySharedCheckout(blocking.map((t) => t.title)),
            };
      }

      const canonicalTargetPath = await resolveCanonicalPath(target.workspacePath);
      const targetRoot = await resolveGitTopLevel(ports.git, canonicalTargetPath);

      // Resolve unique local candidate paths so nested independent repos are NOT conflated
      // with the parent checkout, while subdirectories of the same checkout ARE caught.
      const rootCache = new Map<string, string | null>();
      const resolveTaskRoot = async (workspacePath: string): Promise<string | null> => {
        const canonical = await resolveCanonicalPath(workspacePath);
        if (rootCache.has(canonical)) return rootCache.get(canonical) ?? null;
        const resolved = await resolveGitTopLevel(ports.git, canonical);
        rootCache.set(canonical, resolved);
        return resolved;
      };

      const enriched = await Promise.all(
        activeTasks.map(async (task) => {
          if (isRemoteIdentity(task)) {
            return { ...task, resolvedRoot: null };
          }
          const canonical = await resolveCanonicalPath(task.workspacePath);
          // Only probe git root for tasks whose path could plausibly overlap (or equal) the checkout.
          const mayOverlap =
            targetRoot === null
              ? canonical === canonicalTargetPath
              : isSameOrInside(targetRoot, canonical) || isSameOrInside(canonical, targetRoot);
          if (!mayOverlap) {
            return { ...task, workspacePath: canonical, workspaceIdentity: canonical, resolvedRoot: canonical };
          }
          return {
            ...task,
            workspacePath: canonical,
            workspaceIdentity: canonical,
            resolvedRoot: await resolveTaskRoot(canonical),
          };
        }),
      );

      const blocking = busyTasksInSharedCheckout({
        target: { workspacePath: canonicalTargetPath },
        targetRoot,
        activeTasks: enriched,
      });

      if (blocking.length === 0) {
        return { allowed: true, blockingTasks: [] };
      }
      return {
        allowed: false,
        blockingTasks: blocking,
        message: describeBusySharedCheckout(blocking.map((task) => task.title)),
      };
    },
  };
}
