// Pure presentation model for worktree projects (specs/worktrees.md, "Worktree projects in the
// sidebar" and "Project environment setup and cleanup"). No I/O: the Host's listWorktrees result
// is the only source of worktree facts; a path shape is only a prefilter for asking.
import type {
  GitWorktreeEnvironmentCleanup,
  GitWorktreeEnvironmentSetup,
  GitWorktreeFolderTrust,
  GitWorktreeListResult,
} from "@orvlet/shared";

export interface WorktreeProjectInfo {
  worktreePath: string;
  branch: string;
  parentWorkspacePath: string;
  /** Parent's `workspaceIdentity?.trim() || workspacePath`, as recorded by the Host. */
  parentProjectIdentity: string;
  /** Created from a project's menu to stay: never cleaned up, parked or removed automatically. */
  permanent?: boolean;
}

export interface WorktreeProjectTabLike {
  id: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  remoteTarget?: unknown;
  label: string;
}

/** `workspaceIdentity?.trim() || workspacePath` (the project identity rule). */
export function worktreeProjectKey(tab: Pick<WorktreeProjectTabLike, "workspacePath" | "workspaceIdentity">): string {
  return tab.workspaceIdentity?.trim() || tab.workspacePath;
}

export function isLocalProjectTab(tab: WorktreeProjectTabLike): boolean {
  return !tab.workspaceIdentity?.trim() && !tab.remoteSessionId && !tab.remoteTarget;
}

const MANAGED_WORKTREE_PATH = /[\\/][0-9a-f]{16}[\\/][A-Za-z0-9][A-Za-z0-9_-]{0,63}[\\/]?$/;

/**
 * Only local tabs shaped like `<worktreesRoot>/<repoHash>/<taskId>` are worth asking the Host about.
 * The root is the default folder or the one chosen in Settings → Git; the Host decides what is managed.
 */
export function isWorktreeProjectCandidate(tab: WorktreeProjectTabLike): boolean {
  return isLocalProjectTab(tab) && MANAGED_WORKTREE_PATH.test(tab.workspacePath);
}

/** The Host's answer for the checkout the list was requested from, when Orvlet manages it. */
export function resolveWorktreeProjectInfo(list: GitWorktreeListResult): WorktreeProjectInfo | null {
  const current = list.worktrees.find((entry) => entry.isCurrent && !entry.isMain);
  if (!current?.isManaged || !current.metadata || !current.branch) return null;
  return {
    worktreePath: current.path,
    branch: current.branch,
    parentWorkspacePath: current.metadata.parentWorkspacePath,
    parentProjectIdentity: current.metadata.parentProjectIdentity || current.metadata.parentWorkspacePath,
    ...(current.metadata.permanent === true ? { permanent: true } : {}),
  };
}

function lastPathSegment(path: string): string {
  const segments = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return segments.at(-1) ?? path;
}

export function formatWorktreeProjectLabel(parentName: string, branch: string): string {
  return `${parentName} · ${branch}`;
}

/**
 * The branch-based name of a local worktree project ("Orvlet · orvlet/demo-feature") for every place
 * that names a project (sidebar, composer workspace chip and menu), or null when the checkout is not
 * a known managed worktree. The parent's own label is used when that project is open.
 */
export function resolveWorktreeProjectLabel(
  tab: Pick<WorktreeProjectTabLike, "workspacePath" | "workspaceIdentity" | "remoteSessionId" | "remoteTarget">,
  infoByPath: Readonly<Record<string, WorktreeProjectInfo | null | undefined>>,
  openTabs: ReadonlyArray<Pick<WorktreeProjectTabLike, "workspacePath" | "workspaceIdentity" | "label">>,
): string | null {
  if (tab.workspaceIdentity?.trim() || tab.remoteSessionId || tab.remoteTarget) return null;
  const info = infoByPath[tab.workspacePath];
  if (!info) return null;
  const parent = openTabs.find((candidate) => worktreeProjectKey(candidate) === info.parentProjectIdentity);
  return formatWorktreeProjectLabel(
    parent?.label || lastPathSegment(info.parentWorkspacePath),
    info.branch,
  );
}

export interface ArrangedProjectTab<T extends WorktreeProjectTabLike> {
  tab: T;
  /** Set for worktree projects. */
  worktree: {
    info: WorktreeProjectInfo;
    label: string;
    /** True when listed (indented) under its open parent project. */
    nested: boolean;
  } | null;
}

/**
 * Orders project tabs so each worktree project follows its parent project, which must be open and
 * have exactly the recorded parent identity. Worktrees whose parent is not open keep their place.
 */
export function arrangeProjectTabsWithWorktrees<T extends WorktreeProjectTabLike>(
  tabs: readonly T[],
  infoByPath: Readonly<Record<string, WorktreeProjectInfo | null | undefined>>,
): ArrangedProjectTab<T>[] {
  const worktreeOf = (tab: T): WorktreeProjectInfo | null =>
    isLocalProjectTab(tab) ? (infoByPath[tab.workspacePath] ?? null) : null;
  const parentByKey = new Map<string, T>();
  for (const tab of tabs) {
    if (!worktreeOf(tab)) parentByKey.set(worktreeProjectKey(tab), tab);
  }
  const childrenByParentId = new Map<string, ArrangedProjectTab<T>[]>();
  const topLevel: ArrangedProjectTab<T>[] = [];
  for (const tab of tabs) {
    const info = worktreeOf(tab);
    if (!info) {
      topLevel.push({ tab, worktree: null });
      continue;
    }
    const parent = parentByKey.get(info.parentProjectIdentity);
    const parentName = parent?.label || lastPathSegment(info.parentWorkspacePath);
    const entry: ArrangedProjectTab<T> = {
      tab,
      worktree: { info, label: formatWorktreeProjectLabel(parentName, info.branch), nested: Boolean(parent) },
    };
    if (parent) {
      const siblings = childrenByParentId.get(parent.id) ?? [];
      siblings.push(entry);
      childrenByParentId.set(parent.id, siblings);
    } else {
      topLevel.push(entry);
    }
  }
  return topLevel.flatMap((entry) => [entry, ...(childrenByParentId.get(entry.tab.id) ?? [])]);
}

/** Sidebar entries a successful removal of `worktreePath` closes: local tabs of exactly that checkout. */
export function selectTabsClosedByWorktreeRemoval<T extends WorktreeProjectTabLike>(
  tabs: readonly T[],
  worktreePath: string,
): T[] {
  return tabs.filter((tab) => isLocalProjectTab(tab) && tab.workspacePath === worktreePath);
}

export function describeWorktreeRemoval(params: {
  worktreePath: string;
  branch: string | null;
  hasRunningTask: boolean;
  permanent?: boolean;
}): string {
  const permanent = params.permanent ? "This is a permanent worktree: Orvlet never removes it on its own, so this is your decision. " : "";
  const branch = params.branch ? `The branch ${params.branch} is kept. ` : "";
  const running = params.hasRunningTask ? "A task in this worktree is still running and will be stopped. " : "";
  return (
    `${permanent}Deletes the checkout folder at ${params.worktreePath}. ${branch}${running}` +
    "If the project environment is enabled, its cleanup script runs first. " +
    "The worktree's tasks are not deleted: their history stays in Orvlet's local task index, " +
    "but the worktree project is removed from the sidebar, so they are no longer listed."
  );
}

export interface WorktreeFeedback {
  message: string;
  variant: "default" | "warning";
  /** Present when the output of this run can be shown. */
  runId?: string;
}

/** Only a failed copy of the parent's folder trust is reported; the worktree is prompted instead. */
export function describeWorktreeFolderTrustOutcome(
  folderTrust: GitWorktreeFolderTrust | undefined,
  branch: string,
): WorktreeFeedback | null {
  if (folderTrust?.status !== "error") return null;
  return {
    message: `Could not carry the project's folder trust over to ${branch}: ${folderTrust.message} Orvlet will ask whether to trust the worktree.`,
    variant: "warning",
  };
}

export function describeWorktreeSetupOutcome(
  setup: GitWorktreeEnvironmentSetup | undefined,
  branch: string,
): WorktreeFeedback | null {
  if (!setup) return null;
  switch (setup.status) {
    case "not-configured":
      return null;
    case "started":
      return { message: `Running setup for ${branch}…`, variant: "default", runId: setup.run.runId };
    case "untrusted":
      return {
        message:
          setup.trust === "changed"
            ? "Setup was skipped because this project's environment file changed since it was enabled. Review it in Settings → Environments."
            : "Setup was skipped because this project's environment is not enabled. Enable it in Settings → Environments.",
        variant: "warning",
      };
    case "invalid":
      return {
        message: `Setup was skipped because the environment file has problems: ${setup.issues[0] ?? "invalid file"}`,
        variant: "warning",
      };
    case "error":
      return { message: `Setup could not start: ${setup.message}`, variant: "warning" };
  }
}

export function describeWorktreeSetupFinished(
  run: { runId: string; status: string; exitCode: number | null; error?: string },
  branch: string,
): WorktreeFeedback | null {
  switch (run.status) {
    case "succeeded":
      return { message: `Setup finished for ${branch}.`, variant: "default" };
    case "failed":
      return {
        message: `Setup failed for ${branch}${run.error ? `: ${run.error}` : run.exitCode !== null ? ` (exit code ${String(run.exitCode)})` : ""}.`,
        variant: "warning",
        runId: run.runId,
      };
    case "cancelled":
      return { message: `Setup was cancelled for ${branch}.`, variant: "warning", runId: run.runId };
    default:
      return null;
  }
}

/** Cleanup worth telling the user about after a removal; silent when it succeeded or does not exist. */
export function describeWorktreeCleanupOutcome(
  cleanup: GitWorktreeEnvironmentCleanup | undefined,
): WorktreeFeedback | null {
  if (!cleanup) return null;
  if (cleanup.status === "succeeded" || cleanup.status === "not-configured") return null;
  return {
    message: cleanup.message,
    variant: "warning",
    ...(cleanup.runId ? { runId: cleanup.runId } : {}),
  };
}
