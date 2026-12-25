/**
 * Host <-> renderer contract of the Git pane's Task folders section (specs/multi-folder-projects.md,
 * "Desktop wiring", row 3289). Pure and browser-safe: runtime-validated requests the Host parses
 * before touching the store or Git, and the view it returns.
 */
import { z } from "zod";
import type { GitFileChange } from "./git.js";
import {
  PROJECT_TRACKED_REPOSITORIES_MAX,
  taskFolderLaunchRequestSchema,
  type CodeWorkspaceSuggestion,
  type DiscoveredRepository,
  type TaskFolderManifest,
  type TrackedRepository,
} from "./task-folders.js";

const launchFields = taskFolderLaunchRequestSchema.shape;
const absolutePath = launchFields.workspacePath.refine(
  (value) => value.startsWith("/") && !/[\r\n]/u.test(value) && !value.split("/").some((part) => part === "." || part === ".."),
  "Expected an absolute path without dot segments.",
);

export const taskFolderTargetSchema = z.strictObject({
  workspacePath: absolutePath,
  workspaceIdentity: launchFields.workspaceIdentity,
});
export type TaskFolderTarget = z.infer<typeof taskFolderTargetSchema>;

export const taskFolderTaskTargetSchema = taskFolderTargetSchema.extend({ taskId: launchFields.taskId });
export type TaskFolderTaskTarget = z.infer<typeof taskFolderTaskTargetSchema>;

export const taskFolderProjectUpdateSchema = taskFolderTargetSchema.extend({
  action: z.enum(["track", "untrack", "exclude", "include"]),
  path: absolutePath,
});
export type TaskFolderProjectUpdate = z.infer<typeof taskFolderProjectUpdateSchema>;

export const taskFolderCreateRequestSchema = taskFolderLaunchRequestSchema.extend({
  workspacePath: absolutePath,
  trackedFolders: z.array(absolutePath).max(PROJECT_TRACKED_REPOSITORIES_MAX).optional(),
  repositories: z.array(absolutePath).min(1).max(PROJECT_TRACKED_REPOSITORIES_MAX).optional(),
});
export type TaskFolderCreateRequest = z.infer<typeof taskFolderCreateRequestSchema>;

export const taskFolderAttachRequestSchema = taskFolderTaskTargetSchema.extend({
  repositoryPath: absolutePath,
  baseBranch: launchFields.baseBranch,
});
export type TaskFolderAttachRequest = z.infer<typeof taskFolderAttachRequestSchema>;

export const taskFolderRewindRequestSchema = taskFolderTaskTargetSchema.extend({
  targetRefs: z
    .record(absolutePath, z.string().trim().min(1).max(512).refine((ref) => !ref.startsWith("-") && !ref.includes("\0")))
    .refine((refs) => Object.keys(refs).length <= PROJECT_TRACKED_REPOSITORIES_MAX, "Too many checkpoint refs.")
    .optional(),
  expectedRevision: z.string().min(1).max(64).optional(),
});
export type TaskFolderRewindRequest = z.infer<typeof taskFolderRewindRequestSchema>;

/** Removal is owner-selected only: the request must carry `confirm: true` (no default). */
export const taskFolderRemoveRequestSchema = taskFolderTaskTargetSchema.extend({ confirm: z.literal(true), expectedRevision: z.string().min(1).max(64) });
export type TaskFolderRemoveRequest = z.infer<typeof taskFolderRemoveRequestSchema>;

/** Approving the project's custom worktree layout: only the exact hash the owner saw, only with confirm. */
export const taskFolderLayoutApproveRequestSchema = taskFolderTargetSchema.extend({
  commandHash: z.string().regex(/^[0-9a-f]{64}$/u),
  confirm: z.literal(true),
});
export type TaskFolderLayoutApproveRequest = z.infer<typeof taskFolderLayoutApproveRequestSchema>;

export interface TaskFolderLayoutCommandView { executable: string; args: string[] }
/** The project's `.orvlet/worktree-layout.json` as the Host read it, and whether the Host approved it. */
export type TaskFolderLayoutView =
  | { file: string; error: string }
  | { file: string; create: TaskFolderLayoutCommandView; remove?: TaskFolderLayoutCommandView; commandHash: string; approved: boolean };
/** What happened to the custom layout during a create or remove. */
export interface TaskFolderLayoutRunView { executed: boolean; message: string }

export interface TaskFolderMemberView {
  repositoryIdentity: string;
  checkout: "available" | "missing";
  /** Absent when the status could not be read ("Diff unavailable"). */
  changes?: GitFileChange[];
}

export interface TaskFolderEntryView {
  manifest: TaskFolderManifest;
  members: TaskFolderMemberView[];
}

export interface TaskFolderProjectView {
  projectKey: string;
  /** Launch choices: the project root when it is a repository, then every tracked repository. */
  choices: TrackedRepository[];
  trackedRepositories: TrackedRepository[];
  exclusions: string[];
  discovered: DiscoveredRepository[];
  discovery: { visitedDirectories: number; truncated: boolean };
  suggestions: CodeWorkspaceSuggestion[];
  /** `.code-workspace` files that could not be read, with the reason. */
  suggestionErrors: Array<{ file: string; message: string }>;
  taskFolders: TaskFolderEntryView[];
  /** Absent when the project declares no custom worktree layout. */
  layout?: TaskFolderLayoutView;
}

export interface TaskFolderRemoveResult {
  taskId: string;
  removed: string[];
  kept: Array<{ worktreePath: string; reason: string }>;
  manifestRemoved: boolean;
  layout?: TaskFolderLayoutRunView;
}
