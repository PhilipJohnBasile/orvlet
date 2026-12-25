import { useEffect, useState } from "react";
import type { GitHubPullRequest, LinkedPullRequest } from "@orvlet/shared";
import type { TaskFolderEntryView } from "@orvlet/shared/task-folder-view";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";

/** `null` while unknown or when the lookup failed ("Pull request status unavailable"); `[]` for none. */
export type TaskFolderPullRequests = ReadonlyMap<string, readonly LinkedPullRequest[] | null>;

function linked(pr: GitHubPullRequest, now: number): LinkedPullRequest | null {
  const match = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/\d+/u.exec(pr.url);
  if (!match) return null;
  return {
    host: match[1]!, owner: match[2]!, repo: match[3]!, number: pr.number, url: pr.url, title: pr.title,
    headRefName: pr.headRefName, baseRefName: pr.baseRefName, state: pr.state, linkedAt: now, checkedAt: now, origin: "detected",
  };
}

/**
 * Per-member pull requests of a task folder (specs/multi-folder-projects.md, "View"): one lookup per
 * available member checkout through the owning Host's Git service, once per view refresh.
 */
export function useTaskFolderPullRequests(entry: TaskFolderEntryView, scope: {
  workspacePath: string; workspaceIdentity?: string | undefined; workspaceRemoteSessionId?: string | null | undefined;
}): TaskFolderPullRequests {
  const resolution = useWorkspaceServicesResolution(scope.workspacePath, scope.workspaceRemoteSessionId ?? null, scope.workspaceIdentity ?? null);
  const gitService = resolution.services.gitService;
  const [result, setResult] = useState<TaskFolderPullRequests>(new Map());
  useEffect(() => {
    let cancelled = false;
    setResult(new Map());
    if (!resolution.rpcReady || typeof gitService?.getPullRequest !== "function") return undefined;
    void (async () => {
      const next = new Map<string, readonly LinkedPullRequest[] | null>();
      for (const member of entry.manifest.repositories) {
        if (cancelled) return;
        const view = entry.members.find((item) => item.repositoryIdentity === member.repositoryIdentity);
        if (view?.checkout !== "available") { next.set(member.repositoryIdentity, null); continue; }
        try {
          const pr = await gitService.getPullRequest({
            workspacePath: member.worktreePath,
            ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
          });
          const item = pr.ok && pr.value ? linked(pr.value, Date.now()) : null;
          next.set(member.repositoryIdentity, pr.ok ? (item ? [item] : []) : null);
        } catch {
          next.set(member.repositoryIdentity, null);
        }
      }
      if (!cancelled) setResult(next);
    })();
    return () => { cancelled = true; };
    // Every view refresh yields a new entry object, so the lookup runs once per refresh.
  }, [entry, gitService, resolution.rpcReady, resolution.remoteSessionId, scope.workspaceIdentity]);
  return result;
}
