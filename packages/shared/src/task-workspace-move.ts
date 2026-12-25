import { z } from "zod";
import { parseRemoteWorkspaceIdentity } from "./remote-workspace-identity.js";

export const taskMoveWorkspaceSchema = z
  .object({
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.preprocess(
      (value) => typeof value === "string" ? value.trim() || undefined : value,
      z.string().min(1).max(4096).optional(),
    ),
    remoteSessionId: z.string().trim().min(1).max(512).optional(),
  })
  .strict();
export const taskMoveRecoveryIdentitySchema = z.object({ createdAt: z.number().int().positive() }).strict();
export const taskWorkspaceMoveParamsSchema = z
  .object({
    taskId: z.string().trim().min(1).max(200),
    source: taskMoveWorkspaceSchema,
    destination: taskMoveWorkspaceSchema,
    recoveryIdentity: taskMoveRecoveryIdentitySchema.optional(),
  })
  .strict();
export const taskWorkspaceMoveResultSchema = z
  .object({
    taskId: z.string().min(1).max(200),
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().min(1).max(4096).optional(),
  })
  .strict();
export type TaskMoveWorkspace = z.infer<typeof taskMoveWorkspaceSchema>;
export type TaskWorkspaceMoveParams = z.infer<typeof taskWorkspaceMoveParamsSchema>;

export const TASK_WORKSPACE_BULK_MOVE_MAX_ITEMS = 200;

export const taskWorkspaceBulkMoveItemSchema = z
  .object({
    taskId: z.string().trim().min(1).max(200),
    source: taskMoveWorkspaceSchema,
    recoveryIdentity: taskMoveRecoveryIdentitySchema.optional(),
  })
  .strict();

export const taskWorkspaceBulkMoveParamsSchema = z
  .object({
    items: z.array(taskWorkspaceBulkMoveItemSchema).min(1).max(TASK_WORKSPACE_BULK_MOVE_MAX_ITEMS),
    destination: taskMoveWorkspaceSchema,
  })
  .strict();

export const taskWorkspaceBulkMoveSkippedSchema = z
  .object({
    taskId: z.string().min(1).max(200),
    source: taskMoveWorkspaceSchema,
    reason: z.string().min(1),
  })
  .strict();

export const taskWorkspaceBulkMoveFailureSchema = z
  .object({
    taskId: z.string().min(1).max(200),
    source: taskMoveWorkspaceSchema,
    error: z.string().min(1),
  })
  .strict();

export type TaskWorkspaceBulkMoveItem = z.infer<typeof taskWorkspaceBulkMoveItemSchema>;
export type TaskWorkspaceBulkMoveParams = z.infer<typeof taskWorkspaceBulkMoveParamsSchema>;
export type TaskWorkspaceBulkMoveSkipped = z.infer<typeof taskWorkspaceBulkMoveSkippedSchema>;
export type TaskWorkspaceBulkMoveFailure = z.infer<typeof taskWorkspaceBulkMoveFailureSchema>;

/** Canonical workspace identity rule: `workspaceIdentity?.trim() || workspacePath`. */
export function resolveTaskMoveWorkspaceKey(workspace: Pick<TaskMoveWorkspace, "workspacePath" | "workspaceIdentity">): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

/** True when the workspace represents a remote or non-local environment identity. */
export function isRemoteOrCrossEnvironmentWorkspace(workspace: TaskMoveWorkspace): boolean {
  if (workspace.remoteSessionId) return true;
  const identity = workspace.workspaceIdentity?.trim();
  if (!identity) return false;
  if (parseRemoteWorkspaceIdentity(identity) !== null || identity.startsWith("remote:")) return true;
  return identity !== workspace.workspacePath;
}

/** Pure lexical check for a non-empty local absolute path (POSIX, Windows drive, or UNC). */
export function isAbsoluteLocalWorkspacePath(workspacePath: string): boolean {
  if (!workspacePath || !workspacePath.trim() || workspacePath.includes("\0")) return false;
  return /^(\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/u.test(workspacePath);
}

/**
 * Validates the destination for Row #1836 bulk/sidebar project move: must be a valid local
 * project, never a remote or cross-environment workspace.
 */
export function assertLocalProjectBulkMoveDestination(destination: TaskMoveWorkspace): void {
  if (isRemoteOrCrossEnvironmentWorkspace(destination)) {
    throw new Error("Tasks cannot be moved to a remote or cross-environment project.");
  }
  if (!isAbsoluteLocalWorkspacePath(destination.workspacePath)) {
    throw new Error("Choose a valid local project before moving tasks.");
  }
}

/**
 * Validates every item in a Row #1836 bulk/sidebar project move upfront before any write.
 * Refuses remote/cross-environment tasks (never matching by filesystem path alone) and duplicate
 * task IDs across distinct source projects targeting the same destination.
 */
export function assertLocalProjectBulkMoveItems(
  items: readonly TaskWorkspaceBulkMoveItem[],
  destination: TaskMoveWorkspace,
): {
  actionable: TaskWorkspaceBulkMoveItem[];
  skipped: TaskWorkspaceBulkMoveSkipped[];
} {
  assertLocalProjectBulkMoveDestination(destination);
  const destinationKey = resolveTaskMoveWorkspaceKey(destination);
  const actionable: TaskWorkspaceBulkMoveItem[] = [];
  const skipped: TaskWorkspaceBulkMoveSkipped[] = [];
  const seenExact = new Set<string>();
  const seenActionableTaskIds = new Map<string, string>();
  for (const item of items) {
    if (isRemoteOrCrossEnvironmentWorkspace(item.source)) {
      throw new Error("Remote and cross-environment tasks cannot be moved to another project.");
    }
    if (!isAbsoluteLocalWorkspacePath(item.source.workspacePath)) {
      throw new Error("Tasks from an invalid workspace path cannot be moved.");
    }
    const sourceKey = resolveTaskMoveWorkspaceKey(item.source);
    const exactKey = `${sourceKey}::${item.taskId}`;
    if (seenExact.has(exactKey)) continue;
    seenExact.add(exactKey);
    if (sourceKey === destinationKey) {
      skipped.push({
        taskId: item.taskId,
        source: item.source,
        reason: "The task already belongs to that project.",
      });
      continue;
    }
    const previousSource = seenActionableTaskIds.get(item.taskId);
    if (previousSource && previousSource !== sourceKey) {
      throw new Error(
        "Multiple selected tasks share the same task ID and cannot be moved into the same project together.",
      );
    }
    seenActionableTaskIds.set(item.taskId, sourceKey);
    actionable.push(item);
  }
  return { actionable, skipped };
}

/** Exact endpoint and authority checks; identical filesystem paths never establish ownership. */
export function assertTaskMoveRoutes({ source, destination }: TaskWorkspaceMoveParams): void {
  const key = (value: typeof source) => value.workspaceIdentity?.trim() || value.workspacePath;
  if (key(source) === key(destination))
    throw new Error("The task already belongs to that workspace.");
  if (Boolean(source.remoteSessionId) !== Boolean(destination.remoteSessionId))
    throw new Error("Both remote workspace leases are required for a routed move.");
  const from = source.workspaceIdentity
    ? parseRemoteWorkspaceIdentity(source.workspaceIdentity)
    : null;
  const to = destination.workspaceIdentity
    ? parseRemoteWorkspaceIdentity(destination.workspaceIdentity)
    : null;
  if (Boolean(from) !== Boolean(to))
    throw new Error("Moving a task between local and remote hosts is unavailable.");
  if (from && to) {
    const authority = (identity: string, path: string) =>
      identity.slice(0, identity.length - path.length);
    if (
      from.workspacePath !== source.workspacePath ||
      to.workspacePath !== destination.workspacePath ||
      authority(source.workspaceIdentity!, from.workspacePath) !==
        authority(destination.workspaceIdentity!, to.workspacePath)
    ) {
      throw new Error("The destination belongs to another remote workspace host.");
    }
  } else if (
    source.remoteSessionId ||
    destination.remoteSessionId ||
    source.workspaceIdentity?.startsWith("remote:") ||
    destination.workspaceIdentity?.startsWith("remote:")
  ) {
    throw new Error("A remote route requires a valid remote workspace identity.");
  }
}


/** Projection evidence admits only a bounded reconciliation candidate; storage remains authoritative. */
export function selectTaskMoveProjection(
  rows: readonly { taskId: string; workspace: string; createdAt?: number }[],
  taskId: string,
  destination: string,
  approved?: { sourceWorkspace: string; recoveryIdentity?: { createdAt: number } },
): { sourceWorkspace: string; recoveryIdentity?: { createdAt: number } } {
  const candidates = rows.filter(row => row.taskId === taskId);
  const keys = new Set(candidates.map(row => row.workspace));
  const refuse = (): never => { throw new Error("This task id is ambiguous across workspace identities or its approved recovery identity changed."); };
  if (!keys.size) return refuse();
  if (approved?.recoveryIdentity) {
    const identity = taskMoveRecoveryIdentitySchema.parse(approved.recoveryIdentity);
    if (approved.sourceWorkspace === destination || !keys.has(approved.sourceWorkspace) || [...keys].some(key => key !== approved.sourceWorkspace && key !== destination) || candidates.some(row => row.createdAt !== identity.createdAt)) return refuse();
    return { sourceWorkspace: approved.sourceWorkspace, recoveryIdentity: identity };
  }
  if (keys.size === 1) {
    const sourceWorkspace = candidates[0]!.workspace;
    if (approved && sourceWorkspace !== approved.sourceWorkspace) return refuse();
    return { sourceWorkspace };
  }
  if (approved || keys.size !== 2 || !keys.has(destination)) return refuse();
  const createdAt = candidates[0]!.createdAt;
  if (!createdAt || !Number.isSafeInteger(createdAt) || createdAt < 1 || candidates.some(row => row.createdAt !== createdAt)) return refuse();
  return { sourceWorkspace: [...keys].find(key => key !== destination)!, recoveryIdentity: { createdAt } };
}
