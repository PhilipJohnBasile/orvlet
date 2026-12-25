// Worktree tasks that finish with a draft pull request (specs/auto-commit.md, "Worktree tasks"):
// when the user turned it on, a successful turn in an Orvlet-managed worktree is committed by the
// automatic-commit engine, then this pushes the worktree's branch and opens a draft pull request
// (or keeps the one already open). Runs on the Host that owns the worktree; nothing is merged.
import type { AutoCommitPublishResult, GitHubPullRequest, GitHubResult, GitWorktreeListResult } from "@orvlet/shared";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";

const PUSH_TIMEOUT_MS = 120_000;

export interface WorktreeTaskPublisherPorts {
  /** The "Finish worktree tasks with a draft pull request" setting of this Host. */
  enabled(): Promise<boolean>;
  listWorktrees(request: { workspacePath: string; includeDirtyState: false }): Promise<GitWorktreeListResult>;
  git: GitCommandProvider;
  github: {
    getPullRequest(request: { workspacePath: string }): Promise<GitHubResult<GitHubPullRequest | null>>;
    createPullRequest(request: { workspacePath: string; title: string; body: string; base: string; draft: boolean }): Promise<GitHubResult<GitHubPullRequest>>;
  };
}

export function createWorktreeTaskPublisher(ports: WorktreeTaskPublisherPorts) {
  async function managed(workspacePath: string) {
    try {
      const listed = await ports.listWorktrees({ workspacePath, includeDirtyState: false });
      const entry = listed.worktrees.find((worktree) => worktree.isCurrent && !worktree.isMain);
      return entry?.isManaged && entry.metadata && entry.branch ? { branch: entry.branch, baseRef: entry.metadata.baseRef } : null;
    } catch {
      return null;
    }
  }

  const run = (cwd: string, args: string[], extra?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; trust?: "read" | "user-action" }) =>
    ports.git.run({ cwd, args, trust: extra?.trust ?? "read", timeoutMs: extra?.timeoutMs ?? 30_000, ...(extra?.env ? { env: extra.env } : {}) });

  async function remoteOf(workspacePath: string, branch: string): Promise<string | null> {
    const configured = (await run(workspacePath, ["config", "--get", `branch.${branch}.remote`])).stdout.trim();
    const remotes = (await run(workspacePath, ["remote"])).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    if (configured && remotes.includes(configured)) return configured;
    if (remotes.includes("origin")) return "origin";
    return remotes[0] ?? null;
  }

  /** The pull request base: the worktree's base branch, else the remote's default branch, else main. */
  async function baseBranch(workspacePath: string, remote: string, baseRef: string): Promise<string> {
    const symbolic = await run(workspacePath, ["rev-parse", "--symbolic-full-name", "--end-of-options", baseRef]);
    const full = symbolic.exitCode === 0 ? symbolic.stdout.trim() : "";
    if (full.startsWith("refs/heads/")) return full.slice("refs/heads/".length);
    if (full.startsWith(`refs/remotes/${remote}/`) && !full.endsWith("/HEAD")) return full.slice(`refs/remotes/${remote}/`.length);
    const remoteHead = await run(workspacePath, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
    const name = remoteHead.exitCode === 0 ? remoteHead.stdout.trim() : "";
    return name.startsWith(`${remote}/`) ? name.slice(remote.length + 1) : "main";
  }

  return {
    /** True when the setting is on and this workspace is an Orvlet-managed worktree on a branch. */
    async publishes(workspace: { workspacePath: string; workspaceIdentity?: string }): Promise<boolean> {
      if (workspace.workspaceIdentity?.trim()) return false;
      if (!(await ports.enabled().catch(() => false))) return false;
      return (await managed(workspace.workspacePath)) !== null;
    },
    async publish(
      workspace: { workspacePath: string },
      commit: { commitId: string; subject: string },
    ): Promise<AutoCommitPublishResult> {
      const worktree = await managed(workspace.workspacePath);
      if (!worktree) return { pushed: false, message: "Not an Orvlet worktree any more; nothing was pushed." };
      const remote = await remoteOf(workspace.workspacePath, worktree.branch);
      if (!remote) return { pushed: false, message: "The repository has no remote; the commit stays local." };
      const pushed = await run(workspace.workspacePath, ["push", "--set-upstream", "--", remote, `refs/heads/${worktree.branch}:refs/heads/${worktree.branch}`], {
        trust: "user-action",
        timeoutMs: PUSH_TIMEOUT_MS,
        env: { GIT_TERMINAL_PROMPT: "0" },
      });
      if (pushed.exitCode !== 0 || pushed.timedOut) {
        return {
          pushed: false,
          remote,
          message: `Could not push ${worktree.branch} to ${remote}: ${(pushed.stderr || pushed.stdout).trim().split("\n").slice(-3).join(" ") || (pushed.timedOut ? "timed out" : "git push failed")}`,
        };
      }
      const existing = await ports.github.getPullRequest({ workspacePath: workspace.workspacePath });
      if (existing.ok && existing.value && existing.value.state === "open") {
        return {
          pushed: true,
          remote,
          pullRequest: { number: existing.value.number, url: existing.value.url, created: false },
          message: `Pushed ${worktree.branch}; pull request #${existing.value.number} is already open.`,
        };
      }
      const base = await baseBranch(workspace.workspacePath, remote, worktree.baseRef);
      const created = await ports.github.createPullRequest({
        workspacePath: workspace.workspacePath,
        title: commit.subject,
        body: `Opened as a draft by Orvlet when this worktree task's turn finished.\n\nLatest commit: ${commit.commitId}`,
        base,
        draft: true,
      });
      if (!created.ok) {
        return { pushed: true, remote, message: `Pushed ${worktree.branch}, but the draft pull request was not opened: ${created.error.message}` };
      }
      return {
        pushed: true,
        remote,
        pullRequest: { number: created.value.number, url: created.value.url, created: true },
        message: `Pushed ${worktree.branch} and opened draft pull request #${created.value.number}.`,
      };
    },
  };
}
export type WorktreeTaskPublisher = ReturnType<typeof createWorktreeTaskPublisher>;

/** Publishes one automatic commit of a worktree task; a thrown error becomes a recorded failure. */
export async function publishAutoCommit(
  publisher: Pick<WorktreeTaskPublisher, "publish">,
  workspace: { workspacePath: string },
  commit: { commitId: string; subject: string },
  log: (level: "info" | "warn", message: string, details?: Record<string, unknown>) => void,
): Promise<AutoCommitPublishResult> {
  const published = await publisher.publish(workspace, commit).catch((error: unknown): AutoCommitPublishResult => ({
    pushed: false,
    message: `Publishing failed: ${error instanceof Error ? error.message : String(error)}`,
  }));
  log(published.pushed ? "info" : "warn", "worktree task published", { pushed: published.pushed, pullRequest: published.pullRequest?.number });
  return published;
}
