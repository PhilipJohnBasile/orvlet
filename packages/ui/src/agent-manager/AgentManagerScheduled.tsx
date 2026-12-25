// Scheduled automations in the Agent Manager (specs/agent-manager.md). Read from the automation
// management store (the Automations page's own store); opening one goes to Automations.
import { useEffect, useMemo } from "react";
import { CalendarClock } from "lucide-react";
import type { OrvletAutomation } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useAutomationManagementStore } from "@/store/automationManagementStore.js";

/** Enabled, active automations by next run (soonest first; without a next run last). */
export function selectScheduledAutomations(automations: readonly OrvletAutomation[]): OrvletAutomation[] {
  return automations
    .filter((automation) => automation.enabled && automation.lifecycleStatus === "active")
    .sort(
      (left, right) =>
        (left.nextRunAt ?? Number.MAX_SAFE_INTEGER) - (right.nextRunAt ?? Number.MAX_SAFE_INTEGER) ||
        left.title.localeCompare(right.title),
    );
}

function formatRunTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function useAgentManagerAutomations(workspacePath: string, workspaceIdentity?: string) {
  const { orvletAgentService } = useBaseWorkspaceServices();
  const automations = useAutomationManagementStore((state) => state.automations);
  const loadedWorkspacePath = useAutomationManagementStore((state) => state.workspacePath);
  const initialize = useAutomationManagementStore((state) => state.initialize);
  const refresh = useAutomationManagementStore((state) => state.refresh);
  useEffect(() => {
    if (!orvletAgentService || !workspacePath) return;
    // The store lists every project's automations; reuse it when the Automations page loaded it.
    if (useAutomationManagementStore.getState().workspacePath) {
      void refresh(orvletAgentService);
    } else {
      void initialize({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        agentService: orvletAgentService,
      });
    }
  }, [initialize, orvletAgentService, refresh, workspaceIdentity, workspacePath]);
  return useMemo(
    () => (loadedWorkspacePath ? automations : []),
    [automations, loadedWorkspacePath],
  );
}

export function AgentManagerScheduled({
  automations,
  projectLabelByKey,
  onOpenAutomation,
}: {
  automations: readonly OrvletAutomation[];
  projectLabelByKey: ReadonlyMap<string, string>;
  onOpenAutomation: (automationId: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const scheduled = selectScheduledAutomations(automations);
  if (scheduled.length === 0) return null;
  return (
    <section
      aria-label={intl.formatMessage({ id: "agentManager.scheduled.label" })}
      data-testid="agent-manager-scheduled"
      className="flex flex-col gap-0.5"
    >
      <h2 className="px-2 py-1 text-ui-sm font-medium text-foreground-subtle">
        {intl.formatMessage({ id: "agentManager.scheduled.title" })}
      </h2>
      <ul className="flex flex-col gap-0.5">
        {scheduled.map((automation) => {
          const project = projectLabelByKey.get(automation.workspaceKey);
          const next = automation.nextRunAt
            ? intl.formatMessage(
                { id: "agentManager.scheduled.nextRun" },
                { time: formatRunTime(automation.nextRunAt) },
              )
            : intl.formatMessage({ id: "agentManager.scheduled.noNextRun" });
          const details = [
            next,
            project,
            automation.lastError ? intl.formatMessage({ id: "agentManager.scheduled.lastError" }) : null,
          ].filter((part): part is string => Boolean(part));
          return (
            <li key={automation.automationId}>
              <Button
                variant="ghost"
                className="h-auto w-full justify-start gap-2 px-2 py-1.5 text-left"
                aria-label={`${automation.title}, ${details.join(", ")}. ${intl.formatMessage({
                  id: "agentManager.scheduled.open",
                })}`}
                onClick={() => onOpenAutomation(automation.automationId)}
              >
                <CalendarClock aria-hidden className="size-4 shrink-0 text-foreground-subtle" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-ui-base font-medium text-foreground">{automation.title}</span>
                  <span className="truncate text-ui-sm text-foreground-subtle">{details.join(" · ")}</span>
                </span>
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
