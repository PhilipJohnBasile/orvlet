import { isRemoteWorkspaceIdentity } from "@orvlet/shared/remote-workspace-identity";
import type {
  AutomationLinearIssueSummary,
  AutomationLinearIssuesRequest,
  AutomationLinearIssuesResult,
} from "@orvlet/shared/automation-linear-trigger";
import type { OrvletAutomation } from "@orvlet/shared/automation-types";

/**
 * A Linear label trigger's issue read (specs/linear-issue-tasks.md "Watching a label"): the current
 * stored automation decides the label and team, never the request; the key stays in this Host.
 */
export async function resolveAutomationLinearIssues(request: AutomationLinearIssuesRequest, options: {
  readAutomation(id: string): Promise<OrvletAutomation | null>;
  pollLabel?: (trigger: { label: string; teamKey: string }) => Promise<{ issues: AutomationLinearIssueSummary[] | null; error?: string }>;
  isAvailable(): boolean;
}): Promise<AutomationLinearIssuesResult> {
  const result: AutomationLinearIssuesResult = { type: "automation-linear-issues-result", requestId: request.requestId, issues: null };
  try {
    if (!options.isAvailable() || !options.pollLabel) return { ...result, error: "Linear is not available on this Host." };
    const automation = await options.readAutomation(request.automationId);
    const trigger = automation?.eventTrigger;
    if (!automation || !automation.enabled || automation.lifecycleStatus !== "active" || automation.locationKind !== "local" ||
      isRemoteWorkspaceIdentity(automation.workspaceIdentity?.trim() || automation.workspacePath) || trigger?.kind !== "linear-label") {
      return { ...result, error: "This automation does not watch a Linear label." };
    }
    const page = await options.pollLabel({ label: trigger.label, teamKey: trigger.teamKey });
    if (!options.isAvailable()) return result;
    return { ...result, issues: page.issues ? page.issues.slice(0, 50) : null, ...(page.error ? { error: page.error.slice(0, 300) } : {}) };
  } catch {
    return { ...result, error: "Linear could not be checked." };
  }
}
