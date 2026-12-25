// Shared helpers keeping PR hover prefetch & optimistic watch/file mutations concise
// across PR UI surfaces (specs/runtime-and-ui-performance.md §4).
import type { IGitService } from "@orvlet/services";
import type {
  GitHubPullRequest,
  PullRequestWatchAutoMerge,
  PullRequestWatchReactions,
  PullRequestWatchView,
} from "@orvlet/shared";
import type { PrefetchedPullRequestBundle } from "@/git-action-menu/pullRequestPrefetchCache.js";

export function createOptimisticPullRequestWatchView(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
  number: number;
  reactions: PullRequestWatchReactions;
  autoMerge: PullRequestWatchAutoMerge;
}): PullRequestWatchView {
  const workspaceKey = params.workspaceIdentity?.trim() || params.workspacePath;
  const now = Date.now();
  return {
    watchId: `optimistic:${workspaceKey}:${params.taskId}:${params.number}`,
    workspaceKey,
    workspacePath: params.workspacePath,
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    repository: { host: "github.com", owner: "", repo: "" },
    taskId: params.taskId,
    number: params.number,
    url: "",
    title: `Pull request #${params.number}`,
    headRefName: "",
    baseRefName: "",
    reactions: params.reactions,
    autoMerge: params.autoMerge,
    reviewCursor: 0,
    createdAt: now,
    updatedAt: now,
    signals: {
      ci: { attempts: 0, exhausted: false, sentSignatures: [] },
      review: { attempts: 0, exhausted: false, sentSignatures: [] },
      conflict: { attempts: 0, exhausted: false, sentSignatures: [] },
    },
    facts: null,
    status: "unknown",
    ownedByThisHost: true,
    leaseHeldElsewhere: false,
  };
}

export async function prefetchPullRequestSummaryBundle(params: {
  gitService: Partial<
    Pick<
      IGitService,
      "getPullRequestByNumber" | "getPullRequestChecks" | "getPullRequestReviewFiles"
    >
  >;
  workspacePath: string;
  workspaceIdentity?: string;
  number: number;
  pullRequest: GitHubPullRequest | null;
  includeReviewFiles?: boolean;
}): Promise<PrefetchedPullRequestBundle> {
  const target = {
    workspacePath: params.workspacePath,
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    number: params.number,
  };
  const [detailsRes, checksRes, filesRes] = await Promise.all([
    typeof params.gitService.getPullRequestByNumber === "function"
      ? params.gitService.getPullRequestByNumber(target)
      : Promise.resolve(null),
    typeof params.gitService.getPullRequestChecks === "function"
      ? params.gitService.getPullRequestChecks(target)
      : Promise.resolve(null),
    params.includeReviewFiles && typeof params.gitService.getPullRequestReviewFiles === "function"
      ? params.gitService.getPullRequestReviewFiles(target)
      : Promise.resolve(null),
  ]);
  return {
    pullRequest: params.pullRequest,
    ...(detailsRes?.ok ? { details: detailsRes.value } : {}),
    ...(checksRes?.ok ? { checks: checksRes.value } : {}),
    ...(filesRes?.ok ? { reviewFiles: filesRes.value } : {}),
    fetchedAt: Date.now(),
  };
}
