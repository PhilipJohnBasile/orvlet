// A tool that uses another tool's capability on its own (Grep's knowledge fallback,
// specs/search-fallback.md) must honor that tool's project deny rules. Fails closed.
import { loadProjectPermissionRuleset } from "./permission-rules-persistence.js";
import { resolveRuntimePermissionCapability } from "./permission-capability.js";
import type { ToolExecutorDeps } from "./types.js";

export function createPeerToolDenyCheck(
  deps: Pick<ToolExecutorDeps, "registry" | "permissionService" | "sessionStore" | "getWorkingDirectory" | "getWorkspaceRoot"> &
    Partial<ToolExecutorDeps>,
): (toolName: string, input: Record<string, unknown>) => Promise<boolean> {
  return async (toolName, input) => {
    try {
      const entry = deps.registry.get(toolName);
      if (!entry) return true;
      const context = { workspaceRoot: deps.getWorkspaceRoot(), workingDirectory: deps.getWorkingDirectory() };
      const rules = await loadProjectPermissionRuleset(deps as ToolExecutorDeps);
      const decision = deps.permissionService.checkPermission(
        { toolName, input, riskLevel: entry.metadata.riskLevel ?? "low", mode: "build" },
        resolveRuntimePermissionCapability(entry, input, context),
        rules,
        entry.resolvePermissionRulePolicy?.(input, context),
      );
      return decision.decision === "deny";
    } catch {
      return true;
    }
  };
}
