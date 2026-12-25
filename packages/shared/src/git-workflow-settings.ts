// Settings → Git (specs/worktrees.md, "Worktree settings"; specs/commit-and-pr-instructions.md).
// Pure: the stored shape, its field-by-field schema, validation and the resolved defaults the Host uses.
import { z } from "zod";
import { worktreeBranchNamingSettingSchema, type WorktreeBranchNamingSetting } from "./worktree-branch-naming.js";
import { projectWorkspaceProvidersSchema, workspaceProvidersSchema, type WorkspaceProviderDefinition } from "./workspace-provider.js";
import { normalizeSettleIdleDays, type SettleIdleDays } from "./workspace-settle.js";
import { automaticWorktreeCleanupSchema, type AutomaticWorktreeCleanupSettings } from "./worktree-cleanup-policy.js";
import { resolveSubmoduleInitMode, submoduleInitSettingsSchema, type SubmoduleInitMode, type SubmoduleInitSettings } from "./worktree-submodule-init.js";

export const DEFAULT_WORKTREE_BRANCH_PREFIX = "orvlet/";
export const WORKTREE_BRANCH_PREFIX_MAX_CHARS = 40;
export const DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS = 7;
export const DEFAULT_ARCHIVED_WORKTREE_DAYS = 30;
export const WORKTREE_KEEP_LIMIT_MAX = 200;
/** Choices of the background Git fetch interval, in minutes (0 is Off). */
export const GIT_AUTO_FETCH_MINUTE_CHOICES = [5, 15, 30, 60] as const;
export function normalizeGitAutoFetchMinutes(value: unknown): 0 | 5 | 15 | 30 | 60 {
  return (GIT_AUTO_FETCH_MINUTE_CHOICES as readonly unknown[]).includes(value) ? (value as 5 | 15 | 30 | 60) : 0;
}
export const WORKTREE_AUTO_CLEANUP_MAX_DAYS = 365;
/** Cap for each commit or pull request instruction text (settings and project files). */
export const GIT_INSTRUCTIONS_MAX_CHARS = 4_000;
/** Sparse checkout paths for new task worktrees: at most this many, each at most this long. */
export const WORKTREE_SPARSE_PATHS_MAX = 50;
export const WORKTREE_SPARSE_PATH_MAX_CHARS = 300;
/** Project instruction files, relative to the project folder. */
export const PROJECT_COMMIT_INSTRUCTIONS_FILE = ".orvlet/commit-instructions.md";
export const PROJECT_PULL_REQUEST_INSTRUCTIONS_FILE = ".orvlet/pull-request-instructions.md";

export interface GitWorkflowSettings {
  worktreeBranchPrefix?: string;
  /**
   * How a new task worktree's branch is named (row 3041): the static prefix plus the task title
   * (default), a model-chosen semantic prefix such as feat/ or fix/, or custom instructions. Generation
   * never blocks creation: a failure or a taken name falls back to the static-prefix branch.
   */
  worktreeBranchNaming?: WorktreeBranchNamingSetting;
  /** Absolute folder for new worktrees; empty or absent means `<dataBaseDir>/.orvlet/worktrees`. */
  worktreeRootDirectory?: string;
  fetchBeforeCreatingWorktree?: boolean;
  /**
   * Opt-in macOS APFS copy-on-write worktree checkout cache (row 3296, specs/worktrees.md).
   * Off by default; disabling deletes the cache directory immediately.
   */
  fastWorktreeCheckout?: boolean;
  /**
   * Run `git submodule update --init --recursive` in a new user task worktree (row 3054,
   * specs/worktrees.md). Off by default: updating submodules can fetch from the declared URLs.
   * @deprecated Read through `submoduleInitForNewWorktrees` / `resolveSubmoduleInitMode`; kept so a
   * stored `true` still means Recursive and `false` or absent still means Skip.
   */
  initSubmodulesForNewWorktrees?: boolean;
  /**
   * Submodule initialization for new user task worktrees (row 3054): the global mode and each
   * project's inherit-or-explicit choice. Absent falls back to the legacy boolean above.
   */
  submoduleInitForNewWorktrees?: SubmoduleInitSettings;
  /**
   * Where a new task worktree starts when the user names no base: the checkout's `HEAD`
   * (default) or the remote default branch (`refs/remotes/<remote>/HEAD`).
   */
  worktreeBaseRef?: WorktreeBaseRefSetting;
  /** Directories (cone mode) a new task worktree checks out; empty or absent means everything. */
  worktreeSparsePaths?: string[];
  /**
   * Fast-forward each local project's default-branch checkout from its upstream when the project opens
   * (specs/worktrees.md, "Keep the default branch current", row 3040). Off by default; it never runs
   * while Work offline is on or a task is running, and never merges, rebases, stashes or forces.
   */
  autoPullDefaultBranch?: boolean;
  /**
   * Remove recognized agent co-author and generated-by lines from the merge or squash commit message
   * on GitHub (row 3050). Off by default; the merge dialog can override it per project. Not applied to
   * rebase merges or merge queues, and the pull request's own commits are never changed.
   */
  removeAgentCreditsOnMerge?: boolean;
  /**
   * Workspace creation providers (row 3080): declared command pairs that create and remove an isolated
   * folder. They run on this Host only and are never synced to another Host.
   */
  workspaceProviders?: WorkspaceProviderDefinition[];
  /** Project identity to the provider id that project uses for isolated workspaces. */
  projectWorkspaceProviders?: Record<string, string>;
  autoCleanupWorktrees?: boolean;
  autoCleanupAfterDays?: number;
  /**
   * Worktree workspaces with no activity for this many days (1, 3, 7 or 14) move to the project's Settled
   * shelf (specs/worktrees.md, "Settled shelf"); 0 is Never. Absent means the default (7).
   */
  workspaceSettleIdleDays?: number;
  /**
   * Fetch the open repository's remotes in the background every this many minutes (5, 15, 30 or 60) so ahead/behind
   * stays current (specs/git-auto-fetch.md). Off (0 or absent) by default: a fetch contacts the remote.
   */
  autoFetchMinutes?: number;
  /**
   * Tasks in an Orvlet-managed worktree commit their turn, push the branch and open a draft pull
   * request when a turn finishes successfully (specs/auto-commit.md, "Worktree tasks"). Off by default.
   */
  finishWorktreeTasksWithDraftPullRequest?: boolean;
  /**
   * Archived worktree cleanup (specs/worktrees.md): park (snapshot, then remove the checkout of) task
   * worktrees whose tasks were archived `archivedWorktreeDays` days ago and not opened since. Off by default.
   */
  cleanUpArchivedWorktrees?: boolean;
  archivedWorktreeDays?: number;
  /** Keep at most this many task worktrees per repository; older ones are parked the same way. */
  worktreeKeepLimit?: number;
  /**
   * Automatic worktree cleanup (row 3053, specs/worktrees.md): the Host removes safe worktrees by the chosen
   * criteria at startup, when this changes and every hour; each project inherits, turns it off or has its own.
   */
  automaticWorktreeCleanup?: AutomaticWorktreeCleanupSettings;
  /**
   * How `/review` runs (specs/multi-agent-commands.md, "Review delivery"): the Review dialog's
   * read-only reviewer (default), a turn in the current task, or a separate review task.
   */
  reviewDelivery?: ReviewDeliverySetting;
  /** `provider/model` for `/review`; empty means the reviewer's usual model. */
  reviewModel?: string;
  commitInstructions?: string;
  pullRequestInstructions?: string;
  /**
   * May the agent force-push (specs/git-agent-policy.md)? Off by default: with it off, a Bash command
   * that force-pushes is refused before it runs. A push the user makes in the Git pane is unaffected.
   */
  allowAgentForcePush?: boolean;
  /**
   * Worktree tools for the agent (specs/app-control-tools.md, "Worktree tools"): `app_list_worktrees` and
   * `app_create_worktree` work only while this is on, in a trusted local project. Off by default.
   */
  agentWorktreeTools?: boolean;
  /**
   * The co-author trailer a managed prepare-commit-msg hook adds to commits made in agent tasks
   * (specs/git-agent-policy.md): the default label, a custom one or none. Absent means the default label.
   */
  agentCommitCoAuthor?: AgentCommitCoAuthorSetting;
}

export type AgentCommitCoAuthorMode = "default" | "custom" | "off";
export interface AgentCommitCoAuthorSetting {
  mode: AgentCommitCoAuthorMode;
  /** `Name` or `Name <email>` for `custom`; ignored otherwise. */
  label?: string;
}

export const AGENT_COMMIT_CO_AUTHOR_LABEL_MAX_CHARS = 120;

/** Why a custom co-author label is not usable, or null. `Name` or `Name <email>`. */
export function validateAgentCommitCoAuthorLabel(value: string): string | null {
  const text = value.trim();
  if (!text) return "Enter a name, for example Orvlet, or Name <name@example.com>.";
  if (text.length > AGENT_COMMIT_CO_AUTHOR_LABEL_MAX_CHARS) return `Use at most ${AGENT_COMMIT_CO_AUTHOR_LABEL_MAX_CHARS} characters.`;
  // oxlint-disable-next-line no-control-regex -- control characters are refused, not matched for display.
  if (/[\u0000-\u001f\u007f]/.test(text)) return "The label contains a control character.";
  if (/^[^<>]+$/.test(text)) return null;
  if (/^[^<>]+<[^<>\s@]+@[^<>\s@]+>$/.test(text)) return null;
  return "Use Name or Name <name@example.com>.";
}

export type WorktreeBaseRefSetting = "head" | "remote-default";
export type ReviewDeliverySetting = "dialog" | "inline" | "detached";

/** `provider/model` (the first `/` separates them), or null when it is not one. */
export function parseReviewModelRef(value: string | undefined): { providerId: string; modelId: string } | null {
  const text = value?.trim() ?? "";
  if (!text || text.length > 300 || /\s/u.test(text)) return null;
  const slash = text.indexOf("/");
  if (slash <= 0 || slash === text.length - 1) return null;
  return { providerId: text.slice(0, slash), modelId: text.slice(slash + 1) };
}

/** Why one sparse checkout path is not usable, or null. Paths are repository-relative directories. */
export function validateWorktreeSparsePath(value: string): string | null {
  if (!value) return "Enter a directory, for example packages/app.";
  if (value.length > WORKTREE_SPARSE_PATH_MAX_CHARS) return `Use at most ${WORKTREE_SPARSE_PATH_MAX_CHARS} characters.`;
  // oxlint-disable-next-line no-control-regex -- control characters are refused, not matched for display.
  if (/[\u0000-\u001f\u007f]/.test(value)) return "The path contains a control character.";
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return "Use a path relative to the repository root.";
  if (value.startsWith("-")) return "A path cannot start with '-'.";
  if (/[*?[\]\\!]/.test(value)) return "Use plain directory names; patterns are not supported.";
  if (/[;&|$`<>]/.test(value)) return "The path contains unsupported shell metacharacters.";
  const segments = value.split("/");
  if (segments.some((segment) => segment === ".." || segment === ".")) return "'.' and '..' are not allowed.";
  if (segments.some((segment) => segment === "")) return "Remove the empty path segment.";
  if (segments[0] === ".git") return "The Git directory cannot be checked out.";
  return null;
}

/** One path per line; blank lines and a trailing '/' are dropped. */
export function parseWorktreeSparsePaths(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/\/+$/, ""))
        .filter(Boolean),
    ),
  ];
}

/** Why a sparse path list is not usable, or null. */
export function validateWorktreeSparsePaths(paths: string[]): string | null {
  if (paths.length > WORKTREE_SPARSE_PATHS_MAX) return `Use at most ${WORKTREE_SPARSE_PATHS_MAX} paths.`;
  for (const path of paths) {
    const issue = validateWorktreeSparsePath(path);
    if (issue) return `${path}: ${issue}`;
  }
  return null;
}

/** Why a branch prefix is not usable, or null. The final branch is still checked by Git. */
export function validateWorktreeBranchPrefix(value: string): string | null {
  if (!value) return "Enter a prefix, for example orvlet/.";
  if (value.length > WORKTREE_BRANCH_PREFIX_MAX_CHARS) {
    return `Use at most ${WORKTREE_BRANCH_PREFIX_MAX_CHARS} characters.`;
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(value)) return "Use only letters, digits, '.', '_', '/' and '-'.";
  if (/^[/.-]/.test(value)) return "The prefix cannot start with '/', '.' or '-'.";
  if (value.includes("..") || value.includes("//") || value.includes("/.")) {
    return "The prefix cannot contain '..', '//' or '/.'.";
  }
  if (value.endsWith(".") || value.endsWith(".lock")) return "The prefix cannot end with '.' or '.lock'.";
  return null;
}

/** Why a worktrees folder is not usable, or null. Empty means the default folder. */
export function validateWorktreeRootDirectory(value: string): string | null {
  if (!value) return null;
  if (value.length > 4096) return "The path is too long.";
  if (value.includes("\0")) return "The path contains a NUL character.";
  if (!value.startsWith("/")) return "Use an absolute path, for example /Users/you/worktrees.";
  return null;
}

const optionalText = z.string().max(GIT_INSTRUCTIONS_MAX_CHARS).optional().catch(undefined);

/** Stored `gitWorkflow`, read field by field: an unusable field is dropped and its default applies. */
export const gitWorkflowSettingsSchema = z.object({
  worktreeBranchPrefix: z
    .string()
    .trim()
    .refine((value) => validateWorktreeBranchPrefix(value) === null)
    .optional()
    .catch(undefined),
  worktreeBranchNaming: worktreeBranchNamingSettingSchema.optional().catch(undefined),
  worktreeRootDirectory: z
    .string()
    .trim()
    .refine((value) => validateWorktreeRootDirectory(value) === null)
    .optional()
    .catch(undefined),
  fetchBeforeCreatingWorktree: z.boolean().optional().catch(undefined),
  fastWorktreeCheckout: z.boolean().optional().catch(undefined),
  initSubmodulesForNewWorktrees: z.boolean().optional().catch(undefined),
  submoduleInitForNewWorktrees: submoduleInitSettingsSchema.optional().catch(undefined),
  worktreeBaseRef: z.enum(["head", "remote-default"]).optional().catch(undefined),
  worktreeSparsePaths: z
    .array(z.string())
    .refine((paths) => validateWorktreeSparsePaths(paths) === null)
    .optional()
    .catch(undefined),
  autoPullDefaultBranch: z.boolean().optional().catch(undefined),
  removeAgentCreditsOnMerge: z.boolean().optional().catch(undefined),
  workspaceProviders: workspaceProvidersSchema,
  projectWorkspaceProviders: projectWorkspaceProvidersSchema,
  autoCleanupWorktrees: z.boolean().optional().catch(undefined),
  autoCleanupAfterDays: z.number().int().min(1).max(WORKTREE_AUTO_CLEANUP_MAX_DAYS).optional().catch(undefined),
  workspaceSettleIdleDays: z.union([z.literal(0), z.literal(1), z.literal(3), z.literal(7), z.literal(14)]).optional().catch(undefined),
  autoFetchMinutes: z.union([z.literal(0), z.literal(5), z.literal(15), z.literal(30), z.literal(60)]).optional().catch(undefined),
  finishWorktreeTasksWithDraftPullRequest: z.boolean().optional().catch(undefined),
  cleanUpArchivedWorktrees: z.boolean().optional().catch(undefined),
  archivedWorktreeDays: z.number().int().min(1).max(WORKTREE_AUTO_CLEANUP_MAX_DAYS).optional().catch(undefined),
  worktreeKeepLimit: z.number().int().min(1).max(WORKTREE_KEEP_LIMIT_MAX).optional().catch(undefined),
  automaticWorktreeCleanup: automaticWorktreeCleanupSchema.optional().catch(undefined),
  reviewDelivery: z.enum(["dialog", "inline", "detached"]).optional().catch(undefined),
  reviewModel: z
    .string()
    .trim()
    .refine((value) => value === "" || parseReviewModelRef(value) !== null)
    .optional()
    .catch(undefined),
  commitInstructions: optionalText,
  pullRequestInstructions: optionalText,
  allowAgentForcePush: z.boolean().optional().catch(undefined),
  agentWorktreeTools: z.boolean().optional().catch(undefined),
  agentCommitCoAuthor: z
    .object({
      mode: z.enum(["default", "custom", "off"]),
      label: z.string().trim().optional(),
    })
    .refine((value) => value.mode !== "custom" || validateAgentCommitCoAuthorLabel(value.label ?? "") === null)
    .optional()
    .catch(undefined),
});

/** The worktree preferences the Host applies (defaults filled in). */
export interface ResolvedWorktreePreferences {
  branchPrefix: string;
  /** How the branch is named; `prefix` (static) unless the user chose a model-assisted mode. */
  branchNaming: WorktreeBranchNamingSetting;
  rootDirectory: string | null;
  fetchBeforeCreate: boolean;
  /** Opt-in macOS APFS copy-on-write worktree checkout cache (row 3296). */
  fastWorktreeCheckout: boolean;
  /** Submodule initialization for new user task worktrees (row 3054), already resolved per project. */
  submoduleInit: SubmoduleInitMode;
  baseRef: WorktreeBaseRefSetting;
  sparsePaths: string[];
  autoCleanup: boolean;
  autoCleanupAfterDays: number;
  /** Idle days before a worktree workspace is shelved; null = never. Read by the sidebar, not by the Host. */
  settleIdleDays?: SettleIdleDays;
  finishWorktreeTasks: boolean;
  /** Days after archive (or the last open) before an archived task's worktree is parked; null = off. */
  archivedCleanupDays: number | null;
  keepLimit: number | null;
  reviewDelivery: ReviewDeliverySetting;
  reviewModel: { providerId: string; modelId: string } | null;
  /** The agent's worktree tools are on (Settings → Git → Agent Git rules). */
  agentWorktreeTools: boolean;
}

export function resolveWorktreePreferences(settings: GitWorkflowSettings | undefined, projectKey?: string): ResolvedWorktreePreferences {
  const parsed = gitWorkflowSettingsSchema.safeParse(settings ?? {});
  const value = parsed.success ? parsed.data : {};
  const root = value.worktreeRootDirectory?.trim();
  return {
    branchPrefix: value.worktreeBranchPrefix?.trim() || DEFAULT_WORKTREE_BRANCH_PREFIX,
    branchNaming: value.worktreeBranchNaming ?? { mode: "prefix" },
    rootDirectory: root ? root : null,
    fetchBeforeCreate: value.fetchBeforeCreatingWorktree === true,
    fastWorktreeCheckout: value.fastWorktreeCheckout === true,
    submoduleInit: resolveSubmoduleInitMode(value, projectKey),
    baseRef: value.worktreeBaseRef ?? "head",
    sparsePaths: value.worktreeSparsePaths ?? [],
    autoCleanup: value.autoCleanupWorktrees === true,
    autoCleanupAfterDays: value.autoCleanupAfterDays ?? DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS,
    settleIdleDays: normalizeSettleIdleDays(value.workspaceSettleIdleDays),
    finishWorktreeTasks: value.finishWorktreeTasksWithDraftPullRequest === true,
    archivedCleanupDays: value.cleanUpArchivedWorktrees === true ? (value.archivedWorktreeDays ?? DEFAULT_ARCHIVED_WORKTREE_DAYS) : null,
    keepLimit: value.worktreeKeepLimit ?? null,
    reviewDelivery: value.reviewDelivery ?? "dialog",
    reviewModel: parseReviewModelRef(value.reviewModel),
    agentWorktreeTools: value.agentWorktreeTools === true,
  };
}
