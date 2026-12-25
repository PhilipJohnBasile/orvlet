// Update from base (specs/worktrees.md, "Update from base"): the Host fetches the base branch and
// merges or rebases it into the checkout's current branch. It never pushes, never resolves,
// continues or aborts a conflicted operation on its own, and refuses instead of guessing.
import { access } from "node:fs/promises";
import type {
  GitAbortBaseSyncResult,
  GitBaseSyncState,
  GitRepositoryRequest,
  GitSyncWithBaseRequest,
  GitSyncWithBaseResult,
} from "@orvlet/shared";
import {
  userInitiatedTrust,
  createGitCommandProvider,
  type GitCommandExecutionResult,
  type GitCommandProvider,
} from "./providers/gitCommandProvider.js";

const LONG_GIT_TIMEOUT_MS = 120_000;
const COMMON_BASE_BRANCHES = ["main", "master", "trunk", "develop"] as const;
/** No prompts and no editors: the action runs without a terminal. */
const NON_INTERACTIVE_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: "true",
  GIT_SEQUENCE_EDITOR: "true",
  GIT_MERGE_AUTOEDIT: "no",
};

export interface GitBaseSyncService {
  getState(request: GitRepositoryRequest): Promise<GitBaseSyncState>;
  sync(request: GitSyncWithBaseRequest): Promise<GitSyncWithBaseResult>;
  abort(request: GitRepositoryRequest): Promise<GitAbortBaseSyncResult>;
}

type Operation = GitBaseSyncState["operationInProgress"];

function describeGitFailure(result: GitCommandExecutionResult): string {
  if (result.timedOut) return "Git did not finish in time.";
  const text = (result.stderr || result.stdout).trim();
  return text.length > 0 ? text.slice(0, 2000) : `Git exited with code ${String(result.exitCode)}.`;
}

/** A base ref the user or UI supplied: not an option, no control characters. */
export function isAcceptableBaseRef(ref: string): boolean {
  const trimmed = ref.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 255 &&
    !trimmed.startsWith("-") &&
    ![...trimmed].some((character) => {
      const code = character.charCodeAt(0);
      return code < 0x20 || code === 0x7f;
    })
  );
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function createGitBaseSyncService(options?: { gitCommandProvider?: GitCommandProvider }): GitBaseSyncService {
  const git = options?.gitCommandProvider ?? createGitCommandProvider();

  async function run(cwd: string, args: string[], timeoutMs?: number): Promise<GitCommandExecutionResult> {
    // Fetch, merge and rebase are the user's actions (specs/git-hardening.md); reads stay at `read`.
    return await git.run({ cwd, args, env: NON_INTERACTIVE_ENV, ...userInitiatedTrust(args), ...(timeoutMs ? { timeoutMs } : {}) });
  }

  async function repoRootOf(workspacePath: string): Promise<string | null> {
    const top = await run(workspacePath, ["rev-parse", "--show-toplevel"]);
    return top.exitCode === 0 ? top.stdout.trim() : null;
  }

  async function currentBranch(repoRoot: string): Promise<string | null> {
    const result = await run(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    return result.exitCode === 0 && result.stdout.trim() ? result.stdout.trim() : null;
  }

  async function refExists(repoRoot: string, fullRef: string): Promise<boolean> {
    const result = await run(repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${fullRef}^{commit}`]);
    return result.exitCode === 0;
  }

  async function listRemotes(repoRoot: string): Promise<string[]> {
    const result = await run(repoRoot, ["remote"]);
    return result.exitCode === 0 ? result.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [];
  }

  async function operationInProgress(repoRoot: string): Promise<Operation> {
    const checks: Array<[NonNullable<Operation>, string]> = [
      ["merge", "MERGE_HEAD"],
      ["rebase", "rebase-merge"],
      ["rebase", "rebase-apply"],
      ["cherry-pick", "CHERRY_PICK_HEAD"],
    ];
    for (const [operation, name] of checks) {
      const result = await run(repoRoot, ["rev-parse", "--path-format=absolute", "--git-path", name]);
      if (result.exitCode !== 0) continue;
      try {
        await access(result.stdout.trim());
        return operation;
      } catch {
        // Not in progress.
      }
    }
    return null;
  }

  async function conflictedPaths(repoRoot: string): Promise<string[]> {
    const result = await run(repoRoot, ["diff", "--name-only", "--diff-filter=U", "-z"]);
    return result.stdout.split("\0").filter(Boolean);
  }

  /** Remote default branches first (the current branch's remote, then origin, then others), then local names. */
  async function baseCandidates(repoRoot: string, branch: string | null): Promise<string[]> {
    const remotes = await listRemotes(repoRoot);
    const upstream = branch ? await run(repoRoot, ["config", "--get", `branch.${branch}.remote`]) : undefined;
    const preferred = upstream?.exitCode === 0 ? upstream.stdout.trim() : "";
    const ordered = [...new Set([preferred, "origin", ...remotes].filter((remote) => remote && remotes.includes(remote)))];
    const candidates: string[] = [];
    for (const remote of ordered) {
      const head = await run(repoRoot, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
      if (head.exitCode === 0 && head.stdout.trim()) candidates.push(head.stdout.trim());
      for (const name of COMMON_BASE_BRANCHES) {
        if (await refExists(repoRoot, `refs/remotes/${remote}/${name}`)) candidates.push(`${remote}/${name}`);
      }
    }
    for (const name of COMMON_BASE_BRANCHES) {
      if (name !== branch && (await refExists(repoRoot, `refs/heads/${name}`))) candidates.push(name);
    }
    return [...new Set(candidates)];
  }

  /** The remote and branch of a remote-tracking base ("origin/main"), or null for a local ref. */
  async function remoteTrackingOf(repoRoot: string, baseRef: string): Promise<{ remote: string; branch: string } | null> {
    const full = await run(repoRoot, ["rev-parse", "--verify", "--quiet", "--symbolic-full-name", "--end-of-options", baseRef]);
    let fullName = full.exitCode === 0 ? full.stdout.trim() : "";
    const remotes = await listRemotes(repoRoot);
    if (!fullName.startsWith("refs/remotes/")) {
      // A remote-tracking ref that was never fetched does not resolve yet: "origin/main" still names it.
      const slash = baseRef.indexOf("/");
      if (slash <= 0 || !remotes.includes(baseRef.slice(0, slash))) return null;
      fullName = `refs/remotes/${baseRef}`;
    }
    const rest = fullName.slice("refs/remotes/".length);
    const remote = remotes
      .filter((candidate) => rest.startsWith(`${candidate}/`))
      .sort((left, right) => right.length - left.length)[0];
    if (!remote) return null;
    const branch = rest.slice(remote.length + 1);
    return branch && branch !== "HEAD" ? { remote, branch } : null;
  }

  async function resolveCommit(repoRoot: string, ref: string): Promise<string | null> {
    const result = await run(repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
    const commit = result.stdout.trim();
    return result.exitCode === 0 && /^[0-9a-f]{40,64}$/u.test(commit) ? commit : null;
  }

  return {
    async getState(request) {
      const repoRoot = await repoRootOf(request.workspacePath);
      if (!repoRoot) {
        return { branch: null, suggestedBaseRef: null, candidates: [], operationInProgress: null, conflictedPaths: [] };
      }
      const branch = await currentBranch(repoRoot);
      const candidates = await baseCandidates(repoRoot, branch);
      const operation = await operationInProgress(repoRoot);
      return {
        branch,
        suggestedBaseRef: candidates[0] ?? null,
        candidates,
        operationInProgress: operation,
        conflictedPaths: operation ? await conflictedPaths(repoRoot) : [],
      };
    },

    async sync(request) {
      const baseRef = request.baseRef.trim();
      const refused = (message: string, extra?: Partial<GitSyncWithBaseResult>): GitSyncWithBaseResult => ({
        status: "refused",
        message,
        baseRef,
        fetched: false,
        incomingCommits: 0,
        conflictedPaths: [],
        ...extra,
      });
      if (!isAcceptableBaseRef(request.baseRef)) return refused(`"${request.baseRef}" is not a valid base branch.`);
      if (request.mode !== "merge" && request.mode !== "rebase") return refused("Choose merge or rebase.");
      const repoRoot = await repoRootOf(request.workspacePath);
      if (!repoRoot) return refused("This folder is not inside a Git repository.");
      // First: a rebase in progress also detaches HEAD.
      const inProgress = await operationInProgress(repoRoot);
      if (inProgress) {
        return refused(`A ${inProgress} is already in progress. Finish or abort it first.`, {
          conflictedPaths: await conflictedPaths(repoRoot),
        });
      }
      const branch = await currentBranch(repoRoot);
      if (!branch) return refused("HEAD is detached. Switch to the task's branch first.");
      const status = await run(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=no"]);
      if (status.exitCode !== 0) return refused("Could not read the checkout's status.", { detail: describeGitFailure(status) });
      if (status.stdout.split("\0").some(Boolean)) {
        return refused("The checkout has uncommitted changes. Commit or stash them before updating from the base.");
      }

      let fetched = false;
      const tracking = await remoteTrackingOf(repoRoot, baseRef);
      if (request.fetch !== false && tracking) {
        const fetch = await run(
          repoRoot,
          ["fetch", "--no-tags", "--end-of-options", tracking.remote, `+refs/heads/${tracking.branch}:refs/remotes/${tracking.remote}/${tracking.branch}`],
          LONG_GIT_TIMEOUT_MS,
        );
        if (fetch.exitCode !== 0 || fetch.timedOut) {
          return refused(`Could not fetch ${tracking.branch} from ${tracking.remote}. Nothing was changed.`, {
            detail: describeGitFailure(fetch),
          });
        }
        fetched = true;
      }

      const baseCommit = await resolveCommit(repoRoot, baseRef);
      if (!baseCommit) return refused(`The base "${baseRef}" does not name a commit.`, { fetched });
      if (baseRef === branch || baseRef === `refs/heads/${branch}`) {
        return refused("Choose a base other than the current branch.", { fetched });
      }
      const count = await run(repoRoot, ["rev-list", "--count", `HEAD..${baseCommit}`]);
      const incomingCommits = Number.parseInt(count.stdout.trim(), 10) || 0;
      if (incomingCommits === 0) {
        return {
          status: "up-to-date",
          message: `${branch} already has every commit of ${baseRef}.`,
          baseRef,
          baseCommit,
          fetched,
          incomingCommits: 0,
          conflictedPaths: [],
        };
      }

      const result =
        request.mode === "merge"
          ? await run(repoRoot, ["merge", "--no-edit", "-m", `Merge ${baseRef} into ${branch}`, baseCommit], LONG_GIT_TIMEOUT_MS)
          : await run(repoRoot, ["rebase", "--no-autostash", baseCommit], LONG_GIT_TIMEOUT_MS);
      if (result.exitCode === 0 && !result.timedOut) {
        return {
          status: "updated",
          message:
            request.mode === "merge"
              ? `Merged ${plural(incomingCommits, "commit")} from ${baseRef} into ${branch}.`
              : `Rebased ${branch} onto ${baseRef} (${plural(incomingCommits, "new commit")} from the base).`,
          baseRef,
          baseCommit,
          fetched,
          incomingCommits,
          conflictedPaths: [],
          operation: request.mode,
        };
      }
      const operation = await operationInProgress(repoRoot);
      if (operation === "merge" || operation === "rebase") {
        // Never resolve, continue or abort on the user's behalf: report and leave it in progress.
        const paths = await conflictedPaths(repoRoot);
        return {
          status: "conflict",
          message:
            paths.length > 0
              ? `The ${operation} stopped with conflicts in ${plural(paths.length, "file")}. Resolve them, or abort.`
              : `The ${operation} stopped. Resolve it, or abort.`,
          baseRef,
          baseCommit,
          fetched,
          incomingCommits,
          conflictedPaths: paths,
          operation,
          detail: describeGitFailure(result),
        };
      }
      return refused(`Git could not ${request.mode} ${baseRef} into ${branch}. Nothing was changed.`, {
        baseCommit,
        fetched,
        incomingCommits,
        detail: describeGitFailure(result),
      });
    },

    async abort(request) {
      const repoRoot = await repoRootOf(request.workspacePath);
      if (!repoRoot) return { aborted: false, operation: null, message: "This folder is not inside a Git repository." };
      const operation = await operationInProgress(repoRoot);
      if (operation !== "merge" && operation !== "rebase") {
        return { aborted: false, operation: null, message: "No merge or rebase is in progress." };
      }
      const result = await run(repoRoot, [operation, "--abort"], LONG_GIT_TIMEOUT_MS);
      return result.exitCode === 0
        ? { aborted: true, operation, message: `Aborted the ${operation}.` }
        : { aborted: false, operation, message: describeGitFailure(result) };
    },
  };
}
