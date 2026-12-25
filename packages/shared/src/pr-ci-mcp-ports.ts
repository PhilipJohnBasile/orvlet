// Shared port interfaces and resolution helpers for the Agent PR, CI, Stack-Merge & Review-Guide
// MCP executor (specs/agent-pr-ci-mcp-tools.md).
import type {
  GitBaseSyncState,
  GitHubCheck,
  GitHubClosePullRequestsOutcome,
  GitHubClosePullRequestsRequest,
  GitHubCommentOnPullRequestRequest,
  GitHubConversationComment,
  GitHubCreatePullRequestRequest,
  GitHubFailedRunLogRequest,
  GitHubListPullRequestsRequest,
  GitHubMergeOptions,
  GitHubMergePullRequestRequest,
  GitHubPullRequest,
  GitHubPullRequestDetails,
  GitHubPullRequestNumberRequest,
  GitHubPullRequestReviewInboxItem,
  GitHubPullRequestReviewInboxRequest,
  GitHubPullRequestReviewThreads,
  GitHubPullRequestStackMergeRequest,
  GitHubPullRequestStackMergeResult,
  GitHubReplyToReviewCommentRequest,
  GitHubReplyToReviewThreadRequest,
  GitHubRequest,
  GitHubRequestPullRequestReviewersRequest,
  GitHubRerunWorkflowRunRequest,
  GitHubResolveReviewThreadRequest,
  GitHubResult,
  GitHubSetPullRequestLabelRequest,
  GitHubStatus,
  GitHubSubmitPullRequestReviewRequest,
  GitHubSubmittedReview,
  GitHubUpdatePullRequestRequest,
  GitPushRequest,
  GitPushResult,
  GitRepositoryRequest,
  GitRepositorySummary,
} from "./git.js";
import type { LinkedPullRequestsView } from "./linked-pull-requests.js";
import { mcpBridgeError, type McpBridgeError } from "./mcp-bridge.js";
import { parsePrTargetReference, type ParsedPrTarget } from "./pr-ci-mcp.js";
import type {
  PullRequestWatchResult,
  PullRequestWatchSetRequest,
  PullRequestWatchTaskRef,
  PullRequestWatchView,
} from "./pull-request-watch.js";
import type {
  ReviewGuideBatchRequest,
  ReviewGuideRequest,
  ReviewGuideRunStartOutcome,
  ReviewGuideRunState,
  ReviewGuideView,
} from "./review-guide.js";

export type PrCiOutcome =
  | { ok: true; result: unknown }
  | { ok: false; error: McpBridgeError };

export interface PrCiLinksGitPort {
  getGitHubStatus(params: GitHubRequest): Promise<GitHubResult<GitHubStatus>>;
  getPullRequest(params: GitHubRequest): Promise<GitHubResult<GitHubPullRequest | null>>;
  getPullRequestByNumber(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubPullRequestDetails>>;
  getReviewGuide(params: ReviewGuideRequest): Promise<ReviewGuideView>;
  getReviewGuideRun(params: ReviewGuideRequest): Promise<ReviewGuideRunState | null>;
  startReviewGuideRuns(params: ReviewGuideBatchRequest): Promise<ReviewGuideRunStartOutcome[]>;
  listLinkedPullRequests(params: { workspacePath: string; workspaceIdentity?: string; taskId: string }): Promise<GitHubResult<LinkedPullRequestsView>>;
  linkPullRequest(params: { workspacePath: string; workspaceIdentity?: string; taskId: string; reference: string }): Promise<GitHubResult<LinkedPullRequestsView>>;
  unlinkPullRequest(params: { workspacePath: string; workspaceIdentity?: string; taskId: string; key: string }): Promise<GitHubResult<LinkedPullRequestsView>>;
}

export interface PrCiGitPort extends PrCiLinksGitPort {
  getRepositorySummary(params: GitRepositoryRequest): Promise<GitRepositorySummary>;
  getBaseSyncState?(params: GitRepositoryRequest): Promise<GitBaseSyncState>;
  push(params: GitPushRequest): Promise<GitPushResult>;
  listPullRequests(params: GitHubListPullRequestsRequest): Promise<GitHubResult<GitHubPullRequest[]>>;
  listPullRequestReviewInbox(params: GitHubPullRequestReviewInboxRequest): Promise<GitHubResult<GitHubPullRequestReviewInboxItem[]>>;
  createPullRequest(params: GitHubCreatePullRequestRequest): Promise<GitHubResult<GitHubPullRequest>>;
  updatePullRequest(params: GitHubUpdatePullRequestRequest): Promise<GitHubResult<{ number: number; title: string; body: string }>>;
  requestPullRequestReviewers(params: GitHubRequestPullRequestReviewersRequest): Promise<GitHubResult<{ number: number; reviewers: string[] }>>;
  setPullRequestLabel(params: GitHubSetPullRequestLabelRequest): Promise<GitHubResult<{ number: number; labels: string[] }>>;
  markPullRequestReady(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ number: number }>>;
  markPullRequestDraft(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ number: number }>>;
  reopenPullRequest(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ number: number }>>;
  closePullRequests(params: GitHubClosePullRequestsRequest): Promise<GitHubResult<GitHubClosePullRequestsOutcome[]>>;
  commentOnPullRequest(params: GitHubCommentOnPullRequestRequest): Promise<GitHubResult<{ id: number }>>;
  replyToReviewThread(params: GitHubReplyToReviewThreadRequest): Promise<GitHubResult<{ id: string }>>;
  replyToReviewComment(params: GitHubReplyToReviewCommentRequest): Promise<GitHubResult<{ id: number }>>;
  setReviewThreadResolved(params: GitHubResolveReviewThreadRequest): Promise<GitHubResult<{ threadId: string; resolved: boolean }>>;
  submitPullRequestReview(params: GitHubSubmitPullRequestReviewRequest): Promise<GitHubResult<GitHubSubmittedReview>>;
  getMergeOptions(params: GitHubRequest): Promise<GitHubResult<GitHubMergeOptions>>;
  mergePullRequest(params: GitHubMergePullRequestRequest): Promise<GitHubResult<{ number: number; removedCredits?: string[] }>>;
  enablePullRequestAutoMerge(params: GitHubMergePullRequestRequest): Promise<GitHubResult<{ number: number }>>;
  mergePullRequestStack(params: GitHubPullRequestStackMergeRequest): Promise<GitHubResult<GitHubPullRequestStackMergeResult>>;
  getPullRequestChecks(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubCheck[]>>;
  getReviewThreads(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubPullRequestReviewThreads>>;
  getPullRequestConversationComments(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubConversationComment[]>>;
  getPullRequestDiff(params: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ text: string; truncated: boolean }>>;
  getFailedWorkflowRunLog(params: GitHubFailedRunLogRequest): Promise<GitHubResult<string>>;
  rerunWorkflowRun(params: GitHubRerunWorkflowRunRequest): Promise<GitHubResult<{ runId: string }>>;
}

export interface PrCiWatchPort {
  getWatch(ref: PullRequestWatchTaskRef): Promise<PullRequestWatchView | null>;
  setWatch(request: PullRequestWatchSetRequest): Promise<PullRequestWatchResult<PullRequestWatchView>>;
  removeWatch(params: { watchId: string }): Promise<void>;
}

export interface PrCiLinksPorts {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId?: string;
  isSubagentTask?: boolean;
  git: PrCiLinksGitPort;
  watch?: PrCiWatchPort | null;
}

export interface PrCiMcpPorts extends PrCiLinksPorts {
  git: PrCiGitPort;
}

export const prCiOk = (result: unknown): PrCiOutcome => ({ ok: true, result });
export const prCiErr = (code: McpBridgeError["code"], message: string): PrCiOutcome => ({
  ok: false,
  error: mcpBridgeError(code, message),
});

export function prCiScopeOf(ports: Pick<PrCiLinksPorts, "workspacePath" | "workspaceIdentity">) {
  return {
    workspacePath: ports.workspacePath,
    ...(ports.workspaceIdentity ? { workspaceIdentity: ports.workspaceIdentity } : {}),
  };
}

export function mapGitHubErrorCode(code: string): McpBridgeError["code"] {
  if (code === "not-found") return "not_found";
  if (code === "head-moved") return "refused";
  if (code === "auth" || code === "gh-not-installed" || code === "no-remote" || code === "rate-limited") {
    return "unavailable";
  }
  return "refused";
}

export function prIdentity(repo: { host: string; owner: string; repo: string }, number: number, url?: string) {
  const host = repo.host.toLowerCase();
  const repository = `${repo.owner}/${repo.repo}`;
  return { host, repository, number, url: url || `https://${host}/${repository}/pull/${number}` };
}

export async function resolveDefaultRepo(ports: PrCiLinksPorts) {
  const status = await ports.git.getGitHubStatus(prCiScopeOf(ports));
  if (!status.ok) return { ok: false as const, error: prCiErr(mapGitHubErrorCode(status.error.code), status.error.message) };
  return { ok: true as const, repository: status.value.repository };
}

export async function resolveProjectPr(
  ports: PrCiLinksPorts,
  requestedNumber: number | undefined,
  requestedRepository: string | undefined,
): Promise<
  | { ok: true; repo: NonNullable<GitHubStatus["repository"]>; number: number }
  | { ok: false; outcome: PrCiOutcome }
> {
  const scope = prCiScopeOf(ports);
  const status = await ports.git.getGitHubStatus(scope);
  if (!status.ok) return { ok: false, outcome: prCiErr(mapGitHubErrorCode(status.error.code), status.error.message) };
  const repo = status.value.repository;
  if (!repo) return { ok: false, outcome: prCiErr("unavailable", "This project has no GitHub remote.") };
  if (requestedRepository && requestedRepository.trim().toLowerCase() !== `${repo.owner}/${repo.repo}`.toLowerCase()) {
    return {
      ok: false,
      outcome: prCiErr(
        "not_found",
        `Repository "${requestedRepository}" does not match this project's repository (${repo.owner}/${repo.repo}).`,
      ),
    };
  }
  if (requestedNumber !== undefined) return { ok: true, repo, number: requestedNumber };
  const branchPr = await ports.git.getPullRequest(scope);
  if (!branchPr.ok) return { ok: false, outcome: prCiErr(mapGitHubErrorCode(branchPr.error.code), branchPr.error.message) };
  if (!branchPr.value) {
    return {
      ok: false,
      outcome: prCiErr("not_found", "This branch has no open pull request. Pass number, or open one with pull_request_create."),
    };
  }
  return { ok: true, repo, number: branchPr.value.number };
}

export async function resolvePrTarget(
  ports: PrCiLinksPorts,
  input: { url?: string; repository?: string; number?: number; host?: string },
  allowBranchFallback = false,
): Promise<{ ok: true; value: ParsedPrTarget; defaultRepo: GitHubStatus["repository"] } | { ok: false; outcome: PrCiOutcome }> {
  const statusRes = await resolveDefaultRepo(ports);
  if (!statusRes.ok) return { ok: false, outcome: statusRes.error };
  const defaultRepo = statusRes.repository;
  let number = input.number;
  if (input.url === undefined && number === undefined && allowBranchFallback) {
    const branchPr = await ports.git.getPullRequest(prCiScopeOf(ports));
    if (!branchPr.ok) {
      return { ok: false, outcome: prCiErr(mapGitHubErrorCode(branchPr.error.code), branchPr.error.message) };
    }
    if (!branchPr.value) {
      return { ok: false, outcome: prCiErr("not_found", "This branch has no open pull request. Pass url or number.") };
    }
    number = branchPr.value.number;
  }
  const parsed = parsePrTargetReference({ ...input, ...(number !== undefined ? { number } : {}) }, defaultRepo);
  if (!parsed.ok) return { ok: false, outcome: prCiErr("invalid_params", parsed.message) };
  return { ok: true, value: parsed.value, defaultRepo };
}

export function sameRepo(a: ParsedPrTarget, b: NonNullable<GitHubStatus["repository"]>): boolean {
  return (
    a.host.toLowerCase() === b.host.toLowerCase() &&
    a.owner.toLowerCase() === b.owner.toLowerCase() &&
    a.repo.toLowerCase() === b.repo.toLowerCase()
  );
}

export function selectPrChecks(checks: readonly GitHubCheck[], checkName?: string): GitHubCheck[] {
  if (!checkName) return checks.filter((check) => check.state === "fail" || check.state === "cancel");
  const needle = checkName.trim().toLowerCase();
  return checks.filter((check) => {
    const combined = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
    return check.name.toLowerCase() === needle || combined.toLowerCase() === needle;
  });
}
