// Worktree tools of the agent (specs/app-control-tools.md, "Worktree tools"): list the project's worktrees
// and create a managed one for new work. Runs on the Host that runs the task, through the Host's worktree
// service, only for a trusted local project and only while Settings → Git → Let the agent create and list
// worktrees is on. Creation always went through the user's approval before it reaches this file.
import {
  isRemoteWorkspaceIdentity,
  type GitWorktreeApplyRequest,
  type GitWorktreeApplyResult,
  type GitWorktreeCreateResult,
  type GitWorktreeEntry,
  type GitWorktreeListResult,
  type OrvletAppControlResponse,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";

export interface AppControlWorktreePort {
  /** Settings → Git → "Let the agent create and list worktrees". */
  enabled(): Promise<boolean>;
  /** The project's folder allows automation (folder trust, specs/tool-approvals.md). */
  trusted(workspace: { workspacePath: string; workspaceIdentity?: string }): Promise<boolean>;
  list(workspace: { workspacePath: string; workspaceIdentity?: string }): Promise<GitWorktreeListResult>;
  create(
    workspace: { workspacePath: string; workspaceIdentity?: string },
    input: { title: string; baseRef?: string; carryUncommittedChanges?: boolean },
  ): Promise<GitWorktreeCreateResult>;
  /** Settings → Git → Start new worktrees from (`head` or `remote-default`), read on every call. */
  startFrom(): Promise<"head" | "remote-default">;
  /** Whether `ref` (for example `origin/main`) names a remote-tracking branch of the repository. */
  isRemoteRef(repoRoot: string, ref: string): Promise<boolean>;
  /** The Git pane's Apply to local, on the parent checkout. */
  apply(request: GitWorktreeApplyRequest): Promise<GitWorktreeApplyResult>;
}

const MAX_LISTED = 200;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The refusal that applies before any Git runs, or null when the worktree tools may proceed. */
async function refusal(
  port: AppControlWorktreePort | undefined,
  workspace: OrvletWorkspaceRef,
  project: string,
): Promise<OrvletAppControlResponse | null> {
  if (!port) return { ok: false, code: "refused", message: "Worktree tools are not available on this Host." };
  const identity = workspace.workspaceIdentity?.trim();
  // Any identity other than the folder itself may name a remote workspace; only plain local folders qualify.
  if (identity && (identity !== workspace.workspacePath || isRemoteWorkspaceIdentity(identity))) {
    return { ok: false, code: "refused", message: "Worktree tools are available for local projects only." };
  }
  if (!(await port.enabled())) {
    return {
      ok: false,
      code: "refused",
      message: "The worktree tools are off. The user can turn on Settings > Git > Agent Git rules > Let the agent create and list worktrees.",
    };
  }
  const scope = { workspacePath: workspace.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) };
  if (!(await port.trusted(scope))) {
    return {
      ok: false,
      code: "refused",
      message: `${project} is not a trusted folder, so the worktree tools are not available. The user can trust it in Settings > Hooks > Folder trust.`,
    };
  }
  return null;
}

export async function handleListWorktrees(
  port: AppControlWorktreePort | undefined,
  workspace: OrvletWorkspaceRef,
  project: string,
): Promise<OrvletAppControlResponse> {
  const refused = await refusal(port, workspace, project);
  if (refused) return refused;
  try {
    const listed = await port!.list({ workspacePath: workspace.workspacePath });
    const worktrees = listed.worktrees.slice(0, MAX_LISTED).map((entry) => ({
      path: entry.path,
      ...(entry.branch ? { branch: entry.branch } : {}),
      status: [
        entry.isMain ? "main checkout" : entry.isManaged ? "managed" : "unmanaged",
        ...(entry.isCurrent ? ["this project"] : []),
        ...(entry.locked ? ["locked"] : []),
        ...(entry.prunable ? ["prunable"] : []),
        ...(entry.isDirty === true ? ["uncommitted changes"] : entry.isDirty === false ? ["clean"] : []),
      ].join(", "),
    }));
    const lines = worktrees.map((entry) => `- ${entry.path}${entry.branch ? ` (${entry.branch})` : ""}: ${entry.status}`);
    return {
      ok: true,
      project,
      worktrees,
      message: `${project} has ${listed.worktrees.length} worktree(s):\n${lines.join("\n")}${listed.worktrees.length > MAX_LISTED ? `\n(showing the first ${MAX_LISTED})` : ""}`,
    };
  } catch (error) {
    return { ok: false, code: "failed", message: `The worktrees could not be listed: ${errorMessage(error)}` };
  }
}

export async function handleCreateWorktree(
  port: AppControlWorktreePort | undefined,
  workspace: OrvletWorkspaceRef,
  operation: { name?: string; baseRef?: string },
  project: string,
): Promise<OrvletAppControlResponse> {
  const refused = await refusal(port, workspace, project);
  if (refused) return refused;
  try {
    const created = await port!.create(
      { workspacePath: workspace.workspacePath },
      { title: operation.name ?? "work", ...(operation.baseRef ? { baseRef: operation.baseRef } : {}) },
    );
    const notes = [
      ...(created.skippedIncludes.length > 0 ? [`${created.skippedIncludes.length} .worktreeinclude entr${created.skippedIncludes.length === 1 ? "y was" : "ies were"} not copied.`] : []),
      ...(created.sparseCheckout?.status === "failed" ? [`Sparse checkout failed (${created.sparseCheckout.message}); the worktree is a full checkout.`] : []),
    ];
    return {
      ok: true,
      project,
      worktrees: [{ path: created.worktreePath, branch: created.branch, status: "managed" }],
      message: `Created a worktree of ${project} at ${created.worktreePath} on the new branch ${created.branch}, starting from ${created.baseCommit.slice(0, 7)}. The project folder was not changed. Work there by running commands with that folder as the working directory; the user can open it from the Git pane (Worktrees), apply the branch back, or remove it.${notes.length > 0 ? ` ${notes.join(" ")}` : ""}`,
    };
  } catch (error) {
    return { ok: false, code: "failed", message: `The worktree could not be created: ${errorMessage(error)}` };
  }
}

type Scope = { workspacePath: string };

function currentEntry(entries: GitWorktreeEntry[]): GitWorktreeEntry | undefined {
  return entries.find((entry) => entry.isCurrent);
}

/** Where the task runs and what a handoff from here would do. */
export async function handleWorktreeStatus(
  port: AppControlWorktreePort | undefined,
  workspace: OrvletWorkspaceRef,
  project: string,
): Promise<OrvletAppControlResponse> {
  const refused = await refusal(port, workspace, project);
  if (refused) return refused;
  try {
    const scope: Scope = { workspacePath: workspace.workspacePath };
    const listed = await port!.list(scope);
    const current = currentEntry(listed.worktrees);
    if (!current) return { ok: false, code: "not_found", message: `${project} is not a worktree of a Git repository.` };
    const startSetting = await port!.startFrom();
    const others = listed.worktrees.filter((entry) => !entry.isCurrent && !entry.isMain && entry.isManaged).length;
    const dirty = current.isDirty === true ? "uncommitted changes" : current.isDirty === false ? "clean" : "dirty state unknown";
    const branch = current.branch ?? "(detached HEAD)";
    if (current.isMain || !current.isManaged || !current.metadata) {
      const kind = current.isMain ? "the main checkout" : "a worktree Orvlet does not manage";
      return {
        ok: true,
        project,
        worktrees: [{ path: current.path, ...(current.branch ? { branch: current.branch } : {}), status: `${current.isMain ? "main checkout" : "unmanaged"}, ${dirty}` }],
        message: `${project} runs in ${kind} at ${current.path} on ${branch} (${dirty}). New worktrees start from ${startSetting === "remote-default" ? "the remote default branch (start from origin)" : "the current commit (HEAD)"}. ${others} managed worktree(s) exist. A handoff from here ${current.isMain ? "would create a new worktree carrying the uncommitted changes" : "is not available: Orvlet applies only worktrees it manages"}.`,
      };
    }
    const meta = current.metadata;
    const fromOrigin = meta.baseRef !== "HEAD" && (await port!.isRemoteRef(listed.repoRoot, meta.baseRef));
    return {
      ok: true,
      project,
      worktrees: [{ path: current.path, branch: meta.branch, status: `managed worktree, ${dirty}` }],
      message: `${project} runs in a managed worktree at ${current.path} on ${meta.branch} (${dirty}). It started from ${meta.baseRef} at ${meta.baseCommit.slice(0, 7)}${fromOrigin ? " (a remote default branch: started from origin)" : meta.baseRef === "HEAD" ? " (the checkout's current commit: not started from origin)" : ""}. Its project checkout is ${meta.parentWorkspacePath}. New worktrees start from ${startSetting === "remote-default" ? "the remote default branch" : "the current commit (HEAD)"}. A handoff from here applies this branch to the project checkout.`,
    };
  } catch (error) {
    return { ok: false, code: "failed", message: `The worktree status could not be read: ${errorMessage(error)}` };
  }
}

/** Moves the work: worktree to checkout (Apply to local) or checkout to a new worktree carrying uncommitted changes. */
export async function handleWorktreeHandoff(
  port: AppControlWorktreePort | undefined,
  workspace: OrvletWorkspaceRef,
  operation: { direction?: "auto" | "to_worktree" | "to_checkout"; mode?: "merge" | "cherry-pick" | "squash"; squashMessage?: string; name?: string },
  project: string,
): Promise<OrvletAppControlResponse> {
  const refused = await refusal(port, workspace, project);
  if (refused) return refused;
  try {
    const listed = await port!.list({ workspacePath: workspace.workspacePath });
    const current = currentEntry(listed.worktrees);
    if (!current) return { ok: false, code: "not_found", message: `${project} is not a worktree of a Git repository.` };
    const inManaged = !current.isMain && current.isManaged && current.metadata !== null;
    const direction = !operation.direction || operation.direction === "auto" ? (inManaged ? "to_checkout" : "to_worktree") : operation.direction;
    if (direction === "to_worktree") {
      if (inManaged) {
        return { ok: false, code: "refused", message: `${project} already runs in a managed worktree. Use direction to_checkout to apply it to the project checkout.` };
      }
      if (!current.isMain) return { ok: false, code: "refused", message: "Only the project checkout or a managed worktree can be handed off." };
      // Carrying changes needs the exact commit, so the "Start new worktrees from" setting does not apply to this create.
      const created = await port!.create(
        { workspacePath: workspace.workspacePath },
        { title: operation.name ?? "handoff", baseRef: "HEAD", carryUncommittedChanges: true },
      );
      const carried = created.carriedChanges?.status;
      return {
        ok: true,
        project,
        worktrees: [{ path: created.worktreePath, branch: created.branch, status: "managed" }],
        message: `Moved the work to a new worktree at ${created.worktreePath} on ${created.branch}, starting from ${created.baseCommit.slice(0, 7)}${carried === "failed" ? `, but the uncommitted changes could not be carried (${created.carriedChanges?.message ?? "unknown error"}); they are still in the project folder` : carried === "carried" ? " with the uncommitted changes; the project folder still has them too" : " (there were no uncommitted changes to carry)"}. Continue there by using that folder as the working directory.`,
      };
    }
    if (!inManaged || !current.metadata) {
      return { ok: false, code: "refused", message: `${project} is not a managed worktree, so there is nothing to apply to a checkout. Use direction to_worktree from the project checkout.` };
    }
    const meta = current.metadata;
    const result = await port!.apply({
      workspacePath: meta.parentWorkspacePath,
      worktreePath: current.path,
      mode: operation.mode ?? "merge",
      ...(operation.squashMessage ? { squashMessage: operation.squashMessage } : {}),
    });
    if (result.status === "applied") {
      return { ok: true, project, message: `Applied ${meta.branch} to ${meta.parentWorkspacePath}: ${result.message}` };
    }
    if (result.status === "conflict") {
      return { ok: false, code: "not_applied", message: `${result.message} Conflicted: ${result.conflictedPaths.join(", ") || "unknown paths"}. Nothing was resolved; the user resolves it or aborts the apply from the Git pane.` };
    }
    return { ok: false, code: "not_applied", message: result.message };
  } catch (error) {
    return { ok: false, code: "failed", message: `The handoff failed: ${errorMessage(error)}` };
  }
}
