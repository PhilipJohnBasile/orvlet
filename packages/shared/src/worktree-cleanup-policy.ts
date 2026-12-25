// Automatic worktree cleanup policy (row 3053, specs/worktrees.md "Automatic worktree cleanup").
// Pure: the stored shape, validation, the per-project override and the run report. The Host applies it.
import { z } from "zod";

export const WORKTREE_CLEANUP_CRITERIA = ["inactive", "settled", "merged-pull-request", "no-new-commits"] as const;
export type WorktreeCleanupCriterion = (typeof WORKTREE_CLEANUP_CRITERIA)[number];

export const WORKTREE_CLEANUP_CRITERION_LABEL: Record<WorktreeCleanupCriterion, string> = {
  inactive: "Inactive for some days",
  settled: "All its threads are settled",
  "merged-pull-request": "Its pull request was merged",
  "no-new-commits": "No commits beyond the default branch",
};

/**
 * Which local files keep a worktree from being removed:
 * - `all` (default): any untracked or ignored file;
 * - `untracked`: untracked files only, so ignored build output may be deleted with the checkout;
 * - `none`: no local file class protects it.
 * Uncommitted changes to tracked files and commits no other branch contains always protect it.
 */
export const WORKTREE_CLEANUP_LOCAL_FILES = ["all", "untracked", "none"] as const;
export type WorktreeCleanupLocalFiles = (typeof WORKTREE_CLEANUP_LOCAL_FILES)[number];

export const WORKTREE_CLEANUP_INACTIVE_DAYS = { min: 1, max: 365, default: 14 } as const;

export const worktreeCleanupPolicySchema = z.object({
  criteria: z.array(z.enum(WORKTREE_CLEANUP_CRITERIA)).max(WORKTREE_CLEANUP_CRITERIA.length),
  inactiveDays: z.number().int().min(WORKTREE_CLEANUP_INACTIVE_DAYS.min).max(WORKTREE_CLEANUP_INACTIVE_DAYS.max),
  protectLocalFiles: z.enum(WORKTREE_CLEANUP_LOCAL_FILES),
});
export type WorktreeCleanupPolicy = z.infer<typeof worktreeCleanupPolicySchema>;

export const DEFAULT_WORKTREE_CLEANUP_POLICY: WorktreeCleanupPolicy = {
  criteria: ["merged-pull-request", "no-new-commits"],
  inactiveDays: WORKTREE_CLEANUP_INACTIVE_DAYS.default,
  protectLocalFiles: "all",
};

/** A project follows the global policy, turns it off, or has its own. */
export const worktreeCleanupProjectSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("inherit") }),
  z.object({ mode: z.literal("off") }),
  z.object({ mode: z.literal("custom"), policy: worktreeCleanupPolicySchema }),
]);
export type WorktreeCleanupProjectSetting = z.infer<typeof worktreeCleanupProjectSchema>;

/** Stored under `gitWorkflow.automaticWorktreeCleanup`; off unless `enabled`. */
export const automaticWorktreeCleanupSchema = z.object({
  enabled: z.boolean(),
  policy: worktreeCleanupPolicySchema,
  /** Per project, keyed by the project's `workspaceIdentity?.trim() || workspacePath`. */
  projects: z.record(z.string(), worktreeCleanupProjectSchema).optional(),
});
export type AutomaticWorktreeCleanupSettings = z.infer<typeof automaticWorktreeCleanupSchema>;

/** The policy that applies to a project, or null when cleanup is off for it. */
export function effectiveWorktreeCleanupPolicy(
  settings: AutomaticWorktreeCleanupSettings | undefined,
  projectKey: string,
): WorktreeCleanupPolicy | null {
  if (!settings) return null;
  const project = settings.projects?.[projectKey];
  if (project?.mode === "off") return null;
  if (project?.mode === "custom") return project.policy;
  return settings.enabled ? settings.policy : null;
}

export type WorktreeCleanupTrigger = "startup" | "change" | "hourly" | "manual";

export interface WorktreeCleanupRemoval {
  path: string;
  branch: string | null;
  /** Every enabled criterion the worktree met. */
  criteria: WorktreeCleanupCriterion[];
  sizeBytes: number | null;
  /** Why it was safe: the ref that holds its commits, or the merged pull request. */
  safeBecause: string;
}
export interface WorktreeCleanupKeep {
  path: string;
  branch: string | null;
  reason: string;
}
export interface WorktreeCleanupFailure {
  path: string;
  branch: string | null;
  message: string;
}

/** One run of the policy: every removal, every keep with its reason, every failure. */
export interface WorktreeCleanupRunReport {
  at: string;
  trigger: WorktreeCleanupTrigger;
  /** True when nothing was removed: the report shows what would be. */
  dryRun: boolean;
  projects: Array<{
    project: string;
    mode: "inherit" | "custom";
    removed: WorktreeCleanupRemoval[];
    kept: WorktreeCleanupKeep[];
    failed: WorktreeCleanupFailure[];
  }>;
  /** Projects the policy skipped because it is off for them. */
  skippedProjects: string[];
}
