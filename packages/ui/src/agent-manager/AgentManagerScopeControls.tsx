// Project and host filters of the Agent Manager (specs/agent-manager.md "Filters"). Window-local
// state owned by the view; this component only renders the two selects.
import type { AgentManagerFilterOption } from "@/agent-manager/agentBoardModel.js";
import type { AgentManagerFormat } from "@/agent-manager/agentManagerText.js";
import { AGENT_MANAGER_GROUP_BY, parseAgentManagerGroupBy, type AgentManagerGroupBy } from "@/agent-manager/agentManagerGrouping.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const ALL = "__all__";

export function AgentManagerScopeControls({
  format,
  options: scopeOptions,
  projectFilter,
  hostFilter,
  onProjectFilter: setProjectFilter,
  onHostFilter: setHostFilter,
  groupBy,
  onGroupBy,
}: {
  format: AgentManagerFormat;
  options: { projects: AgentManagerFilterOption[]; hosts: AgentManagerFilterOption[] };
  projectFilter: string | null;
  hostFilter: string | null;
  onProjectFilter: (key: string | null) => void;
  onHostFilter: (key: string | null) => void;
  /** Row 3076: how the list is grouped; absent hides the control (the Board has its own columns). */
  groupBy?: AgentManagerGroupBy;
  onGroupBy?: (groupBy: AgentManagerGroupBy) => void;
}) {
  return (
    <>
        {groupBy && onGroupBy ? (
          <Select value={groupBy} onValueChange={(value) => onGroupBy(parseAgentManagerGroupBy(value))}>
            <SelectTrigger size="default" className="max-w-48" aria-label={format("agentManager.groupBy.label")} data-testid="agent-manager-group-by">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              {AGENT_MANAGER_GROUP_BY.map((candidate) => (
                <SelectItem key={candidate} value={candidate} data-testid={`agent-manager-group-by-${candidate}`}>
                  {format(`agentManager.groupBy.${candidate}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        <Select
          value={projectFilter ?? ALL}
          onValueChange={(value) => setProjectFilter(value === ALL ? null : value)}
        >
          <SelectTrigger size="default" className="max-w-56" aria-label={format("agentManager.scope.project")} data-testid="agent-manager-project-filter">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start">
            <SelectItem value={ALL}>{format("agentManager.scope.allProjects")}</SelectItem>
            {scopeOptions.projects.map((option) => (
              <SelectItem key={option.key} value={option.key}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={hostFilter ?? ALL} onValueChange={(value) => setHostFilter(value === ALL ? null : value)}>
          <SelectTrigger size="default" className="max-w-44" aria-label={format("agentManager.scope.host")} data-testid="agent-manager-host-filter">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start">
            <SelectItem value={ALL}>{format("agentManager.scope.allHosts")}</SelectItem>
            {scopeOptions.hosts.map((option) => (
              <SelectItem key={option.key} value={option.key}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
    </>
  );
}
