import type { ProjectPurgePlan, ProjectPurgeResult, ProjectPurgeTarget } from "../project-state-purge/projectStatePurgeTypes.js";
import type { TestIndependenceOutcome } from "../session/testIndependenceRun.js";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * What each task produced (specs/present-deliverables.md), kept by the host that owns the
 * workspace. The Host's task index syncer is the only writer; the renderer reads and asks for a
 * copy into a folder it picked.
 */

export type TaskOutputKind = "file" | "artifact" | "image" | "document" | "link" | "report" | "diff";
export type TaskOutputSource = "present" | "write" | "image" | "document";

export interface TaskOutput {
  /** Stable per task: the path, URL or title it describes. */
  id: string;
  kind: TaskOutputKind;
  title: string;
  /** Workspace-relative when inside the workspace, otherwise absolute. */
  path?: string;
  url?: string;
  description?: string;
  action?: "created" | "modified" | "deleted";
  source: TaskOutputSource;
  toolCallId: string;
  createdAt: number;
}

export interface TaskOutputsRecord {
  taskId: string;
  title: string;
  updatedAt: number;
  outputs: TaskOutput[];
}

export interface TaskOutputSearchResult extends TaskOutput {
  taskId: string;
  taskTitle: string;
}

export interface TaskOutputScope {
  /** `workspaceIdentity?.trim() || workspacePath`. */
  workspaceKey: string;
}

export interface SaveTaskOutputsResult {
  folder: string;
  copied: string[];
  skipped: Array<{ title: string; path?: string; reason: string }>;
}

export interface StorageDatabaseSummary {
  path: string;
  name: string;
  sizeBytes: number;
  walBytes: number;
  reclaimableBytes: number;
  error?: string;
}

export interface StorageCompactionOutcome {
  status: "nothing-to-reclaim" | "would-compact" | "compacted" | "refused" | "failed";
  path: string;
  message: string;
  beforeBytes: number;
  afterBytes?: number;
  reclaimedBytes?: number;
}

export interface ITaskOutputService {
  listTaskOutputs(params: TaskOutputScope & { taskId: string }): Promise<TaskOutputsRecord | null>;
  searchOutputs(
    params: TaskOutputScope & { query?: string; kinds?: TaskOutputKind[]; limit?: number },
  ): Promise<TaskOutputSearchResult[]>;
  /**
   * Copies the task's file outputs from `workspacePath` into a new folder under `destination`
   * (chosen by the user with the native folder picker) and writes `deliverables.md`.
   */
  saveTaskOutputsToFolder(
    params: TaskOutputScope & { taskId: string; workspacePath: string; destination: string },
  ): Promise<SaveTaskOutputsResult>;
  /** The task's scratch folder and its files, newest first (specs/task-scratch.md). */
  listTaskScratch?(params: TaskOutputScope & { taskId: string }): Promise<TaskScratchListing>;
  /** Copies one scratch file into the workspace without overwriting; returns its workspace path. */
  promoteTaskScratchFile?(
    params: TaskOutputScope & { taskId: string; workspacePath: string; file: string },
  ): Promise<{ path: string }>;
  /** Lists what is stored for one project; deletes nothing (specs/project-state-purge.md). */
  previewProjectStatePurge?(params: ProjectPurgeTarget): Promise<ProjectPurgePlan>;
  /** Each local database's size and reclaimable bytes (specs/storage-maintenance.md); changes nothing. */
  listStorageDatabases?(): Promise<{ dataRoot: string; databases: StorageDatabaseSummary[] }>;
  /** Compacts one listed database through a temporary copy; refused while any process has it open. */
  compactStorageDatabase?(params: { path: string }): Promise<StorageCompactionOutcome>;
  /** Deletes the listed plan after the caller confirmed its `planId`; refused while a task runs. */
  purgeProjectState?(params: ProjectPurgeTarget & { confirmedPlanId: string }): Promise<ProjectPurgeResult>;
  /**
   * Runs the local mutation pass for tests and implementation one task wrote (specs/test-independence-mutation.md);
   * only on the user's request, in a scratch copy, never in the working tree.
   */
  checkTestIndependence?(params: {
    workspacePath: string;
    tests: string[];
    sources: string[];
  }): Promise<TestIndependenceOutcome>;
}

/** A task's scratch folder and its files (specs/task-scratch.md); paths are relative to the folder. */
export interface TaskScratchListing {
  folder: string;
  files: Array<{ path: string; size: number; modifiedAt: number }>;
}

export const ITaskOutputService = createServiceDescriptor<ITaskOutputService>(
  ServiceChannels.TaskOutputs,
);
