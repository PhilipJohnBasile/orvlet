import { DOT_MAIN_AGENT_PROFILE_ID } from "@orvlet/shared";
import type { AgentManagerEntry, AgentManagerGroup } from "@/agent-manager/agentManagerModel.js";

export interface DotWorkReport {
  key: string;
  projectLabel: string;
  entry: AgentManagerEntry;
}

/** The local dot's tasks, grouped and ordered by the window's existing project projection. */
export function dotWorkReports(groups: readonly AgentManagerGroup[]): DotWorkReport[] {
  const reports: DotWorkReport[] = [];
  for (const group of groups) {
    // The same profile id on another host belongs to that machine's separately configured dot.
    if (group.isRemote) continue;
    for (const entry of group.entries) {
      if (entry.agentProfile?.id !== DOT_MAIN_AGENT_PROFILE_ID) continue;
      reports.push({ key: entry.key, projectLabel: group.label, entry });
    }
  }
  return reports;
}
