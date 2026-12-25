// "Archive all tasks in this project" and "Archive inactive tasks" (specs/sidebar-organization.md,
// "Task triage"; ledger row 1841): the project's full task list is read, the tasks to archive are
// chosen, and one confirmation that states their number and the project runs before anything is
// archived. Pure of React: the project menu passes its services in.
import type { OrvletTaskMeta } from "@orvlet/shared";
import { INACTIVE_TASK_DAYS, selectInactiveTasks } from "@/sidebar-tasks/bulkTaskActions.js";
import type { ArchiveConfirmation } from "@/sidebar-tasks/useSidebarTaskActions.js";
import type { TaskMutationTarget } from "@/sidebar-tasks/taskMutations.js";

export type ProjectArchiveKind = "all" | "inactive";

export interface ProjectArchiveScope {
  workspacePath: string;
  workspaceIdentity?: string | undefined;
  remoteSessionId?: string | undefined;
  label: string;
}

/** The tasks a scoped archive covers: every unpinned, unarchived task, or only the inactive ones. */
export function selectProjectArchiveCandidates(
  kind: ProjectArchiveKind,
  tasks: readonly OrvletTaskMeta[],
  now: number,
): OrvletTaskMeta[] {
  return kind === "all" ? [...tasks] : selectInactiveTasks(tasks, now);
}

export type ProjectArchiveOutcome = "archived" | "cancelled" | "empty" | "list-failed";

export async function archiveProjectTasks(input: {
  kind: ProjectArchiveKind;
  project: ProjectArchiveScope;
  now: number;
  /** The project's full task list (`listTasks` excludes pinned and archived tasks). */
  listTasks: () => Promise<readonly OrvletTaskMeta[]>;
  /** Confirms with the scope confirmation, then archives; resolves false when the user cancelled. */
  archiveTargets: (targets: TaskMutationTarget[], confirmation: ArchiveConfirmation) => Promise<boolean>;
  /** Message texts (the caller owns the localization). */
  describe: (kind: ProjectArchiveKind, count: number, project: string) => ArchiveConfirmation;
}): Promise<ProjectArchiveOutcome> {
  let tasks: readonly OrvletTaskMeta[];
  try {
    tasks = await input.listTasks();
  } catch {
    return "list-failed";
  }
  const candidates = selectProjectArchiveCandidates(input.kind, tasks, input.now);
  if (candidates.length === 0) return "empty";
  const performed = await input.archiveTargets(
    candidates.map((task) => ({
      task,
      ...(input.project.remoteSessionId ? { remoteSessionId: input.project.remoteSessionId } : {}),
    })),
    input.describe(input.kind, candidates.length, input.project.label),
  );
  return performed ? "archived" : "cancelled";
}

export { INACTIVE_TASK_DAYS };
