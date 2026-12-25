// project-level permission rule reading and persistence are decoupled in permission-flow.ts).
// Reason for separation: adding responder to permission-flow.ts would exceed the 400-line limit for a single file;
// These three helpers only access the project permission community through sessionStore, and asking has nothing to do with time.
import {
  traceContextToLogContext,
  type PermissionRuleValue,
  type PermissionRuleset,
  type PermissionUpdate,
  type ProjectId,
  type TraceContext,
} from "@orvlet/contracts";
import { applyPermissionUpdates } from "./permission-rules.js";
import type { ToolExecutorDeps } from "./types.js";

export async function loadProjectPermissionRuleset(
  deps: ToolExecutorDeps,
): Promise<PermissionRuleset | null> {
  if (!deps.sessionStore) return null;
  const projectId = await resolveProjectId(deps);
  if (!projectId) return null;
  return deps.sessionStore.getProjectPermission(projectId);
}

export async function persistProjectPermissionUpdates(
  deps: ToolExecutorDeps,
  updates: PermissionUpdate[],
  traceContext: TraceContext,
): Promise<void> {
  if (updates.length === 0) return;

  if (!deps.sessionStore) {
    deps.logger?.warn("Project permission update skipped without session store", {
      ...traceContextToLogContext(traceContext),
      event: "tool.permission.project_update.skipped",
      module: "core.tool.executor",
      status: "completed",
    });
    return;
  }

  const projectID = await resolveProjectId(deps);
  if (!projectID) {
    deps.logger?.warn("Project permission update skipped without persisted session", {
      ...traceContextToLogContext(traceContext),
      event: "tool.permission.project_update.skipped",
      module: "core.tool.executor",
      status: "completed",
    });
    return;
  }

  const current = (await deps.sessionStore.getProjectPermission(projectID)) ?? { version: 1 };
  const next = applyPermissionUpdates(current, updates);
  await deps.sessionStore.saveProjectPermission({ projectID, permission: next });

  deps.logger?.info("Project permission updated", {
    ...traceContextToLogContext(traceContext),
    event: "tool.permission.project_update.saved",
    module: "core.tool.executor",
    status: "completed",
    updateCount: updates.length,
  });
}

/**
 * Removes allow rules from the project's stored rules. A rule is removed only while it still records the
 * server it was pinned to, so a rule the user made again for the new server is never removed.
 */
export async function removeProjectAllowRules(
  deps: ToolExecutorDeps,
  rules: readonly PermissionRuleValue[],
  traceContext: TraceContext,
): Promise<void> {
  if (rules.length === 0 || !deps.sessionStore) return;
  const projectID = await resolveProjectId(deps);
  if (!projectID) return;
  const current = await deps.sessionStore.getProjectPermission(projectID);
  const allow = Array.isArray(current?.allow) ? current.allow : [];
  const remaining = allow.filter(
    (stored) =>
      !rules.some(
        (rule) =>
          rule.toolName === stored.toolName &&
          (rule.ruleContent ?? "") === (stored.ruleContent ?? "") &&
          rule.toolDefinition?.serverHash === stored.toolDefinition?.serverHash,
      ),
  );
  if (remaining.length === allow.length || !current) return;
  await deps.sessionStore.saveProjectPermission({ projectID, permission: { ...current, version: 1, allow: remaining } });
  deps.logger?.info("Always-allow rules removed after the MCP server changed", {
    ...traceContextToLogContext(traceContext),
    event: "tool.permission.server_changed_rules_removed",
    module: "core.tool.executor",
    status: "completed",
    removedCount: allow.length - remaining.length,
  });
}

async function resolveProjectId(deps: ToolExecutorDeps): Promise<ProjectId | undefined> {
  const session = await deps.sessionStore?.getSession(deps.sessionId);
  return session?.projectID;
}
