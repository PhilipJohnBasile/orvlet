// Types of the project state purge (specs/project-state-purge.md).

export interface ProjectPurgeTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface ProjectPurgeTask {
  taskId: string;
  title: string;
  status: string;
}

export type ProjectPurgeItemKind =
  | "tasks"
  | "sessionSnapshots"
  | "fileHistory"
  | "taskScratch"
  | "taskOutputs"
  | "teamBoard"
  | "configEntry";

export interface ProjectPurgeItem {
  kind: ProjectPurgeItemKind;
  label: string;
  /** Folder removed, for folder items. */
  path?: string;
  files: number;
  bytes: number;
  /** Number of tasks, for the tasks item. */
  taskCount?: number;
}

export interface ProjectPurgePlan {
  workspacePath: string;
  items: ProjectPurgeItem[];
  /** Digest of the listed items; the purge must be confirmed with it. */
  planId: string;
  runningTasks: ProjectPurgeTask[];
}

export interface ProjectPurgePorts {
  dataRoot: string;
  /** Tasks of the project that are not deleted yet. */
  listTasks(target: ProjectPurgeTarget): Promise<ProjectPurgeTask[]>;
  /** The existing task deletion path (tombstone, history, scratch). */
  deleteTask(target: ProjectPurgeTarget, taskId: string): Promise<void>;
  hasConfigEntry(workspacePath: string): Promise<boolean>;
  removeConfigEntry(workspacePath: string): Promise<void>;
}

export interface ProjectPurgeResult {
  removed: ProjectPurgeItem[];
}
