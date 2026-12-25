import type { AgentManagerStatus } from "@/agent-manager/agentManagerModel.js";
import { Button } from "@/components/ui/button.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import { formatDateTime } from "@/settings/automationFormat.js";
import type { DotWorkReport } from "./dotWorkReports.js";

const STATUS_LABEL: Record<AgentManagerStatus, string> = {
  approval: "Needs approval",
  question: "Needs an answer",
  running: "In progress",
  failed: "Failed",
  stopped: "Stopped",
  done: "Finished",
};

/** Recent local Bot tasks with a bounded preview and the ordinary task-open route. */
export function DotWorkReportsList({ reports }: { reports: readonly DotWorkReport[] }) {
  if (reports.length === 0) {
    return (
      <p className="text-ui-base text-foreground-subtle" data-testid="settings-dot-work-empty">
        No recent bot tasks in the open local projects.
      </p>
    );
  }

  return (
    <SettingsGroupCard>
      <ul aria-label="Bot tasks" data-testid="settings-dot-work-reports">
        {reports.map(({ key, projectLabel, entry }) => (
          <li key={key} className="border-b border-border last:border-b-0">
            <SettingsRow
              label={entry.title || "Untitled task"}
              description={`${projectLabel} · ${STATUS_LABEL[entry.status]} · Updated ${formatDateTime(entry.lastActivityAt)}`}
              control={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    requestOpenTaskForApproval({
                      taskId: entry.taskId,
                      workspacePath: entry.workspacePath,
                      ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
                    })
                  }
                >
                  Open
                </Button>
              }
            />
            {entry.lastReply ? (
              <p className="px-3 pb-2 text-ui-sm text-foreground-subtle" data-testid="settings-dot-work-preview">
                {entry.lastReply}
              </p>
            ) : null}
            {entry.changedFiles ? (
              <p className="px-3 pb-2 text-ui-xs text-foreground-subtle">{entry.changedFiles} changed files</p>
            ) : null}
          </li>
        ))}
      </ul>
    </SettingsGroupCard>
  );
}
