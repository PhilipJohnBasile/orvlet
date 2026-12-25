// What a window reports for the opt-in Spotlight index (specs/shortcuts-and-spotlight.md). Pure:
// the recent tasks of each project, as the Agent Manager model already lists them. A project with
// no tasks is reported only after it had some in this window, so a project that is still loading
// never clears its indexed tasks, while deleting its last task still removes that task.
import {
  SPOTLIGHT_MAX_TASKS_PER_PROJECT,
  type SpotlightTaskReport,
} from "@orvlet/shared/shortcuts-spotlight";
import type { AgentManagerGroup } from "@/agent-manager/agentManagerModel.js";
import { workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";

const TASK_ID = /^[A-Za-z0-9._:-]{1,256}$/u;

function oneLine(value: string, max: number): string {
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function buildSpotlightReport(
  groups: readonly AgentManagerGroup[],
  untitled: string,
  hadTasks: ReadonlySet<string>,
): { report: SpotlightTaskReport; projectsWithTasks: string[] } {
  const byProject = new Map<string, { projectName: string; tasks: SpotlightTaskReport["projects"][number]["tasks"] }>();
  for (const group of groups) {
    for (const entry of group.entries) {
      if (!TASK_ID.test(entry.taskId)) continue;
      const workspaceKey = workspaceKeyOf(entry);
      const project = byProject.get(workspaceKey) ?? { projectName: oneLine(group.label, 200), tasks: [] };
      if (project.tasks.length >= SPOTLIGHT_MAX_TASKS_PER_PROJECT) continue;
      if (project.tasks.some((task) => task.taskId === entry.taskId)) continue;
      project.tasks.push({
        taskId: entry.taskId,
        title: oneLine(entry.title || untitled, 500),
        ...(Number.isFinite(entry.lastActivityAt) && entry.lastActivityAt > 0
          ? { updatedAt: Math.round(entry.lastActivityAt) }
          : {}),
      });
      byProject.set(workspaceKey, project);
    }
  }
  const projects: SpotlightTaskReport["projects"] = [];
  for (const [workspaceKey, project] of byProject) {
    projects.push({ workspaceKey, projectName: project.projectName, tasks: project.tasks });
  }
  for (const workspaceKey of hadTasks) {
    if (!byProject.has(workspaceKey)) projects.push({ workspaceKey, projectName: "", tasks: [] });
  }
  return { report: { projects: projects.slice(0, 100) }, projectsWithTasks: [...byProject.keys()] };
}
