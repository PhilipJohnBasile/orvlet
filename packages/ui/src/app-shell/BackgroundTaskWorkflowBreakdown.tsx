// A workflow run expanded in the Background tasks pane: its phases, then one line per agent with
// model, tokens and time (specs/background-tasks.md).
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  backgroundAgentElapsedMs,
  formatBackgroundTaskTokens,
  type BackgroundTaskAgent,
  type BackgroundTaskPhase,
} from "@/app-shell/backgroundTasksWorkflowDetail.js";
import { formatBackgroundTaskElapsed } from "@/app-shell/backgroundTasksModel.js";

const AGENT_STATUS_ID: Record<BackgroundTaskAgent["status"], string> = {
  waiting: "backgroundTasks.agent.waiting",
  running: "backgroundTasks.status.running",
  completed: "backgroundTasks.status.completed",
  failed: "backgroundTasks.status.failed",
  stopped: "backgroundTasks.status.stopped",
};

const PHASE_STATE_ID: Record<BackgroundTaskPhase["state"], string> = {
  done: "backgroundTasks.phase.done",
  current: "backgroundTasks.phase.current",
  upcoming: "backgroundTasks.phase.upcoming",
};

/** A workflow run expanded: its phases, then one line per agent with model, tokens and time. */
export function WorkflowBreakdown({
  phases,
  agents,
  now,
}: {
  phases: readonly BackgroundTaskPhase[];
  agents: readonly BackgroundTaskAgent[];
  now: number;
}) {
  const { intl } = useOrvletIntl();
  return (
    <div className="flex flex-col gap-2" data-testid="background-task-workflow-detail">
      {phases.length > 0 ? (
        <ol aria-label={intl.formatMessage({ id: "backgroundTasks.phases" })} className="flex flex-col gap-0.5">
          {phases.map((phase) => (
            <li
              key={phase.name}
              data-testid="background-task-phase"
              data-phase-state={phase.state}
              className="flex items-center gap-2 text-ui-sm"
            >
              <span className={cn("min-w-0 flex-1 truncate", phase.state === "upcoming" ? "text-foreground-subtlest" : "text-foreground")}>
                {phase.name}
              </span>
              <span className="shrink-0 text-foreground-subtle">
                {intl.formatMessage({ id: PHASE_STATE_ID[phase.state] })}
                {phase.rounds !== undefined
                  ? ` · ${intl.formatMessage({ id: "backgroundTasks.phase.rounds" }, { count: String(phase.rounds) })}`
                  : ""}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {agents.length > 0 ? (
        <ul aria-label={intl.formatMessage({ id: "backgroundTasks.agents" })} className="flex flex-col gap-1">
          {agents.map((agent) => {
            const elapsedMs = backgroundAgentElapsedMs(agent, now);
            const parts = [
              intl.formatMessage({ id: AGENT_STATUS_ID[agent.status] }),
              agent.model,
              agent.tokens !== undefined ? formatBackgroundTaskTokens(agent.tokens) : undefined,
              elapsedMs === null ? undefined : formatBackgroundTaskElapsed(elapsedMs),
              agent.toolCalls !== undefined
                ? intl.formatMessage({ id: "backgroundTasks.agent.toolCalls" }, { count: String(agent.toolCalls) })
                : undefined,
            ].filter((part): part is string => Boolean(part));
            return (
              <li
                key={agent.key}
                data-testid="background-task-agent"
                data-agent-status={agent.status}
                className="flex flex-col rounded-md bg-surface px-2 py-1.5 text-ui-sm"
              >
                <span className="truncate text-foreground" title={agent.name}>
                  {agent.name}
                </span>
                <span className="truncate text-foreground-subtle">{parts.join(" · ")}</span>
                {agent.lastTool && (agent.status === "running" || agent.status === "waiting") ? (
                  <span className="truncate font-mono text-ui-xs text-foreground-subtlest">{agent.lastTool}</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

