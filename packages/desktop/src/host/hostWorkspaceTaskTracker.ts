import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";

interface HostWorkspaceTaskContext {
  workspacePath: string;
  workspaceIdentity?: string;
  /** The task title, so the close/quit prompt can name the running work (specs/desktop-windows.md §5). */
  title?: string;
}

interface HostWorkspaceTaskCountEvent extends HostWorkspaceTaskContext {
  runningTaskCount: number;
}

export function createHostWorkspaceTaskTracker(
  report: (event: HostWorkspaceTaskCountEvent) => void,
): {
  begin: (taskId: string, context: HostWorkspaceTaskContext) => boolean;
  finish: (taskId: string, context: HostWorkspaceTaskContext) => void;
  getRunningTaskCount: (context: HostWorkspaceTaskContext) => number;
  getTotalRunningTaskCount: () => number;
  getRunningTaskTitles: () => string[];
  clearWorkspace: (context: HostWorkspaceTaskContext) => void;
} {
  const entries = new Map<
    string,
    {
      context: HostWorkspaceTaskContext;
      activeTaskIds: Set<string>;
      titleByTaskId: Map<string, string>;
    }
  >();
  let totalRunningTaskCount = 0;

  function reportEntry(entry: {
    context: HostWorkspaceTaskContext;
    activeTaskIds: Set<string>;
    titleByTaskId: Map<string, string>;
  }): void {
    report({ ...entry.context, runningTaskCount: entry.activeTaskIds.size });
  }

  return {
    getRunningTaskCount(context) {
      return entries.get(resolveWorkspaceKey(context))?.activeTaskIds.size ?? 0;
    },

    getTotalRunningTaskCount() {
      return totalRunningTaskCount;
    },

    getRunningTaskTitles() {
      const seen = new Set<string>();
      const titles: string[] = [];
      for (const entry of entries.values()) {
        for (const taskId of entry.activeTaskIds) {
          const title = entry.titleByTaskId.get(taskId)?.trim();
          if (!title || seen.has(title)) continue;
          seen.add(title);
          titles.push(title);
        }
      }
      return titles;
    },

    begin(taskId, context) {
      const workspaceKey = resolveWorkspaceKey(context);
      const entry = entries.get(workspaceKey) ?? {
        context,
        activeTaskIds: new Set<string>(),
        titleByTaskId: new Map<string, string>(),
      };
      if (entry.activeTaskIds.has(taskId)) {
        return false;
      }
      entry.activeTaskIds.add(taskId);
      if (context.title?.trim()) entry.titleByTaskId.set(taskId, context.title.trim());
      totalRunningTaskCount += 1;
      entries.set(workspaceKey, entry);
      reportEntry(entry);
      return true;
    },

    finish(taskId, context) {
      const workspaceKey = resolveWorkspaceKey(context);
      const entry = entries.get(workspaceKey);
      if (!entry?.activeTaskIds.delete(taskId)) {
        return;
      }
      entry.titleByTaskId.delete(taskId);
      totalRunningTaskCount = Math.max(0, totalRunningTaskCount - 1);
      if (entry.activeTaskIds.size === 0) {
        entries.delete(workspaceKey);
      }
      // sendPrompt resolve Only ACK, cannot be represented Agent It is free, counting only task ready
      // The event ends, avoid sharing WSL Host in closing workspace The time of murder is still performing the tools Agent.
      reportEntry(entry);
    },

    clearWorkspace(context) {
      const workspaceKey = resolveWorkspaceKey(context);
      const entry = entries.get(workspaceKey);
      if (!entry) {
        return;
      }
      entries.delete(workspaceKey);
      totalRunningTaskCount = Math.max(0, totalRunningTaskCount - entry.activeTaskIds.size);
      entry.activeTaskIds.clear();
      entry.titleByTaskId.clear();
      reportEntry(entry);
    },
  };
}
