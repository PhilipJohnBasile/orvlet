import type { ReviewFeedbackBinding, ReviewFeedbackPreview } from "@orvlet/shared";
import {
  ServiceChannels,
  type OrvletMemoryReviewResult,
  type OrvletMemoryReviseResult,
  type OrvletMemoryRevision,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { ReorganizeCandidate } from "./memoryReorganize.js";

export type { ReorganizeCandidate, ReorganizeDiffEntry } from "./memoryReorganize.js";

export const PROJECT_MEMORY_PREVIEW_LIMIT_EXCEEDED_ERROR_CODE =
  "PROJECT_MEMORY_PREVIEW_LIMIT_EXCEEDED";
export const PROJECT_MEMORY_FILE_CHANGED_ERROR_CODE = "PROJECT_MEMORY_FILE_CHANGED";

export interface ProjectMemoryFileSummary {
  name: string;
  /** The real path, already validated and confined by MemoryService within the local Project Memory root directory. */
  path: string;
  kind: "index" | "item";
  size: number;
  updatedAt: number;
}

export interface ProjectMemoryWorkspaceSummary {
  id: string;
  label: string;
  updatedAt: number;
  files: ProjectMemoryFileSummary[];
}

export interface IMemoryService {
  /** List the Project Memory profiles currently visible locally. */
  listProjectMemories(): Promise<ProjectMemoryWorkspaceSummary[]>;

  /** Read a single Project Memory Markdown document. */
  readProjectMemoryFile(params: {
    workspaceId: string;
    fileName: string;
  }): Promise<{ content: string; updatedAt: number }>;

  /**
   * Review one project's memories with time labels and source traces
   * (specs/memory-review-corrections.md). Answered by the CLI's management agent.
   */
  reviewProjectMemory(params: { workspaceId: string }): Promise<OrvletMemoryReviewResult>;

  /** Edit, delete, exclude, allow again or restore; the CLI memory store applies it. */
  reviseProjectMemory(params: { workspaceId: string; revision: OrvletMemoryRevision }): Promise<OrvletMemoryReviseResult>;

  // Reorganize memory as a reviewed new copy (specs/memory-reorganize.md), on the Local Host.
  /** The project's saved tasks for the picker; hidden tasks are listed but not selectable. */
  listReorganizeTasks(params: MemoryReorganizeTarget): Promise<MemoryReorganizeTaskOption[]>;
  /** Starts the background job; refused while one runs for the project. */
  startMemoryReorganize(
    params: MemoryReorganizeTarget & { taskIds: string[]; instructions?: string },
  ): Promise<MemoryReorganizeJobState>;
  /** The running or last job of the project, or the newest candidate left on disk. */
  getMemoryReorganize(params: MemoryReorganizeTarget): Promise<MemoryReorganizeJobState | null>;
  /** Aborts the running job; it leaves no candidate. */
  cancelMemoryReorganize(params: MemoryReorganizeTarget): Promise<void>;
  /** Applies the chosen entries (or all); refused when the memory changed since the job read it. */
  acceptMemoryReorganize(
    params: MemoryReorganizeTarget & { jobId: string; entryIds: string[] | "all" },
  ): Promise<{ written: string[]; archived: string[] }>;
  /** Deletes the candidate. */
  discardMemoryReorganize(params: MemoryReorganizeTarget & { jobId: string }): Promise<void>;

  // Pull-request review feedback as project memory (row 1714, specs/review-feedback-memory.md).
  /** Reads the pull request's resolved review threads and binds each to its commit and symbol; saves nothing. */
  previewReviewFeedback(params: MemoryReorganizeTarget & { pullRequest: number }): Promise<ReviewFeedbackPreview>;
  /** Saves the bindings the user chose as project memories through the CLI memory store. */
  saveReviewFeedback(params: MemoryReorganizeTarget & { bindings: ReviewFeedbackBinding[] }): Promise<OrvletMemoryReviseResult>;
}

export interface MemoryReorganizeTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface MemoryReorganizeTaskOption {
  taskId: string;
  title: string;
  updatedAt: number;
  /** Hidden from memory by a task exclusion: never read by the job. */
  hidden: boolean;
}

export interface MemoryReorganizeJobState {
  runId: string;
  status: "reading" | "asking-model" | "ready" | "failed" | "cancelled";
  startedAt: number;
  taskIds: string[];
  error?: string;
  /** `provider/model` that answered. */
  model?: string;
  candidate?: ReorganizeCandidate;
}

/** The Host has no local management agent for this folder (a remote workspace window). */
export const PROJECT_MEMORY_REVIEW_UNAVAILABLE_ERROR_CODE = "PROJECT_MEMORY_REVIEW_UNAVAILABLE";

export const IMemoryService = createServiceDescriptor<IMemoryService>(ServiceChannels.Memory);
