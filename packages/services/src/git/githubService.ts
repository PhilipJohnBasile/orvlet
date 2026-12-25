/* oxlint-disable eslint(max-lines) -- One Host-owned GitHub adapter with two transports (gh CLI and saved token); both must share one error model. */
import { checkoutRefusal, type SharedCheckoutGuard } from "./sharedCheckoutGuard.js";
import { GitHubReadCache } from "./githubReadCache.js";
import { forgeReferenceRequestSchema, forgeReferenceSuggestionsSchema, type ForgeReferenceRequest, type ForgeReferenceSuggestion, type ForgeHostStatus } from "@orvlet/shared";
import { mapReferenceResults } from "./forge/referenceResults.js";
import { withoutForgeCredentialOverrides } from "./forge/forgeCredentialEnvironment.js";
import { isAbsolute } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  parseGitHubItemUrl,
  type GitHubRemoteItem,
  type GitHubRemoteItemComment,
} from "@orvlet/shared/github-remote-item";
import { GIT_REPOSITORY_TRUST_REQUIRED } from "@orvlet/shared/node/hardened-git";
import { spawn } from "node:child_process";
import type {
  GitHubCheck,
  GitHubCheckState,
  GitHubBranchPullRequestEntry,
  GitHubBranchPullRequestOutcome,
  GitHubBranchPullRequestsRequest,
  GitHubCreatePullRequestRequest,
  GitHubUpdatePullRequestRequest,
  GitHubRequestPullRequestReviewersRequest,
  GitHubError,
  GitHubErrorCode,
  GitHubFailedRunLogRequest,
  GitHubListPullRequestsRequest,
  GitHubPullRequestReviewInboxRequest,
  GitHubPullRequestReviewInboxItem,
  GitHubPullRequestReviewFilesRequest,
  GitHubSetPullRequestFileViewedRequest,
  GitHubPullRequestReviewFile,
  GitHubAuthProbe,
  GitHubDeleteRemoteBranchRequest,
  GitHubReadLinkedPullRequestRequest,
  GitHubLinkedPullRequestFacts,
  GitHubReplyToReviewCommentRequest,
  GitHubLabelCandidatesRequest,
  GitHubLabelCandidate,
  GitHubSetPullRequestLabelRequest,
  GitHubReactToCommentRequest,
  GitHubReactionContent,
  GitHubResolveReviewThreadRequest,
  GitHubToggleDescriptionCheckboxRequest,
  GitHubClosePullRequestsRequest,
  GitHubClosePullRequestsOutcome,
  GitHubWaitingWorkflowRun,
  GitHubWorkflowRunApprovalRequest,
  GitHubRetargetPullRequestRequest,
  GitHubMergeOptions,
  GitHubMergePullRequestRequest,
  GitHubMergeMessagePreview,
  GitHubMergeMessagePreviewResult,
  GitHubRevertPullRequestResult,
  GitHubPullRequest,
  GitHubPullRequestDetails,
  GitHubReview,
  GitHubPullRequestNumberRequest,
  GitHubRepositoryRef,
  GitHubRequest,
  GitHubResult,
  GitHubReviewComment,
  GitHubConversationComment,
  GitHubCommentOnPullRequestRequest,
  GitHubReplyToReviewThreadRequest,
  GitHubRerunWorkflowRunRequest,
  GitHubPullRequestReviewThreads,
  GitHubReviewThread,
  GitHubSaveTokenRequest,
  GitHubStatus,
  GitHubSubmitPullRequestReviewRequest,
  GitHubPullRequestReviewDiffRequest,
  GitHubPullRequestReviewDiff,
  GitHubSubmittedReview,
  GitHubTokenRequest,
} from "@orvlet/shared";
import { composeMergeCommitMessage, messageWithoutAgentCredits } from "@orvlet/shared";
import { GITHUB_REACTION_CONTENTS, setDescriptionCheckbox, GITHUB_PULL_REQUEST_BODY_MAX_LENGTH, GITHUB_PULL_REQUEST_REVIEWERS_MAX_COUNT, GITHUB_PULL_REQUEST_TITLE_MAX_LENGTH, GITHUB_REVIEW_BODY_MAX_LENGTH, GITHUB_REVIEW_DIFF_MAX_FILES, GITHUB_REVIEW_DIFF_MAX_PATCH_BYTES, isGitHubReviewerEntry, splitGitHubReviewers, gitHubReviewPathSchema, gitHubReviewInlineCommentsSchema, gitHubPullRequestReviewDiffSchema } from "@orvlet/shared";
import {
  createGitCommandProvider,
  prepareGuardedGit,
  type GitCommandProvider,
} from "./providers/gitCommandProvider.js";

/** Spec: specs/github.md */

const GH_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 20_000;
const GH_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const GH_PR_DIFF_MAX_BYTES = 2 * 1024 * 1024;
const TOKEN_KEY_PREFIX = "github:token:";
const PR_JSON_FIELDS =
  "number,title,body,state,isDraft,url,baseRefName,headRefName,headRefOid,author,reviewDecision,mergeable,updatedAt,reviewRequests,labels";
const PR_DETAIL_JSON_FIELDS = `${PR_JSON_FIELDS},baseRefOid,mergeStateStatus`;
/** How long the sign-in probe waits before reporting "unknown". */
export const AUTH_PROBE_TIMEOUT_MS = 8_000;
const REVIEW_EVENTS = new Set(["APPROVE", "COMMENT", "REQUEST_CHANGES"]);
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40,64}$/;
/** Upper bound for a failed-run log read from `gh run view --log-failed`. */
const FAILED_LOG_MAX_BYTES = 8 * 1024 * 1024;
const CHECK_JSON_FIELDS = "name,state,bucket,link,workflow,startedAt,completedAt,description";

const REVIEW_INBOX_QUERY = `
query OrvletReviewInbox($search: String!) {
  search(query: $search, type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        number title state isDraft url baseRefName headRefName headRefOid
        author { login } reviewDecision mergeable updatedAt
        headRepository { nameWithOwner }
      }
    }
  }
}`;

// Row 1714 (specs/review-feedback-memory.md): review threads with their resolution and comments.
const REVIEW_THREADS_QUERY = `
query OrvletPullRequestReviewThreads($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      title
      headRefOid
      reviewThreads(first: 100) {
        totalCount
        nodes {
          id
          isResolved
          isOutdated
          resolvedBy { login }
          path
          line
          originalLine
          comments(first: 20) {
            totalCount
            nodes { databaseId author { login } body url createdAt originalCommit { oid } }
          }
        }
      }
    }
  }
}`;

const REVIEW_FILES_QUERY = `
query OrvletPullRequestReviewFiles($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      files(first: 100, after: $after) {
        nodes { path viewerViewedState }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

const PULL_REQUEST_ID_QUERY = `
query OrvletPullRequestId($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`;
const MARK_FILE_VIEWED_MUTATION = `
mutation OrvletMarkFileViewed($pullRequestId: ID!, $path: String!) {
  markFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) { pullRequest { id } }
}`;
const UNMARK_FILE_VIEWED_MUTATION = `
mutation OrvletUnmarkFileViewed($pullRequestId: ID!, $path: String!) {
  unmarkFileAsViewed(input: { pullRequestId: $pullRequestId, path: $path }) { pullRequest { id } }
}`;

export interface GitHubCredentialStore {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface GitHubServiceOptions {
  sharedCheckoutGuard?: SharedCheckoutGuard;
  gitCommandProvider?: GitCommandProvider;
  credentialStore?: GitHubCredentialStore;
  fetch?: typeof fetch;
  /** Environment used to find and run `gh`; defaults to `process.env`. */
  env?: () => NodeJS.ProcessEnv;
  ghCommand?: string;
  /** Host-only process port for synthetic acceptance; no shell. */
  run?: typeof runProcess;
}

/** Host-only policy projection consumed by the canonical GitHub owner. */
export interface GitHubAuthSelection {
  status: Pick<ForgeHostStatus, "method" | "account">;
  token: string | null;
  selectedAccount?: string;
}

export interface GitHubService {
  /** Host composition only. Secrets remain inside the canonical owner. */
  authentication?: {
    readToken(host: string): Promise<string | null>;
    bindPolicy(resolve: (host: string) => Promise<GitHubAuthSelection>): void;
    policyBound(): boolean;
  };
  referenceSuggestions(request: ForgeReferenceRequest): Promise<GitHubResult<ForgeReferenceSuggestion[]>>;
  getStatus(request: GitHubRequest): Promise<GitHubResult<GitHubStatus>>;
  getPullRequest(request: GitHubRequest): Promise<GitHubResult<GitHubPullRequest | null>>;
  /** Up to 100 pull requests of the repository, most recently updated first (specs/github.md). */
  listPullRequests(request: GitHubListPullRequestsRequest): Promise<GitHubResult<GitHubPullRequest[]>>;
  /** Viewer-scoped open PRs for the review inbox (specs/github-review-inbox.md). */
  listPullRequestReviewInbox(
    request: GitHubPullRequestReviewInboxRequest,
  ): Promise<GitHubResult<GitHubPullRequestReviewInboxItem[]>>;
  /** Per-file viewer review state for one PR; called on explicit expansion only. */
  getPullRequestReviewFiles(
    request: GitHubPullRequestReviewFilesRequest,
  ): Promise<GitHubResult<GitHubPullRequestReviewFile[]>>;
  /** Marks or unmarks one file as viewed (GraphQL mutation); an explicit user action. */
  setPullRequestFileViewed(
    request: GitHubSetPullRequestFileViewedRequest,
  ): Promise<GitHubResult<GitHubPullRequestReviewFile>>;
  createPullRequest(request: GitHubCreatePullRequestRequest): Promise<GitHubResult<GitHubPullRequest>>;
  /** Edits the title and description the user confirmed in the edit dialog (row 3043). */
  updatePullRequest(request: GitHubUpdatePullRequestRequest): Promise<GitHubResult<{ number: number; title: string; body: string }>>;
  /** Requests reviewers the user picked in the pull request view (row 3045); never removes one. */
  requestPullRequestReviewers(request: GitHubRequestPullRequestReviewersRequest): Promise<GitHubResult<{ number: number; reviewers: string[] }>>;
  /**
   * Opens one pull request per entry with `head` and `base` (a branch stack), or moves an existing
   * open pull request of that head onto the entry's base. Idempotent: running it again changes nothing
   * when each open pull request already has the stack's base.
   */
  createPullRequestsForBranches(
    request: GitHubBranchPullRequestsRequest,
  ): Promise<GitHubResult<GitHubBranchPullRequestOutcome[]>>;
  getChecks(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubCheck[]>>;
  getReviewComments(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubReviewComment[]>>;
  /** Ids of the plain conversation comments on a pull request (the issue comments, not review comments); row 3075. */
  getConversationCommentIds(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<number[]>>;
  /** Plain conversation (issue) comments on a pull request (specs/agent-pr-ci-mcp-tools.md). */
  getConversationComments(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubConversationComment[]>>;
  /** Posts a plain conversation comment on a pull request (specs/agent-pr-ci-mcp-tools.md). */
  commentOnPullRequest(request: GitHubCommentOnPullRequestRequest): Promise<GitHubResult<{ id: number }>>;
  /** Posts a reply inside a GraphQL review thread (specs/agent-pr-ci-mcp-tools.md). */
  replyToReviewThread(request: GitHubReplyToReviewThreadRequest): Promise<GitHubResult<{ id: string }>>;
  /** Review threads with their resolution (GraphQL); read only on the user's explicit request (row 1714). */
  getReviewThreads(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubPullRequestReviewThreads>>;
  /** Bounded unified diff of a pull request, read only after the user has watched it. */
  getPullRequestDiff(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ text: string; truncated: boolean }>>;
  /** Reads a pull request or issue by URL without a clone: description, discussion and (pull requests) the diff. */
  viewRemoteItem(request: { url: string }): Promise<GitHubResult<GitHubRemoteItem>>;
  /** Pull request by number with head/base commits and merge state (specs/pull-request-watch.md). */
  getPullRequestDetails(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubPullRequestDetails>>;
  /** Submitted reviews of a pull request (specs/automation-triggers.md). */
  getReviews(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubReview[]>>;
  /** `gh run view <runId> --log-failed`; GitHub CLI only. */
  getFailedRunLog(request: GitHubFailedRunLogRequest): Promise<GitHubResult<string>>;
  /** Re-runs a GitHub Actions workflow run (failed jobs by default); specs/agent-pr-ci-mcp-tools.md. */
  rerunWorkflowRun(request: GitHubRerunWorkflowRunRequest): Promise<GitHubResult<{ runId: string }>>;
  /** Merges after a per-merge user confirmation; refused by GitHub when the head moved. */
  mergePullRequest(request: GitHubMergePullRequestRequest): Promise<GitHubResult<{ number: number; removedCredits?: string[] }>>;
  /** Enables GitHub auto-merge pinned to the confirmed head commit (specs/agent-pr-ci-mcp-tools.md). */
  enablePullRequestAutoMerge(request: GitHubMergePullRequestRequest): Promise<GitHubResult<{ number: number }>>;
  disablePullRequestAutoMerge(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ number: number }>>;
  /** What "Remove agent credits" would change in the merge message, before the user confirms (row 3050). */
  previewMergeMessage(request: GitHubMergeMessagePreview): Promise<GitHubResult<GitHubMergeMessagePreviewResult>>;
  /** Opens a reverting pull request for a merged pull request through GitHub (row 3044); GitHub only, no retry. */
  revertPullRequest(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubRevertPullRequestResult>>;
  /**
   * A merged pull request of `branch` into the repository's default branch whose head is exactly `headSha`,
   * or null (row 3053). A squash or rebase merge counts only through this proof.
   */
  findMergedPullRequestForBranch(request: GitHubRequest & { branch: string; headSha: string }): Promise<GitHubResult<{ number: number; base: string } | null>>;
  /** Reads one pull request by repository on the project's host, for the linked pull requests panel (row 3048). */
  readLinkedPullRequest(request: GitHubReadLinkedPullRequestRequest): Promise<GitHubResult<GitHubLinkedPullRequestFacts>>;
  /**
   * Creates a private repository on the signed-in account with `gh repo create --private` (row 3038). A write on
   * the person's hosting account: the caller has the person's explicit confirmation. GitHub CLI only; nothing is
   * pushed here. Returns the repository's web address.
   */
  createPrivateRepository(request: { workspacePath: string; name: string; description?: string; host?: string }): Promise<GitHubResult<{ url: string }>>;
  /** Moves a pull request onto another base branch on GitHub (row 3049); the local checkout is never touched. */
  retargetPullRequestBase(request: GitHubRetargetPullRequestRequest): Promise<GitHubResult<{ number: number; base: string }>>;
  /** Rebases a pull request's head branch on its base through GitHub's update-branch API (row 3049); no local checkout. */
  rebasePullRequestBranch(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ number: number }>>;
  /** Posts one reply in a review comment's thread after the user confirmed it (specs/review-verdicts.md). */
  replyToReviewComment(request: GitHubReplyToReviewCommentRequest): Promise<GitHubResult<{ id: number }>>;
  /** Row 3184: repository labels matching the user's search text. */
  searchLabels(request: GitHubLabelCandidatesRequest): Promise<GitHubResult<GitHubLabelCandidate[]>>;
  /** Row 3184: adds or removes one label the user chose; returns the labels now on the pull request. */
  setPullRequestLabel(request: GitHubSetPullRequestLabelRequest): Promise<GitHubResult<{ number: number; labels: string[] }>>;
  /** Row 3184: one reaction on a review comment. */
  reactToReviewComment(request: GitHubReactToCommentRequest): Promise<GitHubResult<{ commentId: number; content: GitHubReactionContent }>>;
  /** Row 3184: resolves or reopens a review thread. */
  setReviewThreadResolved(request: GitHubResolveReviewThreadRequest): Promise<GitHubResult<{ threadId: string; resolved: boolean }>>;
  /** Row 3184: ticks or clears one description checkbox against the description the user saw. */
  toggleDescriptionCheckbox(request: GitHubToggleDescriptionCheckboxRequest): Promise<GitHubResult<{ number: number; body: string }>>;
  /** Row 3184: closes the chosen pull requests one by one; each outcome carries the host's own error. */
  closePullRequests(request: GitHubClosePullRequestsRequest): Promise<GitHubResult<GitHubClosePullRequestsOutcome[]>>;
  /** Row 3184: fork workflow runs waiting for approval on this pull request's head. */
  listWaitingWorkflowRuns(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubWaitingWorkflowRun[]>>;
  approveWorkflowRun(request: GitHubWorkflowRunApprovalRequest): Promise<GitHubResult<{ runId: number }>>;
  /** `gh auth status` with an 8 second wait: no answer in time is `unknown`, never "signed out" (specs/git-auth-problem-dialog.md). */
  probeAuth(request: GitHubRequest): Promise<GitHubResult<GitHubAuthProbe>>;
  /** `gh pr ready`; GitHub CLI only. */
  markPullRequestReady(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ number: number }>>;
  /** Converts an open pull request back to draft (specs/agent-pr-ci-mcp-tools.md). */
  markPullRequestDraft(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ number: number }>>;
  reopenPullRequest(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<{ number: number }>>;
  /** Deletes the branch on the repository after the user confirmed; never a force-push. */
  deleteRemoteBranch(request: GitHubDeleteRemoteBranchRequest): Promise<GitHubResult<{ branch: string }>>;
  /** The merge methods the repository allows. */
  getMergeOptions(request: GitHubRequest): Promise<GitHubResult<GitHubMergeOptions>>;
  getPullRequestReviewDiff(request: GitHubPullRequestReviewDiffRequest): Promise<GitHubResult<GitHubPullRequestReviewDiff>>;
  /** Posts a review for the confirmed head commit; refused with `head-moved` when the head changed. */
  submitReview(request: GitHubSubmitPullRequestReviewRequest): Promise<GitHubResult<GitHubSubmittedReview>>;
  saveToken(request: GitHubSaveTokenRequest): Promise<GitHubResult<{ host: string }>>;
  clearToken(request: GitHubTokenRequest): Promise<GitHubResult<{ host: string }>>;
  /**
   * Resolves a pull request reference of the project's repository and reads what a checkout needs
   * (specs/github.md, "Checking out a pull request"). GitHub CLI only.
   */
  viewPullRequestForCheckout(
    request: GitHubRequest & { pullRequest: string },
  ): Promise<GitHubResult<PullRequestCheckoutInfo>>;
  /**
   * The Git route's read of a pull request (specs/github.md, "Without GitHub CLI"): the REST API with
   * the host's saved token, or without any authentication, which GitHub answers for public
   * repositories only. Used by the checkout when `gh` is missing or not signed in.
   */
  viewPullRequestForGitCheckout(
    request: GitHubRequest & { pullRequest: string },
  ): Promise<GitHubResult<PullRequestCheckoutInfo>>;
  /** `gh pr checkout <n> --detach` inside `worktreePath`; returns the checked-out commit. Never pushes. */
  checkoutPullRequestHead(request: {
    worktreePath: string;
    repository: GitHubRepositoryRef;
    number: number;
    /** A review guide's temporary checkout (row 3047): the environment of a hardened read, and the repository's hooks are off. */
    ignoreHooks?: boolean;
  }): Promise<GitHubResult<{ headSha: string }>>;
}

export interface PullRequestCheckoutInfo {
  repository: GitHubRepositoryRef;
  number: number;
  title: string;
  body: string;
  url: string;
  state: GitHubPullRequest["state"];
  author: string | null;
  headRefName: string;
  headRefOid: string | null;
  baseRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  files: Array<{ path: string; additions: number; deletions: number }>;
}

const CHECKOUT_JSON_FIELDS =
  "number,title,body,url,state,author,headRefName,headRefOid,baseRefName,isCrossRepository,additions,deletions,changedFiles,files";

/**
 * Parses `12`, `#12` or `https://<host>/<owner>/<repo>/pull/12` for the project's repository.
 * A URL of another repository is refused with a plain-English message.
 */
export function parsePullRequestReference(
  input: string,
  repository: GitHubRepositoryRef,
): { ok: true; number: number } | { ok: false; message: string } {
  const trimmed = input.trim();
  const plain = /^#?(\d{1,9})$/u.exec(trimmed);
  if (plain) {
    const number = Number.parseInt(plain[1]!, 10);
    return number > 0 ? { ok: true, number } : { ok: false, message: "Enter a pull request number or URL." };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, message: "Enter a pull request number (such as 12) or its URL." };
  }
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d{1,9})(?:\/.*)?$/u.exec(url.pathname);
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !match) {
    return { ok: false, message: "This URL is not a pull request URL (…/owner/repo/pull/12)." };
  }
  const [owner, repo, digits] = [match[1]!, match[2]!.replace(/\.git$/u, ""), match[3]!];
  const same =
    url.hostname.toLowerCase() === repository.host.toLowerCase() &&
    owner.toLowerCase() === repository.owner.toLowerCase() &&
    repo.toLowerCase() === repository.repo.toLowerCase();
  if (!same) {
    return {
      ok: false,
      message: `This pull request belongs to ${owner}/${repo}, not to this project's repository (${repository.owner}/${repository.repo}).`,
    };
  }
  return { ok: true, number: Number.parseInt(digits, 10) };
}

function numberOrZero(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : 0;
}

class GitHubFailure extends Error {
  constructor(readonly error: GitHubError) {
    super(error.message);
  }
}

function fail(code: GitHubErrorCode, message: string, resetAt?: string): never {
  throw new GitHubFailure({ code, message, ...(resetAt ? { resetAt } : {}) });
}

/** Removes anything that looks like a GitHub token from text shown to the user. */
export function redactGitHubSecrets(text: string): string {
  return text
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, "[redacted]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redacted]")
    .replace(/(authorization:\s*(?:bearer|token)\s+)\S+/gi, "$1[redacted]");
}

/** Parses https, ssh and scp-style remotes into host/owner/repo. */
export function parseGitHubRemoteUrl(
  url: string,
  remoteName = "origin",
): GitHubRepositoryRef | null {
  const trimmed = url.trim();
  let host: string | null = null;
  let path: string | null = null;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(trimmed);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;
      host = parsed.hostname;
      path = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
  } else if (scp) {
    host = scp[1] ?? null;
    path = scp[2] ?? null;
  }
  if (!host || !path) return null;
  const segments = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (segments.length !== 2) return null;
  const [owner, repo] = segments;
  const valid = /^[A-Za-z0-9_.-]+$/;
  if (!owner || !repo || !valid.test(owner) || !valid.test(repo)) return null;
  const normalizedHost = host.toLowerCase() === "ssh.github.com" ? "github.com" : host.toLowerCase();
  return {
    host: normalizedHost,
    owner,
    repo,
    remoteName,
    isEnterprise: normalizedHost !== "github.com",
  };
}

export function gitHubApiBase(host: string): string {
  return host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;
}

function tokenKey(host: string): string {
  return `${TOKEN_KEY_PREFIX}${host.toLowerCase()}`;
}

function parseSafeRetryAfter(value: string | null, nowMs = Date.now()): { valid: boolean; resetAt?: string } {
  if (value === null) return { valid: false };
  const normalized = value.trim();
  if (/^\d+$/u.test(normalized)) {
    const seconds = Number(normalized);
    if (!Number.isSafeInteger(seconds)) return { valid: false };
    const date = new Date(nowMs + seconds * 1_000);
    return { valid: true, ...(Number.isNaN(date.getTime()) ? {} : { resetAt: date.toISOString() }) };
  }
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(normalized)) {
    return { valid: false };
  }
  const timestamp = Date.parse(normalized);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toUTCString() !== normalized) return { valid: false };
  return { valid: true, resetAt: new Date(timestamp).toISOString() };
}

function parseGitHubResetAt(value: string | null): string | undefined {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  const date = new Date(seconds * 1_000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Classifies a failed `gh` invocation into the shared error model. */
export function classifyGhFailure(stderr: string, exitCode: number | null): GitHubError {
  const text = redactGitHubSecrets(stderr.trim());
  const lower = text.toLowerCase();
  if (lower.includes("rate limit") || lower.includes("http 429")) {
    return { code: "rate-limited", message: "GitHub rate limit reached. Try again later." };
  }
  if (
    exitCode === 4 ||
    lower.includes("gh auth login") ||
    lower.includes("not logged in") ||
    lower.includes("authentication") ||
    lower.includes("http 401") ||
    lower.includes("bad credentials")
  ) {
    return { code: "auth", message: "GitHub CLI is not signed in for this host. Run `gh auth login`, or add a token." };
  }
  if (lower.includes("no pull requests found") || lower.includes("http 404") || lower.includes("could not resolve to")) {
    return { code: "not-found", message: text || "Not found on GitHub." };
  }
  if (
    lower.includes("error connecting to") ||
    lower.includes("dial tcp") ||
    lower.includes("could not resolve host") ||
    lower.includes("no such host") ||
    lower.includes("timeout")
  ) {
    return { code: "network", message: "Could not reach GitHub. Check your network connection." };
  }
  return { code: "failed", message: text || `GitHub CLI exited with code ${String(exitCode)}.` };
}

function toPrState(state: unknown, mergedAt?: unknown): GitHubPullRequest["state"] {
  const value = String(state ?? "").toLowerCase();
  if (value === "merged" || (value === "closed" && mergedAt)) return "merged";
  return value === "closed" ? "closed" : "open";
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** gh `reviewRequests`: users carry `login`; teams carry `slug` and their organization (row 3045). */
function mapGhReviewRequests(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const entries: string[] = [];
  for (const value of raw) {
    if (!isRecord(value)) continue;
    const login = stringOrNull(value.login);
    if (login) {
      entries.push(login);
      continue;
    }
    const slug = stringOrNull(value.slug);
    if (!slug) continue;
    const organization = isRecord(value.organization) ? stringOrNull(value.organization.login) : null;
    entries.push(organization ? `${organization}/${slug}` : slug);
  }
  return entries;
}

function mapGhPullRequest(raw: Record<string, unknown>): GitHubPullRequest {
  const author = raw.author as { login?: unknown } | null | undefined;
  return {
    number: Number(raw.number),
    title: String(raw.title ?? ""),
    state: toPrState(raw.state),
    isDraft: raw.isDraft === true,
    url: String(raw.url ?? ""),
    baseRefName: String(raw.baseRefName ?? ""),
    headRefName: String(raw.headRefName ?? ""),
    author: stringOrNull(author?.login),
    reviewDecision: stringOrNull(raw.reviewDecision),
    mergeable: stringOrNull(raw.mergeable),
    updatedAt: stringOrNull(raw.updatedAt),
    headSha: stringOrNull(raw.headRefOid),
    body: typeof raw.body === "string" ? raw.body : null,
    reviewRequests: mapGhReviewRequests(raw.reviewRequests),
    labels: (Array.isArray(raw.labels) ? raw.labels : []).filter(isRecord).map((label) => stringOrNull(label.name)).filter((name): name is string => name !== null),
  };
}

function mapRestPullRequest(raw: Record<string, unknown>): GitHubPullRequest {
  const base = raw.base as { ref?: unknown } | undefined;
  const head = raw.head as { ref?: unknown; sha?: unknown } | undefined;
  const user = raw.user as { login?: unknown } | undefined;
  return {
    number: Number(raw.number),
    title: String(raw.title ?? ""),
    state: toPrState(raw.state, raw.merged_at),
    isDraft: raw.draft === true,
    url: String(raw.html_url ?? ""),
    baseRefName: String(base?.ref ?? ""),
    headRefName: String(head?.ref ?? ""),
    author: stringOrNull(user?.login),
    reviewDecision: null,
    mergeable: typeof raw.mergeable_state === "string" ? raw.mergeable_state : null,
    updatedAt: stringOrNull(raw.updated_at),
    headSha: stringOrNull(head?.sha),
    body: typeof raw.body === "string" ? raw.body : null,
    reviewRequests: mapRestReviewRequests(raw),
    labels: (Array.isArray(raw.labels) ? raw.labels : []).filter(isRecord).map((label) => stringOrNull(label.name)).filter((name): name is string => name !== null),
  };
}

/** REST `requested_reviewers` (users) and `requested_teams` (slug, with organization) (row 3045). */
function mapRestReviewRequests(raw: Record<string, unknown>): string[] {
  const entries: string[] = [];
  if (Array.isArray(raw.requested_reviewers)) {
    for (const value of raw.requested_reviewers) {
      if (!isRecord(value)) continue;
      const login = stringOrNull(value.login);
      if (login) entries.push(login);
    }
  }
  if (Array.isArray(raw.requested_teams)) {
    for (const value of raw.requested_teams) {
      if (!isRecord(value)) continue;
      const slug = stringOrNull(value.slug);
      if (!slug) continue;
      const organization = isRecord(value.organization) ? stringOrNull(value.organization.login) : null;
      entries.push(organization ? `${organization}/${slug}` : slug);
    }
  }
  return entries;
}

function restMergeable(raw: Record<string, unknown>): string | null {
  const state = typeof raw.mergeable_state === "string" ? raw.mergeable_state : null;
  if (state === "dirty") return "CONFLICTING";
  if (raw.mergeable === true) return "MERGEABLE";
  if (raw.mergeable === false) return "CONFLICTING";
  return "UNKNOWN";
}

function restMergeStateStatus(raw: Record<string, unknown>): string | null {
  const state = typeof raw.mergeable_state === "string" ? raw.mergeable_state : null;
  return state ? state.toUpperCase() : null;
}

function toCheckState(bucket: unknown): GitHubCheckState {
  const value = String(bucket ?? "").toLowerCase();
  if (value === "pass" || value === "fail" || value === "skipping" || value === "cancel") return value;
  return "pending";
}

function restCheckRunState(status: unknown, conclusion: unknown): GitHubCheckState {
  if (status !== "completed") return "pending";
  switch (conclusion) {
    case "success":
    case "neutral":
      return "pass";
    case "skipped":
      return "skipping";
    case "cancelled":
      return "cancel";
    default:
      return "fail";
  }
}

function restStatusState(state: unknown): GitHubCheckState {
  if (state === "success") return "pass";
  if (state === "pending") return "pending";
  return "fail";
}

function mapReviewComment(raw: Record<string, unknown>): GitHubReviewComment {
  const user = raw.user as { login?: unknown } | undefined;
  const line = typeof raw.line === "number" ? raw.line : typeof raw.original_line === "number" ? raw.original_line : null;
  const startLine =
    typeof raw.start_line === "number" ? raw.start_line : typeof raw.original_start_line === "number" ? raw.original_start_line : null;
  return {
    id: Number(raw.id),
    author: stringOrNull(user?.login),
    path: String(raw.path ?? ""),
    line,
    startLine,
    diffHunk: String(raw.diff_hunk ?? ""),
    body: String(raw.body ?? ""),
    url: String(raw.html_url ?? ""),
    createdAt: String(raw.created_at ?? ""),
  };
}

function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fail("failed", `GitHub returned an unreadable ${what}.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapGraphqlData(raw: unknown, what: string): Record<string, unknown> {
  if (!isRecord(raw)) return fail("failed", `GitHub returned an unreadable ${what}.`);
  const errors = Array.isArray(raw.errors) ? raw.errors : [];
  if (errors.length) {
    const message = errors
      .filter(isRecord)
      .map((error) => (typeof error.message === "string" ? error.message : ""))
      .filter(Boolean)[0];
    if (message && /rate limit/i.test(message)) fail("rate-limited", "GitHub rate limit reached. Try again later.");
    fail("failed", `GitHub could not read ${what}.${message ? ` ${redactGitHubSecrets(message)}` : ""}`);
  }
  if (!isRecord(raw.data)) return fail("failed", `GitHub returned an unreadable ${what}.`);
  return raw.data;
}

function mapReview(raw: Record<string, unknown>): GitHubReview {
  const user = (raw.user ?? raw.author) as { login?: unknown } | undefined;
  return {
    id: Number(raw.id),
    state: String(raw.state ?? ""),
    author: stringOrNull(user?.login),
    submittedAt: stringOrNull(raw.submitted_at ?? raw.submittedAt),
  };
}

export interface ProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  notFound: boolean;
  timedOut: boolean;
  outputTruncated?: boolean;
}

export function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBytes?: number; input?: string },
): Promise<ProcessResult> {
  const maxBytes = options.maxBytes ?? GH_MAX_OUTPUT_BYTES;
  return new Promise((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let timedOut = false;
    let outputTruncated = false;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8");
    const finish = (result: ProcessResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      // A grandchild may keep the output pipes open after the kill, so answer now instead of waiting for "close".
      finish({ stdout: text(stdoutChunks), stderr: text(stderrChunks), exitCode: null, notFound: false, timedOut: true });
    }, options.timeoutMs);
    const collect = (target: "stdout" | "stderr") => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        outputTruncated = true;
        child.kill("SIGKILL");
        return;
      }
      (target === "stdout" ? stdoutChunks : stderrChunks).push(chunk);
    };
    child.stdout?.on("data", collect("stdout"));
    child.stderr?.on("data", collect("stderr"));
    child.once("error", (error: NodeJS.ErrnoException) => {
      finish({
        stdout: text(stdoutChunks),
        stderr: text(stderrChunks) || error.message,
        exitCode: null,
        notFound: error.code === "ENOENT",
        timedOut,
        ...(outputTruncated ? { outputTruncated: true } : {}),
      });
    });
    // Handle an early CLI exit without leaking review text into an unhandled EPIPE.
    child.stdin?.on("error", () => undefined);
    if (options.input !== undefined) child.stdin?.end(options.input);
    child.once("close", (code) => {
      finish({
        stdout: text(stdoutChunks),
        stderr: text(stderrChunks),
        exitCode: code,
        notFound: false,
        timedOut,
        ...(outputTruncated ? { outputTruncated: true } : {}),
      });
    });
  });
}

interface RepoState {
  repoRoot: string;
  branchName: string | null;
  upstreamBranch: string | null;
  ahead: number;
  repository: GitHubRepositoryRef | null;
}

function createUncachedGitHubService(options?: GitHubServiceOptions): GitHubService {
  const run = options?.run ?? runProcess;
  let resolvePolicy: ((host: string) => Promise<GitHubAuthSelection>) | undefined;
  const operationIdentity = new AsyncLocalStorage<Map<string, string>>();
  const git = options?.gitCommandProvider ?? createGitCommandProvider();
  const fetchImpl = options?.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const readEnv = options?.env ?? (() => process.env);
  // ORVLET_GH_BINARY names the GitHub CLI by absolute path (like ORVLET_GIT_BINARY for Git, specs/github.md);
  // anything else is ignored and `gh` is found on PATH.
  const envGh = readEnv()["ORVLET_GH_BINARY"]?.trim();
  const ghCommand = options?.ghCommand ?? (envGh && isAbsolute(envGh) ? envGh : "gh");

  async function gitOut(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
    const result = await git.run({ cwd, args });
    return { ok: result.exitCode === 0, out: result.stdout.trim() };
  }

  async function readRepoState(workspacePath: string): Promise<RepoState> {
    const top = await gitOut(workspacePath, ["rev-parse", "--show-toplevel"]);
    if (!top.ok || !top.out) fail("not-repository", "This folder is not inside a Git repository.");
    const repoRoot = top.out;
    const branch = await gitOut(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const branchName = branch.ok && branch.out ? branch.out : null;
    let remoteName = "origin";
    let upstreamBranch: string | null = null;
    let ahead = 0;
    if (branchName) {
      const configuredRemote = await gitOut(repoRoot, ["config", "--get", `branch.${branchName}.remote`]);
      if (configuredRemote.ok && configuredRemote.out && configuredRemote.out !== ".") remoteName = configuredRemote.out;
      const merge = await gitOut(repoRoot, ["config", "--get", `branch.${branchName}.merge`]);
      if (merge.ok && merge.out.startsWith("refs/heads/")) upstreamBranch = merge.out.slice("refs/heads/".length);
      if (upstreamBranch) {
        const count = await gitOut(repoRoot, ["rev-list", "--count", "@{upstream}..HEAD"]);
        ahead = count.ok ? Number.parseInt(count.out, 10) || 0 : 0;
      }
    }
    const url = await gitOut(repoRoot, ["remote", "get-url", "--", remoteName]);
    const repository = url.ok ? parseGitHubRemoteUrl(url.out, remoteName) : null;
    return { repoRoot, branchName, upstreamBranch, ahead, repository };
  }

  function requireRepository(state: RepoState): GitHubRepositoryRef {
    if (!state.repository) {
      return fail("no-remote", "This repository has no GitHub remote (checked the branch's remote, then origin).");
    }
    return state.repository;
  }

  async function selectedAuth(host: string): Promise<{ token: string | null; account: string | null; method: string }> {
    let selected: { token: string | null; account: string | null; method: string };
    if (resolvePolicy) {
      const resolved = await resolvePolicy(host);
      if (resolved.status.method === "off") fail("not-configured", "GitHub is turned off for this host.");
      if (resolved.status.method === "none" && resolved.selectedAccount) fail("auth", "The selected GitHub CLI account is unavailable. Sign in to that account or explicitly choose another account.");
      selected = { token: resolved.token, account: resolved.status.account, method: resolved.status.method };
    } else {
      const token = await readCanonicalToken(host);
      selected = { token, account: null, method: token ? "saved-token" : "cli" };
    }
    const identities = operationIdentity.getStore();
    if (identities) {
      const key = host.toLowerCase();
      const identity = JSON.stringify(selected);
      const admitted = identities.get(key);
      if (admitted !== undefined && admitted !== identity) {
        fail("auth", "The selected GitHub identity changed. Retry the operation.");
      }
      identities.set(key, identity);
    }
    return selected;
  }

  async function ghEnv(host: string, base = readEnv()): Promise<NodeJS.ProcessEnv> {
    const selected = await selectedAuth(host);
    if (selected.method === "none") fail("not-configured", "The selected GitHub account is unavailable. Sign in or choose an account.");
    const env = { ...withoutForgeCredentialOverrides(base), ...ghVariables(host) };
    let token = selected.token;
    if (!token && selected.account) token = await cliToken(host, selected.account, env);
    if (token) env[host === "github.com" ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN"] = token;
    return env;
  }

  async function cliToken(host: string, account: string | null, env: NodeJS.ProcessEnv): Promise<string> {
    const result = await run(ghCommand, ["auth", "token", "--hostname", host, ...(account ? ["--user", account] : [])],
      { cwd: process.cwd(), env: withoutForgeCredentialOverrides(env), timeoutMs: 8_000 });
    const token = result.stdout.trim();
    if (result.exitCode !== 0 || result.timedOut || result.notFound || !token || /\s/u.test(token)) {
      fail("auth", "The selected GitHub CLI account is unavailable. Sign in to that account or explicitly choose another account.");
    }
    return token;
  }

  function ghVariables(host: string): NodeJS.ProcessEnv {
    return {
      GH_HOST: host,
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
      GH_SPINNER_DISABLED: "1",
      NO_COLOR: "1",
      CLICOLOR: "0",
      DO_NOT_TRACK: "1",
      GH_PAGER: "cat",
      PAGER: "cat",
    };
  }

  async function isGhInstalled(cwd: string, host = "github.com"): Promise<boolean> {
    const result = await run(ghCommand, ["--version"], {
      cwd,
      env: await ghEnv(host),
      timeoutMs: 5_000,
    });
    return !result.notFound && result.exitCode === 0;
  }

  async function readCanonicalToken(host: string): Promise<string | null> {
    if (!options?.credentialStore) return null;
    try {
      const value = await options.credentialStore.load(tokenKey(host));
      return value?.trim() ? value.trim() : null;
    } catch {
      return fail("auth", "The saved GitHub credential could not be read. Unlock secure storage and try again.");
    }
  }

  async function loadToken(host: string): Promise<string | null> {
    return (await selectedAuth(host)).token;
  }

  async function restToken(host: string, fallback: string | null): Promise<string | null> {
    if (!resolvePolicy) {
      const current = (await selectedAuth(host)).token;
      if (current !== fallback) fail("auth", "The selected GitHub credential changed. Retry the operation.");
      return current;
    }
    const selected = await selectedAuth(host);
    if (selected.token) {
      if (fallback && fallback !== selected.token) fail("auth", "The selected GitHub credential changed. Retry the operation.");
      return selected.token;
    }
    if (fallback) fail("auth", "The selected GitHub credential changed. Retry the operation.");
    if (selected.method === "cli") return cliToken(host, selected.account, readEnv());
    return null;
  }

  async function gh(
    state: RepoState,
    repository: GitHubRepositoryRef,
    args: string[],
    allowedExit: number[] = [0],
    maxBytes?: number,
    input?: string,
    baseEnvOverride?: NodeJS.ProcessEnv,
  ): Promise<string> {
    // gh reads the repository with Git of its own (remotes, branches): it gets the environment of a
    // hardened read (specs/git-hardening.md), so that Git runs no program the repository names.
    const selectedEnv = await ghEnv(repository.host, baseEnvOverride ?? readEnv());
    const hardened = await prepareGuardedGit(state.repoRoot, ["status"], { trust: "read", baseEnv: selectedEnv });
    await hardened.verify();
    const result = await run(ghCommand, args, {
      cwd: state.repoRoot,
      env: { ...hardened.env, ...ghVariables(repository.host) },
      timeoutMs: GH_TIMEOUT_MS,
      ...(maxBytes ? { maxBytes } : {}),
      ...(input === undefined ? {} : { input }),
    });
    if (result.notFound) fail("gh-not-installed", "GitHub CLI is not installed. Install GitHub CLI or add a token.");
    if (result.timedOut) fail("network", "GitHub CLI did not respond in time.");
    if (result.outputTruncated) {
      const message = args[0] === "pr" && args[1] === "diff" ? "The pull request diff exceeded its read limit." : "GitHub CLI output exceeded its read limit.";
      fail("failed", message);
    }
    const exitCode = result.exitCode ?? -1;
    // Non-zero "allowed" exits (e.g. pending checks) count only when gh still printed JSON.
    const acceptable = exitCode === 0 || (allowedExit.includes(exitCode) && /^\s*[[{]/.test(result.stdout));
    if (!acceptable) {
      const error = classifyGhFailure(result.stderr || result.stdout, result.exitCode);
      if (args[0] === "pr" && args[1] === "diff") {
        throw new GitHubFailure({ code: error.code, message: "The pull request diff could not be read." });
      }
      throw new GitHubFailure(error);
    }
    return result.stdout;
  }

  async function rest<T>(
    repository: GitHubRepositoryRef,
    // `null` only for the checkout's Git route: no Authorization header (public repositories).
    token: string | null,
    path: string,
    init?: { method?: string; body?: unknown },
    apiBase = gitHubApiBase(repository.host),
    maxBytes?: number,
  ): Promise<T> {
    let response: Response;
    token = await restToken(repository.host, token);
    try {
      response = await fetchImpl(`${apiBase}${path}`, {
        method: init?.method ?? "GET",
        headers: {
          Accept: "application/vnd.github+json",
          ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "Orvlet",
          ...(init?.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      return fail("network", "Could not reach GitHub. Check your network connection.");
    }
    const bounded = maxBytes === undefined ? null : await readBoundedText(response, maxBytes);
    if (bounded?.truncated) fail("failed", "The review diff exceeded its read limit.");
    const text = bounded?.text ?? await response.text().catch(() => "");
    if (response.ok) return (text ? parseJson<T>(text, "response") : (undefined as T));
    const message = (() => {
      try {
        const body = JSON.parse(text) as { message?: unknown };
        return typeof body.message === "string" ? redactGitHubSecrets(body.message) : "";
      } catch {
        return "";
      }
    })();
    const remaining = response.headers.get("x-ratelimit-remaining");
    if (response.status === 429 || (response.status === 403 && (remaining === "0" || /rate limit/i.test(message)))) {
      const reset = Number(response.headers.get("x-ratelimit-reset"));
      return fail(
        "rate-limited",
        "GitHub rate limit reached. Try again later.",
        Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : undefined,
      );
    }
    if (response.status === 401) {
      return fail(
        "auth",
        token === null
          ? "GitHub requires sign-in for this repository. Sign in to GitHub CLI, or add a token in the Git pane."
          : "The saved GitHub token was rejected. Replace it in the Git pane.",
      );
    }
    if (response.status === 404) return fail("not-found", message || "Not found on GitHub.");
    return fail("failed", message || `GitHub returned HTTP ${response.status}.`);
  }

  async function readBoundedText(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
    if (!response.body) {
      const text = await response.text().catch(() => "");
      const bytes = new TextEncoder().encode(text);
      return { text: new TextDecoder().decode(bytes.subarray(0, maxBytes)), truncated: bytes.byteLength > maxBytes };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    let truncated = false;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        const remaining = maxBytes - length;
        if (next.value.byteLength > remaining) {
          if (remaining > 0) chunks.push(next.value.subarray(0, remaining));
          length += Math.max(0, remaining);
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(next.value);
        length += next.value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    const joined = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { text: new TextDecoder().decode(joined), truncated };
  }

  async function restDiff(
    repository: GitHubRepositoryRef,
    token: string | null,
    path: string,
  ): Promise<{ text: string; truncated: boolean }> {
    let response: Response;
    token = await restToken(repository.host, token);
    try {
      response = await fetchImpl(`${gitHubApiBase(repository.host)}${path}`, {
        method: "GET",
        headers: {
          Accept: "application/vnd.github.v3.diff",
          ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "Orvlet",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      return fail("network", "Could not reach GitHub. Check your network connection.");
    }
    if (response.ok) return await readBoundedText(response, GH_PR_DIFF_MAX_BYTES);
    await response.body?.cancel().catch(() => {});
    const remaining = response.headers.get("x-ratelimit-remaining");
    const retryAfter = parseSafeRetryAfter(response.headers.get("retry-after"));
    if (response.status === 429 || (response.status === 403 && (remaining === "0" || retryAfter.valid))) {
      const resetAt = parseGitHubResetAt(response.headers.get("x-ratelimit-reset")) ?? retryAfter.resetAt;
      return fail("rate-limited", "GitHub rate limit reached. Try again later.", resetAt);
    }
    if (response.status === 401) return fail("auth", "The saved GitHub token was rejected. Replace it in the Git pane.");
    if (response.status === 404) return fail("not-found", "The watched pull-request diff is unavailable.");
    return fail("failed", "The watched pull-request diff could not be read.");
  }

  type Transport = { kind: "gh" } | { kind: "token"; token: string };

  async function chooseTransport(state: RepoState, repository: GitHubRepositoryRef): Promise<Transport> {
    const selected = await selectedAuth(repository.host);
    if (selected.token) return { kind: "token", token: selected.token };
    if (selected.method !== "none" && await isGhInstalled(state.repoRoot, repository.host)) return { kind: "gh" };
    return fail("not-configured", "Install GitHub CLI or add a token.");
  }

  /** Runs with `gh`; when `gh` is not signed in and a token is saved, the token is used instead. */
  async function withTransport<T>(
    state: RepoState,
    repository: GitHubRepositoryRef,
    viaGh: () => Promise<T>,
    viaToken: (token: string) => Promise<T>,
  ): Promise<T> {
    const transport = await chooseTransport(state, repository);
    if (transport.kind === "token") return await viaToken(transport.token);
    try {
      return await viaGh();
    } catch (error) {
      if (error instanceof GitHubFailure && error.error.code === "auth") {
        const token = await loadToken(repository.host);
        if (token) return await viaToken(token);
      }
      throw error;
    }
  }

  const reviewDiffJsonMaxBytes = 24 * 1024 * 1024;

  async function requireReviewHead(state: RepoState, repository: GitHubRepositoryRef, number: number, headSha: string): Promise<Transport> {
    let transport = await chooseTransport(state, repository);
    let current: Record<string, unknown>;
    if (transport.kind === "gh") {
      try {
        current = parseJson<Record<string, unknown>>(await gh(state, repository,
          ["pr", "view", String(number), repoArg(repository), `--json=${PR_DETAIL_JSON_FIELDS}`]), "pull request");
      } catch (error) {
        if (!(error instanceof GitHubFailure) || error.error.code !== "auth") throw error;
        const token = await loadToken(repository.host);
        if (!token) throw error;
        transport = { kind: "token", token };
        current = await rest<Record<string, unknown>>(repository, token, `${repoPath(repository)}/pulls/${number}`);
      }
    } else {
      current = await rest<Record<string, unknown>>(repository, transport.token, `${repoPath(repository)}/pulls/${number}`);
    }
    const currentHead = stringOrNull(current.headRefOid) ?? stringOrNull((current.head as { sha?: unknown } | undefined)?.sha);
    if (!currentHead || currentHead.toLowerCase() !== headSha) {
      fail("head-moved", "The pull request changed since you opened it. Refresh and review the new commits.");
    }
    if (toPrState(current.state, current.merged_at) !== "open") fail("failed", "The pull request is no longer open.");
    // The successful read is authentication evidence for the sole subsequent write transport.
    return transport;
  }

  async function readReviewDiff(state: RepoState, repository: GitHubRepositoryRef, number: number, headSha: string): Promise<{ diff: GitHubPullRequestReviewDiff; transport: Transport }> {
    await requireReviewHead(state, repository, number, headSha);
    const files: GitHubPullRequestReviewDiff["files"] = [];
    const paths = new Set<string>();
    let patchBytes = 0;
    const append = (page: unknown) => {
      if (!Array.isArray(page)) fail("failed", "The review diff response is not a file list.");
      for (const item of page) {
        if (!item || typeof item !== "object") fail("failed", "The review diff contains an invalid file.");
        const raw = item as Record<string, unknown>;
        const parsedPath = gitHubReviewPathSchema.safeParse(raw.filename);
        if (!parsedPath.success || typeof raw.status !== "string" ||
          (raw.patch !== undefined && raw.patch !== null && typeof raw.patch !== "string")) {
          fail("failed", "The review diff contains an invalid file.");
        }
        const path = parsedPath.data;
        if (paths.has(path)) fail("failed", "The review diff contains duplicate file paths.");
        paths.add(path);
        const patch = typeof raw.patch === "string" ? raw.patch : null;
        patchBytes += patch === null ? 0 : Buffer.byteLength(patch, "utf8");
        if (files.length + 1 >= GITHUB_REVIEW_DIFF_MAX_FILES || patchBytes >= GITHUB_REVIEW_DIFF_MAX_PATCH_BYTES) {
          fail("failed", "The review diff exceeded its read limit.");
        }
        files.push({ path, status: raw.status, patch });
      }
    };
    await withTransport(state, repository, async () => {
      const pages = parseJson<unknown>(await gh(state, repository,
        ["api", `--hostname=${repository.host}`, `${repoPath(repository).slice(1)}/pulls/${number}/files?per_page=100`, "--paginate", "--slurp"],
        [0], reviewDiffJsonMaxBytes), "review diff");
      if (!Array.isArray(pages)) fail("failed", "The review diff response is not paginated.");
      for (const page of pages) append(page);
    }, async (token) => {
      // Reset partial gh reads before the existing read-only authentication fallback.
      files.length = 0; paths.clear(); patchBytes = 0;
      for (let page = 1; page <= 30; page += 1) {
        const raw = await rest<unknown>(repository, token,
          `${repoPath(repository)}/pulls/${number}/files?per_page=100&page=${page}`, undefined,
          gitHubApiBase(repository.host), reviewDiffJsonMaxBytes);
        append(raw);
        if ((raw as unknown[]).length < 100) break;
      }
    });
    const transport = await requireReviewHead(state, repository, number, headSha);
    const parsed = gitHubPullRequestReviewDiffSchema.safeParse({ headSha, files });
    if (!parsed.success) fail("failed", "The review diff contains invalid data.");
    return { diff: parsed.data, transport };
  }

  /** Validate exact targets with hunk counts; headers and lines beyond a hunk never authorize a comment. */
  function hasReviewTarget(patch: string | null, line: number, side: "LEFT" | "RIGHT"): boolean {
    if (!patch) return false;
    let oldLine = 0; let newLine = 0; let oldLeft = 0; let newLeft = 0;
    let sawHunk = false; let found = false;
    for (const raw of patch.split("\n")) {
      const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(text);
      if (hunk) {
        if (oldLeft !== 0 || newLeft !== 0) return false;
        oldLine = Number(hunk[1]); oldLeft = Number(hunk[2] ?? 1);
        newLine = Number(hunk[3]); newLeft = Number(hunk[4] ?? 1);
        if (![oldLine, oldLeft, newLine, newLeft].every(Number.isSafeInteger)) return false;
        if (oldLeft > 0 && oldLine < 1 || newLeft > 0 && newLine < 1) return false;
        sawHunk = true;
        continue;
      }
      if (text.startsWith("@@")) return false;
      if (!sawHunk) continue;
      if (text === "\\ No newline at end of file" || text === "") continue;
      if (text.startsWith(" ") && oldLeft > 0 && newLeft > 0) {
        if (side === "RIGHT" && line === newLine) found = true;
        oldLine += 1; newLine += 1; oldLeft -= 1; newLeft -= 1;
      } else if (text.startsWith("+") && newLeft > 0) {
        if (side === "RIGHT" && line === newLine) found = true;
        newLine += 1; newLeft -= 1;
      } else if (text.startsWith("-") && oldLeft > 0) {
        if (side === "LEFT" && line === oldLine) found = true;
        oldLine += 1; oldLeft -= 1;
      } else return false;
      if (!Number.isSafeInteger(oldLine) || !Number.isSafeInteger(newLine)) return false;
    }
    // A visible early target is insufficient when any later hunk is truncated or malformed.
    return sawHunk && found && oldLeft === 0 && newLeft === 0;
  }

  /** One GitHub REST call through the selected transport; a write picks one transport and never retries on the other. */
  async function apiCall<T = unknown>(
    state: RepoState,
    repository: GitHubRepositoryRef,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const transport = await chooseTransport(state, repository);
    if (transport.kind === "token") {
      return await rest<T>(repository, transport.token, path, { method, ...(body === undefined ? {} : { body }) });
    }
    const args = ["api", `--method=${method}`, `--hostname=${repository.host}`, path.slice(1)];
    if (body !== undefined) args.push("--input", "-");
    const text = await gh(state, repository, args, [0], undefined, body === undefined ? undefined : JSON.stringify(body));
    return (text.trim() ? parseJson<T>(text, "response") : (undefined as T));
  }

  async function githubGraphql(
    state: RepoState,
    repository: GitHubRepositoryRef,
    query: string,
    variables: Record<string, string | number | null>,
    what: string,
    /** Keys sent as raw strings (`-f`): `-F` would read a file for a value that starts with `@`, or retype it. */
    rawStringKeys: readonly string[] = [],
  ): Promise<Record<string, unknown>> {
    const result = await withTransport(
      state,
      repository,
      async () => {
        const args = ["api", "graphql", "-f", `query=${query}`];
        for (const [key, value] of Object.entries(variables)) {
          args.push(rawStringKeys.includes(key) ? "-f" : "-F", `${key}=${value === null ? "null" : String(value)}`);
        }
        return parseJson<Record<string, unknown>>(await gh(state, repository, args), "GraphQL response");
      },
      async (token) => {
        const apiBase = repository.host === "github.com" ? gitHubApiBase(repository.host) : `https://${repository.host}/api`;
        return await rest<Record<string, unknown>>(
          repository,
          token,
          "/graphql",
          { method: "POST", body: { query, variables } },
          apiBase,
        );
      },
    );
    return unwrapGraphqlData(result, what);
  }

  async function pullRequestNodeId(state: RepoState, repository: GitHubRepositoryRef, number: number): Promise<string> {
    const read = await githubGraphql(
      state, repository, PULL_REQUEST_ID_QUERY,
      { owner: repository.owner, name: repository.repo, number }, "the pull request id",
    );
    const id = (read.repository as { pullRequest?: { id?: unknown } | null } | null)?.pullRequest?.id;
    if (typeof id !== "string") fail("not-found", `Pull request #${number} was not found.`);
    return id;
  }

  /**
   * The merge message with agent credits removed for a merge or squash (row 3050), or null when the base
   * branch has a merge queue (which writes its own message). Reads the pull request's title and commits.
   */
  async function planCreditRemoval(
    state: RepoState,
    repository: GitHubRepositoryRef,
    number: number,
    method: "merge" | "squash",
  ): Promise<{ message: { subject: string; body: string }; removed: string[] } | null> {
    const queue = await githubGraphql(
      state,
      repository,
      "query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){baseRefName headRefName title}}}",
      { o: repository.owner, r: repository.repo, n: number },
      "the pull request",
      ["o", "r"],
    );
    const facts = (queue.repository as { pullRequest?: { baseRefName?: unknown; headRefName?: unknown; title?: unknown } | null } | null)?.pullRequest;
    if (!facts || typeof facts.baseRefName !== "string" || typeof facts.headRefName !== "string" || typeof facts.title !== "string") {
      fail("failed", `Pull request #${number} could not be read.`);
    }
    const mergeQueue = await githubGraphql(
      state,
      repository,
      "query($o:String!,$r:String!,$b:String!){repository(owner:$o,name:$r){mergeQueue(branch:$b){id}}}",
      { o: repository.owner, r: repository.repo, b: facts.baseRefName },
      "the merge queue",
      ["o", "r", "b"],
    );
    if ((mergeQueue.repository as { mergeQueue?: unknown } | null)?.mergeQueue) return null;
    const path = `${repoPath(repository)}/pulls/${number}/commits?per_page=100`;
    const raw = await withTransport(
      state,
      repository,
      async () =>
        parseJson<Array<Record<string, unknown>>>(
          await gh(state, repository, ["api", `--hostname=${repository.host}`, path.slice(1)]),
          "pull request commits",
        ),
      async (token) => await rest<Array<Record<string, unknown>>>(repository, token, path),
    );
    const commits = (Array.isArray(raw) ? raw : []).flatMap((entry) => {
      const message = (entry.commit as { message?: unknown } | undefined)?.message;
      if (typeof message !== "string") return [];
      const newline = message.indexOf("\n");
      return [{ headline: (newline < 0 ? message : message.slice(0, newline)).trim(), body: newline < 0 ? "" : message.slice(newline + 1).trim() }];
    });
    const composed = composeMergeCommitMessage({
      method,
      number,
      title: facts.title,
      headRef: facts.headRefName,
      owner: repository.owner,
      commits,
    });
    return messageWithoutAgentCredits(composed);
  }

  async function guard<T>(operation: () => Promise<T>): Promise<GitHubResult<T>> {
    const execute = async (): Promise<GitHubResult<T>> => {
      try {
        return { ok: true, value: await operation() };
      } catch (error) {
        if (error instanceof GitHubFailure) return { ok: false, error: error.error };
        // A repository that needs the user's trust decision reaches the prompt unchanged.
        if ((error as { code?: unknown } | null)?.code === GIT_REPOSITORY_TRUST_REQUIRED) throw error;
        return {
          ok: false,
          error: { code: "failed", message: redactGitHubSecrets(error instanceof Error ? error.message : String(error)) },
        };
      }
    };
    return operationIdentity.getStore() ? execute() : operationIdentity.run(new Map(), execute);
  }

  const requirePullRequestNumber = (value: number): number => {
    const number = Math.trunc(value);
    if (!(number > 0)) fail("failed", "Invalid pull request number.");
    return number;
  };
  const repoArg = (repository: GitHubRepositoryRef) => `--repo=${repository.host}/${repository.owner}/${repository.repo}`;
  const repoPath = (repository: GitHubRepositoryRef) =>
    `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;

  async function findPullRequest(state: RepoState, repository: GitHubRepositoryRef): Promise<GitHubPullRequest | null> {
    const branch = state.upstreamBranch ?? state.branchName;
    if (!branch) return null;
    return await withTransport(
      state,
      repository,
      async () => {
        try {
          const out = await gh(state, repository, ["pr", "view", branch, repoArg(repository), `--json=${PR_JSON_FIELDS}`]);
          return mapGhPullRequest(parseJson<Record<string, unknown>>(out, "pull request"));
        } catch (error) {
          if (error instanceof GitHubFailure && error.error.code === "not-found") return null;
          throw error;
        }
      },
      async (token) => {
        const head = encodeURIComponent(`${repository.owner}:${branch}`);
        const list = await rest<Array<Record<string, unknown>>>(
          repository,
          token,
          `${repoPath(repository)}/pulls?head=${head}&state=all&per_page=1`,
        );
        return list[0] ? mapRestPullRequest(list[0]) : null;
      },
    );
  }

  return {
    authentication: {
      readToken: readCanonicalToken,
      bindPolicy(resolve) { resolvePolicy = resolve; },
      policyBound: () => resolvePolicy !== undefined,
    },
    referenceSuggestions: (request) => guard(async () => {
      const parsed = forgeReferenceRequestSchema.parse(request);
      if (parsed.sigil === "!") return [];
      const state = await readRepoState(parsed.workspacePath);
      const repository = requireRepository(state);
      const base = `${repoPath(repository)}/${parsed.sigil === "@" ? "collaborators" : "issues"}`;
      const exact = parsed.sigil !== "@" && /^[1-9][0-9]*$/u.test(parsed.query);
      const path = exact ? `${base}/${parsed.query}` : `${base}?per_page=20${parsed.sigil === "@" ? "" : "&state=all"}`;
      const token = await loadToken(repository.host);
      const currentEnv = readEnv();
      const raw = token
        ? await rest<unknown>(repository, token, path, undefined, undefined, 128 * 1024)
        : parseJson<unknown>(await gh(state, repository, ["api", "--hostname", repository.host, "--method", "GET", path.slice(1)],
          [0], 128 * 1024, undefined, withoutForgeCredentialOverrides(currentEnv)), "GitHub references");
      return forgeReferenceSuggestionsSchema.parse(mapReferenceResults(raw, parsed));
    }),
    getStatus: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const hasToken = state.repository ? (await loadToken(state.repository.host)) !== null : false;
        const ghInstalled = !state.repository || (await selectedAuth(state.repository.host)).method !== "none"
          ? await isGhInstalled(state.repoRoot, state.repository?.host) : false;
        return {
          method: hasToken ? "token" : ghInstalled ? "gh" : null,
          ghInstalled,
          hasToken,
          repository: state.repository,
          branchName: state.branchName,
        };
      }),

    getPullRequest: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        return await findPullRequest(state, requireRepository(state));
      }),

    listPullRequests: (request) =>
      guard(async () => {
        const wanted = request.state ?? "open";
        if (!["open", "merged", "closed", "all"].includes(wanted)) fail("failed", "Unknown pull request state.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        return await withTransport(
          state,
          repository,
          async () => {
            const out = await gh(state, repository, [
              "pr", "list", repoArg(repository), `--state=${wanted}`, "--limit=100", `--json=${PR_JSON_FIELDS}`,
            ]);
            return parseJson<Array<Record<string, unknown>>>(out, "pull requests").map(mapGhPullRequest);
          },
          async (token) => {
            const restState = wanted === "merged" ? "closed" : wanted;
            const list = await rest<Array<Record<string, unknown>>>(
              repository,
              token,
              `${repoPath(repository)}/pulls?state=${restState}&sort=updated&direction=desc&per_page=100`,
            );
            return list
              .filter((raw) => wanted !== "merged" || typeof raw.merged_at === "string")
              .filter((raw) => wanted !== "closed" || typeof raw.merged_at !== "string")
              .map(mapRestPullRequest);
          },
        );
      }),

    listPullRequestReviewInbox: (request) =>
      guard(async () => {
        const qualifiers: Record<string, string> = {
          "review-requested": "review-requested:@me",
          assigned: "assignee:@me",
          authored: "author:@me",
        };
        const qualifier = qualifiers[request.filter];
        if (!qualifier) fail("failed", "Unknown pull request review inbox filter.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const search = `repo:${repository.owner}/${repository.repo} is:pr is:open ${qualifier} sort:updated-desc`;
        const data = await githubGraphql(state, repository, REVIEW_INBOX_QUERY, { search }, "the pull request review inbox");
        const searchResult = data.search;
        if (!isRecord(searchResult) || !Array.isArray(searchResult.nodes)) {
          return fail("failed", "GitHub returned an unreadable pull request review inbox.");
        }
        return searchResult.nodes.map((value) => {
          if (!isRecord(value)) return fail("failed", "GitHub returned an unreadable pull request.");
          const pullRequest = mapGhPullRequest(value);
          if (!Number.isSafeInteger(pullRequest.number) || pullRequest.number < 1) {
            return fail("failed", "GitHub returned a pull request with an invalid number.");
          }
          const headRepository = value.headRepository;
          return {
            ...pullRequest,
            headRepositoryNameWithOwner: isRecord(headRepository)
              ? stringOrNull(headRepository.nameWithOwner)
              : null,
            baseRepositoryNameWithOwner: `${repository.owner}/${repository.repo}`,
          };
        });
      }),

    getPullRequestReviewFiles: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const files: GitHubPullRequestReviewFile[] = [];
        const cursors = new Set<string>();
        let after: string | null = null;
        for (;;) {
          const data = await githubGraphql(
            state,
            repository,
            REVIEW_FILES_QUERY,
            { owner: repository.owner, name: repository.repo, number, after },
            "pull request file review state",
          );
          const repositoryData = data.repository;
          if (!isRecord(repositoryData)) return fail("not-found", "The pull request repository was not found on GitHub.");
          const pullRequest = repositoryData.pullRequest;
          if (!isRecord(pullRequest)) return fail("not-found", `Pull request #${number} was not found on GitHub.`);
          const connection = pullRequest.files;
          if (!isRecord(connection) || !Array.isArray(connection.nodes) || !isRecord(connection.pageInfo)) {
            return fail("failed", "GitHub returned an unreadable pull request file list.");
          }
          for (const value of connection.nodes) {
            if (!isRecord(value) || typeof value.path !== "string") {
              return fail("failed", "GitHub returned an unreadable pull request file.");
            }
            const viewedState = value.viewerViewedState;
            if (viewedState !== "VIEWED" && viewedState !== "UNVIEWED" && viewedState !== "DISMISSED") {
              return fail("failed", "GitHub returned an unsupported pull request file viewed state.");
            }
            files.push({ path: value.path, viewedState });
          }
          if (connection.pageInfo.hasNextPage !== true) break;
          const cursor = stringOrNull(connection.pageInfo.endCursor);
          if (!cursor || cursors.has(cursor)) return fail("failed", "GitHub returned an invalid pull request file cursor.");
          cursors.add(cursor);
          after = cursor;
        }
        return files;
      }),

    setPullRequestFileViewed: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const path = typeof request.path === "string" ? request.path : "";
        // A changed file's path as GitHub lists it: non-empty, no NUL or newline, bounded.
        // oxlint-disable-next-line no-control-regex -- control characters are refused, not matched for display.
        if (!path || path.length > 4096 || /[\u0000\r\n]/u.test(path)) fail("failed", "Choose a changed file of the pull request.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const found = await githubGraphql(
          state,
          repository,
          PULL_REQUEST_ID_QUERY,
          { owner: repository.owner, name: repository.repo, number },
          "pull request",
        );
        const repositoryData = found.repository;
        const pullRequest = isRecord(repositoryData) ? repositoryData.pullRequest : null;
        const id = isRecord(pullRequest) ? stringOrNull(pullRequest.id) : null;
        if (!id) return fail("not-found", `Pull request #${number} was not found on GitHub.`);
        await githubGraphql(
          state,
          repository,
          request.viewed === true ? MARK_FILE_VIEWED_MUTATION : UNMARK_FILE_VIEWED_MUTATION,
          { pullRequestId: id, path },
          request.viewed === true ? "marking the file as viewed" : "unmarking the file as viewed",
          ["pullRequestId", "path"],
        );
        // The mutation succeeded, so GitHub now holds exactly this state for the file.
        return { path, viewedState: request.viewed === true ? ("VIEWED" as const) : ("UNVIEWED" as const) };
      }),

    createPullRequest: (request) =>
      guard(async () => {
        const title = request.title.trim();
        const base = request.base.trim();
        if (!title) fail("failed", "A pull request needs a title.");
        if (!base || base.startsWith("-") || /\s/.test(base)) fail("failed", "Choose a valid base branch.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        if (!state.branchName) fail("failed", "Check out a branch before creating a pull request.");
        // Orvlet never pushes as part of PR creation; the branch must already be on the remote.
        if (!state.upstreamBranch || state.ahead > 0) {
          fail("failed", "Push your branch before creating a pull request.");
        }
        const head = state.upstreamBranch as string;
        await withTransport(
          state,
          repository,
          async () => {
            await gh(state, repository, [
              "pr",
              "create",
              repoArg(repository),
              `--title=${title}`,
              `--body=${request.body}`,
              `--base=${base}`,
              `--head=${head}`,
              ...(request.draft ? ["--draft"] : []),
            ]);
          },
          async (token) => {
            await rest(repository, token, `${repoPath(repository)}/pulls`, {
              method: "POST",
              body: { title, body: request.body, base, head, draft: request.draft },
            });
          },
        );
        const created = await findPullRequest(state, repository);
        if (!created) fail("failed", "The pull request was created but could not be read back. Refresh to see it.");
        return created as GitHubPullRequest;
      }),

    updatePullRequest: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const title = typeof request.title === "string" ? request.title.trim() : "";
        if (!title) fail("failed", "A pull request needs a title.");
        if (title.length > GITHUB_PULL_REQUEST_TITLE_MAX_LENGTH) fail("failed", "The pull request title is too long.");
        const body = typeof request.body === "string" ? request.body : "";
        if (body.length > GITHUB_PULL_REQUEST_BODY_MAX_LENGTH) fail("failed", "The pull request description is too long.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        // The only title/body write after creation (row 2171): the text the user confirmed here.
        await withTransport(
          state,
          repository,
          async () => {
            await gh(state, repository, ["pr", "edit", String(number), repoArg(repository), `--title=${title}`, `--body=${body}`]);
          },
          async (token) => {
            await rest(repository, token, `${repoPath(repository)}/pulls/${number}`, { method: "PATCH", body: { title, body } });
          },
        );
        return { number, title, body };
      }),

    requestPullRequestReviewers: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const reviewers = [...new Set((Array.isArray(request.reviewers) ? request.reviewers : []).map((entry) => String(entry).trim()).filter(Boolean))];
        if (reviewers.length === 0) fail("failed", "Choose at least one reviewer.");
        if (reviewers.length > GITHUB_PULL_REQUEST_REVIEWERS_MAX_COUNT) fail("failed", `Request at most ${GITHUB_PULL_REQUEST_REVIEWERS_MAX_COUNT} reviewers at a time.`);
        for (const entry of reviewers) {
          if (!isGitHubReviewerEntry(entry)) fail("failed", `"${entry}" is not a GitHub username or team (use a login, or org/team).`);
        }
        const author = typeof request.author === "string" ? request.author.trim().toLowerCase() : "";
        if (author && reviewers.some((entry) => entry.toLowerCase() === author)) {
          fail("failed", "You cannot request a review from the pull request's author.");
        }
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        await withTransport(
          state,
          repository,
          async () => {
            await gh(state, repository, ["pr", "edit", String(number), repoArg(repository), ...reviewers.map((entry) => `--add-reviewer=${entry}`)]);
          },
          async (token) => {
            const split = splitGitHubReviewers(reviewers);
            await rest(repository, token, `${repoPath(repository)}/pulls/${number}/requested_reviewers`, {
              method: "POST",
              body: { reviewers: split.reviewers, team_reviewers: split.teamReviewers },
            });
          },
        );
        return { number, reviewers };
      }),

    createPullRequestsForBranches: (request) =>
      guard(async () => {
        const entries: GitHubBranchPullRequestEntry[] = Array.isArray(request.entries)
          ? request.entries
          : [];
        if (entries.length === 0) fail("failed", "A branch stack needs at least one branch.");
        if (entries.length > 300) fail("failed", "A branch stack has at most 300 branches.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const validRef = (value: unknown): value is string =>
          typeof value === "string" &&
          value.length > 0 &&
          value.length <= 1024 &&
          !value.startsWith("-") &&
          !value.includes("\0") &&
          !/\s/u.test(value);
        const outcomes: GitHubBranchPullRequestOutcome[] = [];
        for (const entry of entries) {
          const head = entry.head.trim();
          const base = entry.base.trim();
          const title = entry.title.trim();
          const body = typeof entry.body === "string" ? entry.body : "";
          if (!validRef(head)) fail("failed", "Choose a valid branch for each pull request.");
          if (!validRef(base)) fail("failed", "Choose a valid base branch for each pull request.");
          if (!title || title.length > 256) fail("failed", "Each pull request needs a title of at most 256 characters.");
          if (body.length > 65_536) fail("failed", "A pull request body is too long.");
          const localHead = await gitOut(state.repoRoot, [
            "rev-parse",
            "--verify",
            `refs/heads/${head}^{commit}`,
          ]);
          if (!localHead.ok) fail("failed", `Local branch ${head} no longer exists.`);
          const configuredRemote = await gitOut(state.repoRoot, [
            "config",
            "--get",
            `branch.${head}.remote`,
          ]);
          const remoteName =
            configuredRemote.ok && configuredRemote.out && configuredRemote.out !== "."
              ? configuredRemote.out
              : "origin";
          const merge = await gitOut(state.repoRoot, [
            "config",
            "--get",
            `branch.${head}.merge`,
          ]);
          const upstreamName =
            merge.ok && merge.out.startsWith("refs/heads/")
              ? merge.out.slice("refs/heads/".length)
              : head;
          // Orvlet never pushes here: the head branch must already be on the remote at the local head.
          const tracking = await gitOut(state.repoRoot, [
            "rev-parse",
            "--verify",
            `refs/remotes/${remoteName}/${upstreamName}^{commit}`,
          ]);
          if (!tracking.ok || tracking.out !== localHead.out) {
            fail("failed", `Push ${head} before opening its pull request.`);
          }
          const listOpen = async (): Promise<Array<{ number: number; url: string; base: string }>> =>
            await withTransport(
              state,
              repository,
              async () => {
                const out = await gh(
                  state,
                  repository,
                  [
                    "pr",
                    "list",
                    repoArg(repository),
                    `--head=${upstreamName}`,
                    "--state=open",
                    "--limit=100",
                    "--json=number,url,baseRefName",
                  ],
                  [0],
                  1_048_576,
                );
                if (!out.trim()) return [];
                return parseJson<Array<Record<string, unknown>>>(out, "pull request list").map(
                  (raw) => ({
                    number: Math.trunc(Number(raw.number)),
                    url: String(raw.url ?? ""),
                    base: String(raw.baseRefName ?? ""),
                  }),
                );
              },
              async (token) => {
                const head = encodeURIComponent(`${repository.owner}:${upstreamName}`);
                const list = await rest<Array<Record<string, unknown>>>(
                  repository,
                  token,
                  `${repoPath(repository)}/pulls?head=${head}&state=open&per_page=100`,
                );
                return list.map((raw) => ({
                  number: Math.trunc(Number(raw.number)),
                  url: String(raw.html_url ?? ""),
                  base: String((raw.base as { ref?: unknown } | undefined)?.ref ?? ""),
                }));
              },
            );
          const existing = (await listOpen()).find((pull) => pull.number > 0);
          if (existing) {
            if (existing.base === base) {
              outcomes.push({
                head,
                base,
                action: "unchanged",
                number: existing.number,
                url: existing.url,
              });
              continue;
            }
            await withTransport(
              state,
              repository,
              async () => {
                await gh(state, repository, [
                  "pr",
                  "edit",
                  String(existing.number),
                  repoArg(repository),
                  `--base=${base}`,
                ]);
              },
              async (token) => {
                await rest(repository, token, `${repoPath(repository)}/pulls/${existing.number}`, {
                  method: "PATCH",
                  body: { base },
                });
              },
            );
            outcomes.push({
              head,
              base,
              action: "updated",
              number: existing.number,
              url: existing.url,
            });
            continue;
          }
          const created = await withTransport(
            state,
            repository,
            async () => {
              const out = await gh(state, repository, [
                "pr",
                "create",
                repoArg(repository),
                `--title=${title}`,
                `--body=${body}`,
                `--base=${base}`,
                `--head=${upstreamName}`,
                ...(request.draft ? ["--draft"] : []),
              ]);
              const text = out.trim();
              const number = Math.trunc(Number(/\/pull\/(\d+)(?:$|[/?#])/u.exec(text)?.[1] ?? 0));
              if (number > 0) return { number, url: text };
              // Some gh versions print only the URL form above; otherwise read the pull request back.
              const found = (await listOpen()).find((pull) => pull.base === base);
              if (!found) fail("failed", `Pull request for ${head} was created but could not be read back.`);
              return { number: found.number, url: found.url };
            },
            async (token) => {
              const pull = await rest<Record<string, unknown>>(
                repository,
                token,
                `${repoPath(repository)}/pulls`,
                {
                  method: "POST",
                  body: { title, body, head: upstreamName, base, draft: request.draft },
                },
              );
              const number = Math.trunc(Number(pull.number));
              if (!(number > 0)) fail("failed", `Pull request for ${head} could not be read back.`);
              return { number, url: String(pull.html_url ?? "") };
            },
          );
          outcomes.push({ head, base, action: "created", number: created.number, url: created.url });
        }
        return outcomes;
      }),

    getChecks: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const number = Math.trunc(request.number);
        if (!(number > 0)) fail("failed", "Invalid pull request number.");
        return await withTransport(
          state,
          repository,
          async () => {
            // `gh pr checks` exits 8 while checks are pending and 1 when some failed; JSON is still printed.
            try {
              const out = await gh(
                state,
                repository,
                ["pr", "checks", String(number), repoArg(repository), `--json=${CHECK_JSON_FIELDS}`],
                [0, 1, 8],
              );
              if (!out.trim().startsWith("[")) return [];
              return parseJson<Array<Record<string, unknown>>>(out, "check list").map((raw) => ({
                name: String(raw.name ?? ""),
                workflow: stringOrNull(raw.workflow),
                state: toCheckState(raw.bucket ?? raw.state),
                link: stringOrNull(raw.link),
                startedAt: stringOrNull(raw.startedAt),
                completedAt: stringOrNull(raw.completedAt),
                description: stringOrNull(raw.description),
              }));
            } catch (error) {
              if (error instanceof GitHubFailure && /no checks reported/i.test(error.error.message)) return [];
              throw error;
            }
          },
          async (token) => {
            const pr = await rest<Record<string, unknown>>(repository, token, `${repoPath(repository)}/pulls/${number}`);
            const sha = String((pr.head as { sha?: unknown } | undefined)?.sha ?? "");
            if (!/^[0-9a-f]{40,64}$/.test(sha)) return [];
            const runs = await rest<{ check_runs?: Array<Record<string, unknown>> }>(
              repository,
              token,
              `${repoPath(repository)}/commits/${sha}/check-runs?per_page=100`,
            );
            const statuses = await rest<{ statuses?: Array<Record<string, unknown>> }>(
              repository,
              token,
              `${repoPath(repository)}/commits/${sha}/status`,
            );
            const checks: GitHubCheck[] = (runs.check_runs ?? []).map((raw) => ({
              name: String(raw.name ?? ""),
              workflow: stringOrNull((raw.app as { name?: unknown } | undefined)?.name),
              state: restCheckRunState(raw.status, raw.conclusion),
              link: stringOrNull(raw.html_url),
              startedAt: stringOrNull(raw.started_at),
              completedAt: stringOrNull(raw.completed_at),
              description: stringOrNull((raw.output as { title?: unknown } | undefined)?.title),
            }));
            for (const raw of statuses.statuses ?? []) {
              checks.push({
                name: String(raw.context ?? ""),
                workflow: null,
                state: restStatusState(raw.state),
                link: stringOrNull(raw.target_url),
                startedAt: stringOrNull(raw.created_at),
                completedAt: stringOrNull(raw.updated_at),
                description: stringOrNull(raw.description),
              });
            }
            return checks;
          },
        );
      }),

    getReviewThreads: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const data = await githubGraphql(state, repository, REVIEW_THREADS_QUERY, { owner: repository.owner, name: repository.repo, number }, "pull request review threads");
        const repositoryData = data.repository;
        if (!isRecord(repositoryData)) return fail("not-found", "The pull request repository was not found on GitHub.");
        const pullRequest = repositoryData.pullRequest;
        if (!isRecord(pullRequest)) return fail("not-found", `Pull request #${number} was not found on GitHub.`);
        const connection = pullRequest.reviewThreads;
        const headCommit = stringOrNull(pullRequest.headRefOid)?.toLowerCase() ?? "";
        if (!isRecord(connection) || !Array.isArray(connection.nodes) || !COMMIT_SHA_PATTERN.test(headCommit)) {
          return fail("failed", "GitHub returned unreadable review threads.");
        }
        const threads = connection.nodes.flatMap((value): GitHubReviewThread[] => {
          if (!isRecord(value) || typeof value.path !== "string") return [];
          const commentsConn = isRecord(value.comments) ? value.comments : null;
          const commentNodes = commentsConn && Array.isArray(commentsConn.nodes) ? commentsConn.nodes.filter(isRecord) : [];
          const mappedComments = commentNodes.flatMap((node) => {
            if (typeof node.body !== "string" || typeof node.url !== "string") return [];
            const author = isRecord(node.author) ? stringOrNull(node.author.login) : null;
            const originalCommit = isRecord(node.originalCommit) ? stringOrNull(node.originalCommit.oid)?.toLowerCase() ?? null : null;
            return [{
              id: String(node.databaseId ?? ""),
              author,
              body: node.body,
              url: node.url,
              ...(typeof node.createdAt === "string" ? { createdAt: node.createdAt } : {}),
              originalCommit,
            }];
          });
          const first = mappedComments[0] ?? null;
          const totalComments = commentsConn && typeof commentsConn.totalCount === "number" ? commentsConn.totalCount : mappedComments.length;
          return [{
            ...(typeof value.id === "string" ? { id: value.id } : {}),
            isResolved: value.isResolved === true,
            ...(typeof value.isOutdated === "boolean" ? { isOutdated: value.isOutdated } : {}),
            resolvedBy: isRecord(value.resolvedBy) ? stringOrNull(value.resolvedBy.login) : null,
            path: value.path,
            ...(typeof value.line === "number" && Number.isSafeInteger(value.line) ? { line: value.line } : {}),
            originalLine: typeof value.originalLine === "number" && Number.isSafeInteger(value.originalLine) ? value.originalLine : null,
            comment: first
              ? { id: first.id, author: first.author, body: first.body, url: first.url, originalCommit: first.originalCommit }
              : null,
            ...(mappedComments.length > 0 ? { comments: mappedComments } : {}),
            ...(totalComments > mappedComments.length ? { moreComments: true } : {}),
          }];
        });
        return {
          number,
          title: typeof pullRequest.title === "string" ? pullRequest.title : "",
          headCommit,
          threads,
          truncated: typeof connection.totalCount === "number" && connection.totalCount > threads.length,
        };
      }),

    getConversationCommentIds: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const number = Math.trunc(request.number);
        if (!(number > 0)) fail("failed", "Invalid pull request number.");
        const path = `${repoPath(repository)}/issues/${number}/comments?per_page=100`;
        const raw = await withTransport(
          state,
          repository,
          async () =>
            parseJson<Array<Record<string, unknown>>>(
              await gh(state, repository, ["api", `--hostname=${repository.host}`, path.slice(1)]),
              "conversation comment list",
            ),
          async (token) => await rest<Array<Record<string, unknown>>>(repository, token, path),
        );
        return (Array.isArray(raw) ? raw : []).flatMap((item) => (isRecord(item) && typeof item.id === "number" ? [item.id] : []));
      }),

    getConversationComments: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const number = requirePullRequestNumber(request.number);
        const path = `${repoPath(repository)}/issues/${number}/comments?per_page=100`;
        const raw = await withTransport(
          state,
          repository,
          async () =>
            parseJson<Array<Record<string, unknown>>>(
              await gh(state, repository, ["api", `--hostname=${repository.host}`, path.slice(1)]),
              "conversation comment list",
            ),
          async (token) => await rest<Array<Record<string, unknown>>>(repository, token, path),
        );
        return (Array.isArray(raw) ? raw : []).flatMap((item): GitHubConversationComment[] => {
          if (!isRecord(item) || typeof item.id !== "number") return [];
          return [{
            id: item.id,
            author: isRecord(item.user) ? stringOrNull(item.user.login) : null,
            body: typeof item.body === "string" ? item.body : "",
            createdAt: typeof item.created_at === "string" ? item.created_at : "",
            url: typeof item.html_url === "string" ? item.html_url : "",
          }];
        });
      }),

    commentOnPullRequest: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const body = request.body.trim();
        if (!body) fail("failed", "Write the comment first.");
        if (body.length > GITHUB_REVIEW_BODY_MAX_LENGTH) fail("failed", "The comment is too long.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const path = `${repoPath(repository)}/issues/${number}/comments`;
        const raw = await apiCall<Record<string, unknown>>(state, repository, "POST", path, { body });
        const id = Number(raw?.id);
        return { id: Number.isSafeInteger(id) ? id : 0 };
      }),

    replyToReviewThread: (request) =>
      guard(async () => {
        requirePullRequestNumber(request.number);
        const threadId = String(request.threadId ?? "").trim();
        if (!/^[A-Za-z0-9_=-]{8,200}$/u.test(threadId)) fail("failed", "Choose a review thread.");
        const body = request.body.trim();
        if (!body) fail("failed", "Write the reply first.");
        if (body.length > GITHUB_REVIEW_BODY_MAX_LENGTH) fail("failed", "The reply is too long.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const data = await githubGraphql(
          state,
          repository,
          "mutation($threadId:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body}){comment{id}}}",
          { threadId, body },
          "the review thread reply",
          ["threadId", "body"],
        );
        const comment = (data.addPullRequestReviewThreadReply as { comment?: { id?: unknown } | null } | null)?.comment;
        return { id: typeof comment?.id === "string" ? comment.id : "" };
      }),

    getReviewComments: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const number = Math.trunc(request.number);
        if (!(number > 0)) fail("failed", "Invalid pull request number.");
        const path = `${repoPath(repository)}/pulls/${number}/comments?per_page=100`;
        const raw = await withTransport(
          state,
          repository,
          async () =>
            parseJson<Array<Record<string, unknown>>>(
              await gh(state, repository, ["api", `--hostname=${repository.host}`, path.slice(1)]),
              "comment list",
            ),
          async (token) => await rest<Array<Record<string, unknown>>>(repository, token, path),
        );
        return (Array.isArray(raw) ? raw : []).map(mapReviewComment);
      }),

    getPullRequestReviewDiff: (request) => guard(async () => {
      const number = requirePullRequestNumber(request.number);
      const headSha = typeof request.headSha === "string" ? request.headSha.trim().toLowerCase() : "";
      if (!COMMIT_SHA_PATTERN.test(headSha)) fail("failed", "The reviewed head commit is not valid.");
      const state = await readRepoState(request.workspacePath);
      return (await readReviewDiff(state, requireRepository(state), number, headSha)).diff;
    }),

    viewRemoteItem: (request) =>
      guard(async () => {
        const ref = parseGitHubItemUrl(request.url);
        if (!ref) return fail("failed", "Use a pull request or issue URL such as https://github.com/owner/repo/pull/12.");
        const repository: GitHubRepositoryRef = { host: ref.host, owner: ref.owner, repo: ref.repo, remoteName: "origin", isEnterprise: ref.host !== "github.com" };
        // A saved token for this host, else no authentication; never a token from the environment.
        const token = await loadToken(ref.host);
        const base = `${repoPath(repository)}/${ref.kind === "pull" ? "pulls" : "issues"}/${ref.number}`;
        const raw = await rest<Record<string, unknown>>(repository, token, base).catch((error: unknown) => {
          if (token === null && error instanceof GitHubFailure && error.error.code === "not-found") {
            fail("not-found", `${ref.owner}/${ref.repo}#${ref.number} was not found. A private repository needs a token saved in the Git pane.`);
          }
          throw error;
        });
        if (!isRecord(raw)) fail("failed", "GitHub returned an unexpected item.");
        const cap = 50;
        const listed = async (path: string): Promise<Record<string, unknown>[]> => {
          const items = await rest<unknown>(repository, token, `${path}?per_page=${cap}`);
          return Array.isArray(items) ? items.filter(isRecord) : [];
        };
        const issueComments = await listed(`${repoPath(repository)}/issues/${ref.number}/comments`);
        const reviewComments = ref.kind === "pull" ? await listed(`${base}/comments`) : [];
        const toComment = (item: Record<string, unknown>): GitHubRemoteItemComment => ({
          author: isRecord(item.user) ? stringOrNull(item.user.login) : null,
          body: typeof item.body === "string" ? item.body : "",
          createdAt: String(item.created_at ?? ""),
          ...(typeof item.path === "string" ? { path: item.path } : {}),
          ...(typeof item.line === "number" ? { line: item.line } : {}),
        });
        const all = [...issueComments, ...reviewComments].map(toComment).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const diff = ref.kind === "pull" ? await restDiff(repository, token, base) : undefined;
        const user = isRecord(raw.user) ? raw.user : {};
        const head = isRecord(raw.head) ? raw.head : {};
        const baseRef = isRecord(raw.base) ? raw.base : {};
        const rawState = raw.merged_at ? "merged" : raw.draft === true ? "draft" : String(raw.state ?? "open");
        return {
          ref,
          url: String(raw.html_url ?? request.url),
          title: String(raw.title ?? ""),
          body: typeof raw.body === "string" ? raw.body : "",
          state: rawState,
          author: stringOrNull(user.login),
          labels: Array.isArray(raw.labels) ? raw.labels.filter(isRecord).map((label) => String(label.name ?? "")).filter(Boolean) : [],
          createdAt: String(raw.created_at ?? ""),
          updatedAt: String(raw.updated_at ?? ""),
          comments: all.slice(0, 100),
          commentsTruncated: all.length > 100 || issueComments.length >= cap || reviewComments.length >= cap,
          ...(ref.kind === "pull" ? { head: String(head.ref ?? ""), base: String(baseRef.ref ?? ""), ...(diff ? { diff } : {}) } : {}),
          checkoutOffered: ref.kind === "pull",
        } satisfies GitHubRemoteItem;
      }),

    getPullRequestDiff: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const number = requirePullRequestNumber(request.number);
        const path = `${repoPath(repository)}/pulls/${number}`;
        return await withTransport(
          state,
          repository,
          async () => ({
            text: await gh(state, repository, ["pr", "diff", String(number), repoArg(repository)], [0], GH_PR_DIFF_MAX_BYTES),
            truncated: false,
          }),
          async (token) => await restDiff(repository, token, path),
        );
      }),

    getPullRequestDetails: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const number = requirePullRequestNumber(request.number);
        return await withTransport(
          state,
          repository,
          async () => {
            const raw = parseJson<Record<string, unknown>>(
              await gh(state, repository, ["pr", "view", String(number), repoArg(repository), `--json=${PR_DETAIL_JSON_FIELDS}`]),
              "pull request",
            );
            return {
              ...mapGhPullRequest(raw),
              headSha: stringOrNull(raw.headRefOid),
              baseSha: stringOrNull(raw.baseRefOid),
              mergeStateStatus: stringOrNull(raw.mergeStateStatus),
            };
          },
          async (token) => {
            const raw = await rest<Record<string, unknown>>(repository, token, `${repoPath(repository)}/pulls/${number}`);
            return {
              ...mapRestPullRequest(raw),
              mergeable: restMergeable(raw),
              headSha: stringOrNull((raw.head as { sha?: unknown } | undefined)?.sha),
              baseSha: stringOrNull((raw.base as { sha?: unknown } | undefined)?.sha),
              mergeStateStatus: restMergeStateStatus(raw),
            };
          },
        );
      }),

    getReviews: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const number = requirePullRequestNumber(request.number);
        const path = `${repoPath(repository)}/pulls/${number}/reviews?per_page=100`;
        const raw = await withTransport(
          state,
          repository,
          async () =>
            parseJson<Array<Record<string, unknown>>>(
              await gh(state, repository, ["api", `--hostname=${repository.host}`, path.slice(1)]),
              "review list",
            ),
          async (token) => await rest<Array<Record<string, unknown>>>(repository, token, path),
        );
        return (Array.isArray(raw) ? raw : [])
          .map(mapReview)
          .filter((review) => Number.isSafeInteger(review.id) && review.state !== "PENDING");
      }),

    getFailedRunLog: (request) =>
      guard(async () => {
        const runId = request.runId.trim();
        if (!/^\d{1,20}$/.test(runId)) fail("failed", "Invalid workflow run id.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        if (!(await isGhInstalled(state.repoRoot, repository.host))) {
          fail("gh-not-installed", "Failed-run logs need GitHub CLI.");
        }
        const out = await gh(
          state,
          repository,
          ["run", "view", runId, repoArg(repository), "--log-failed"],
          [0],
          FAILED_LOG_MAX_BYTES,
        );
        return redactGitHubSecrets(out);
      }),

    rerunWorkflowRun: (request) =>
      guard(async () => {
        const runId = request.runId.trim();
        if (!/^\d{1,20}$/.test(runId)) fail("failed", "Invalid workflow run id.");
        const failedOnly = request.failedOnly !== false;
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const transport = await chooseTransport(state, repository);
        if (transport.kind === "gh") {
          await gh(state, repository, [
            "run",
            "rerun",
            runId,
            repoArg(repository),
            ...(failedOnly ? ["--failed"] : []),
          ]);
        } else {
          const suffix = failedOnly ? "rerun-failed-jobs" : "rerun";
          await rest(repository, transport.token, `${repoPath(repository)}/actions/runs/${runId}/${suffix}`, {
            method: "POST",
          });
        }
        return { runId };
      }),

    mergePullRequest: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const headSha = request.headSha.trim();
        if (!/^[0-9a-f]{40,64}$/.test(headSha)) fail("failed", "The confirmed head commit is not valid.");
        const method = request.method;
        if (method !== "merge" && method !== "squash" && method !== "rebase") {
          fail("failed", "Choose merge, squash or rebase.");
        }
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        // Row 3050: with agent credits to remove, the message is sent explicitly; otherwise GitHub's default stands.
        const credits = request.removeAgentCredits === true && method !== "rebase"
          ? await planCreditRemoval(state, repository, number, method)
          : null;
        const override = credits && credits.removed.length > 0 ? credits.message : null;
        await withTransport(
          state,
          repository,
          async () => {
            await gh(state, repository, [
              "pr",
              "merge",
              String(number),
              repoArg(repository),
              `--${method}`,
              `--match-head-commit=${headSha}`,
              ...(override ? [`--subject=${override.subject}`, `--body=${override.body}`] : []),
            ]);
          },
          async (token) => {
            await rest(repository, token, `${repoPath(repository)}/pulls/${number}/merge`, {
              method: "PUT",
              body: {
                sha: headSha,
                merge_method: method,
                ...(override ? { commit_title: override.subject, commit_message: override.body } : {}),
              },
            });
          },
        );
        return { number, ...(override && credits ? { removedCredits: credits.removed } : {}) };
      }),

    enablePullRequestAutoMerge: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const headSha = request.headSha.trim().toLowerCase();
        if (!/^[0-9a-f]{40,64}$/.test(headSha)) fail("failed", "The confirmed head commit is not valid.");
        const method = request.method;
        if (method !== "merge" && method !== "squash" && method !== "rebase") {
          fail("failed", "Choose merge, squash or rebase.");
        }
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const transport = await chooseTransport(state, repository);
        if (transport.kind === "gh" && request.includeStack !== true) {
          await gh(state, repository, [
            "pr",
            "merge",
            String(number),
            repoArg(repository),
            "--auto",
            `--${method}`,
            `--match-head-commit=${headSha}`,
          ]);
        } else {
          const prId = await pullRequestNodeId(state, repository, number);
          const gqlMethod = method === "squash" ? "SQUASH" : method === "rebase" ? "REBASE" : "MERGE";
          const stackInput = request.includeStack === true ? ",includeStack:true" : "";
          await githubGraphql(
            state,
            repository,
            `mutation($id:ID!,$method:PullRequestMergeMethod!,$head:GitObjectID!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$method,expectedHeadOid:$head${stackInput}}){pullRequest{id}}}`,
            { id: prId, method: gqlMethod, head: headSha },
            request.includeStack === true ? "enabling native stack auto-merge" : "enabling auto-merge",
            ["id", "method", "head"],
          ).catch((error: unknown) => {
            if (request.includeStack === true && error instanceof Error && /includeStack/iu.test(error.message)) {
              fail("failed", "This GitHub host does not support native stack auto-merge.");
            }
            throw error;
          });
        }
        return { number };
      }),

    disablePullRequestAutoMerge: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const id = await pullRequestNodeId(state, repository, number);
        await githubGraphql(
          state, repository,
          "mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){pullRequest{id}}}",
          { id }, "disabling auto-merge", ["id"],
        );
        return { number };
      }),

    previewMergeMessage: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        if (request.method === "rebase") {
          return { applies: false, reason: "A rebase merge keeps the original commits, so there is no merge message to change.", subject: "", body: "", removed: [] };
        }
        const plan = await planCreditRemoval(state, repository, number, request.method);
        if (!plan) {
          return { applies: false, reason: "This repository uses a merge queue, which writes its own message, so nothing is removed.", subject: "", body: "", removed: [] };
        }
        return { applies: true, subject: plan.message.subject, body: plan.message.body, removed: plan.removed };
      }),

    revertPullRequest: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const read = await githubGraphql(
          state,
          repository,
          "query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){id merged title}}}",
          { o: repository.owner, r: repository.repo, n: number },
          "the pull request to revert",
          ["o", "r"],
        );
        const pr = (read.repository as { pullRequest?: { id?: unknown; merged?: unknown; title?: unknown } | null } | null)?.pullRequest;
        if (!pr || typeof pr.id !== "string") fail("failed", `Pull request #${number} was not found.`);
        if (pr.merged !== true) fail("failed", `Pull request #${number} is not merged, so it cannot be reverted.`);
        // One mutation, no retry: a forge error is shown as it is.
        const done = await githubGraphql(
          state,
          repository,
          "mutation($id:ID!){revertPullRequest(input:{pullRequestId:$id}){revertPullRequest{number url title}}}",
          { id: pr.id },
          "the revert pull request",
          ["id"],
        );
        const created = (done.revertPullRequest as { revertPullRequest?: { number?: unknown; url?: unknown; title?: unknown } | null } | null)?.revertPullRequest;
        const createdNumber = Number(created?.number);
        if (!Number.isSafeInteger(createdNumber) || createdNumber <= 0 || typeof created?.url !== "string") {
          fail("failed", "GitHub did not return the revert pull request.");
        }
        return { number: createdNumber, url: created.url, title: typeof created.title === "string" ? created.title : `Revert #${number}` };
      }),

    findMergedPullRequestForBranch: (request) =>
      guard(async () => {
        const branch = request.branch.trim();
        const headSha = request.headSha.trim();
        if (!branch || branch.startsWith("-") || /\s/u.test(branch) || !COMMIT_SHA_PATTERN.test(headSha)) return null;
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const remoteHead = await gitOut(state.repoRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
        const defaultBranch = remoteHead.ok && remoteHead.out ? remoteHead.out.replace(/^origin\//u, "") : "main";
        const merged = await withTransport(
          state,
          repository,
          async () => {
            const out = await gh(
              state,
              repository,
              ["pr", "list", repoArg(repository), `--head=${branch}`, "--state=merged", "--limit=20", "--json=number,headRefOid,baseRefName"],
              [0],
              1_048_576,
            );
            if (!out.trim()) return [];
            return parseJson<Array<Record<string, unknown>>>(out, "pull request list").map((raw) => ({
              number: Math.trunc(Number(raw.number)),
              head: String(raw.headRefOid ?? ""),
              base: String(raw.baseRefName ?? ""),
            }));
          },
          async (token) => {
            const list = await rest<Array<Record<string, unknown>>>(
              repository,
              token,
              `${repoPath(repository)}/pulls?head=${encodeURIComponent(`${repository.owner}:${branch}`)}&state=closed&per_page=20`,
            );
            return list
              .filter((raw) => raw.merged_at)
              .map((raw) => ({
                number: Math.trunc(Number(raw.number)),
                head: String((raw.head as { sha?: unknown } | undefined)?.sha ?? ""),
                base: String((raw.base as { ref?: unknown } | undefined)?.ref ?? ""),
              }));
          },
        );
        const hit = merged.find((entry) => entry.number > 0 && entry.head === headSha && entry.base === defaultBranch);
        return hit ? { number: hit.number, base: hit.base } : null;
      }),

    createPrivateRepository: (request) =>
      guard(async () => {
        const name = request.name.trim();
        if (!/^[A-Za-z0-9._-]{1,100}$/u.test(name) || name.startsWith("-") || name.endsWith(".git")) fail("failed", "Use a repository name of letters, digits, '.', '_' and '-'.");
        const description = (request.description ?? "").trim().slice(0, 350);
        const host = (request.host ?? "github.com").toLowerCase();
        if (!(await isGhInstalled(request.workspacePath, host))) fail("gh-not-installed", "Creating a repository needs GitHub CLI. Install it and sign in with `gh auth login`.");
        const result = await run(ghCommand, ["repo", "create", name, "--private", ...(description ? [`--description=${description}`] : [])], {
          cwd: request.workspacePath,
          env: await ghEnv(host),
          timeoutMs: GH_TIMEOUT_MS,
        });
        if (result.notFound) fail("gh-not-installed", "GitHub CLI is not installed.");
        if (result.timedOut) fail("network", "GitHub CLI did not respond in time.");
        if ((result.exitCode ?? -1) !== 0) throw new GitHubFailure(classifyGhFailure(result.stderr || result.stdout, result.exitCode));
        const url = /https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+/u.exec(result.stdout)?.[0] ?? (process.env.ORVLET_TEST_ALLOW_FILE_REMOTE === "1" ? /file:\/\/\S+/u.exec(result.stdout)?.[0] : undefined);
        if (!url) fail("failed", "GitHub CLI did not report the new repository's address.");
        return { url: redactGitHubSecrets(url) };
      }),

    readLinkedPullRequest: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const state = await readRepoState(request.workspacePath);
        const own = requireRepository(state);
        const segment = /^[A-Za-z0-9._-]{1,100}$/u;
        const host = (request.host ?? own.host).toLowerCase();
        if (host !== own.host.toLowerCase()) fail("failed", "A linked pull request must be on the same host as this project.");
        const owner = request.owner ?? own.owner;
        const repo = request.repo ?? own.repo;
        if (!segment.test(owner) || !segment.test(repo)) fail("failed", "Use a valid repository name.");
        const repository: GitHubRepositoryRef = { ...own, host: own.host, owner, repo };
        const map = (raw: Record<string, unknown>): GitHubLinkedPullRequestFacts => {
          const pull = mapGhPullRequest(raw);
          return {
            host: own.host.toLowerCase(),
            owner,
            repo,
            number: pull.number,
            url: pull.url || `https://${own.host}/${owner}/${repo}/pull/${number}`,
            title: pull.title,
            headRefName: pull.headRefName,
            baseRefName: pull.baseRefName,
            state: pull.state,
          };
        };
        return await withTransport(
          state,
          repository,
          async () =>
            map(
              parseJson<Record<string, unknown>>(
                await gh(state, repository, ["pr", "view", String(number), repoArg(repository), "--json=number,title,state,url,baseRefName,headRefName"]),
                "pull request",
              ),
            ),
          async (token) => {
            const raw = await rest<Record<string, unknown>>(repository, token, `${repoPath(repository)}/pulls/${number}`);
            const mapped = mapRestPullRequest(raw);
            return map({ ...mapped, state: mapped.state });
          },
        );
      }),

    retargetPullRequestBase: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const base = typeof request.base === "string" ? request.base.trim() : "";
        if (!base || base.length > 1024 || base.startsWith("-") || /\s/u.test(base) || base.includes("\0")) {
          fail("failed", "Choose a valid base branch.");
        }
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        await withTransport(
          state,
          repository,
          async () => {
            await gh(state, repository, ["pr", "edit", String(number), repoArg(repository), `--base=${base}`]);
          },
          async (token) => {
            await rest(repository, token, `${repoPath(repository)}/pulls/${number}`, { method: "PATCH", body: { base } });
          },
        );
        return { number, base };
      }),

    rebasePullRequestBranch: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const path = `${repoPath(repository)}/pulls/${number}/update-branch`;
        await withTransport(
          state,
          repository,
          async () => {
            await gh(state, repository, ["api", "--method=PUT", `--hostname=${repository.host}`, path.slice(1), "-f", "update_method=rebase"]);
          },
          async (token) => {
            await rest(repository, token, path, { method: "PUT", body: { update_method: "rebase" } });
          },
        );
        return { number };
      }),

    replyToReviewComment: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const commentId = Math.trunc(request.commentId);
        if (!(commentId > 0)) fail("failed", "Choose a review comment to reply to.");
        const body = request.body.trim();
        if (!body) fail("failed", "Write the reply first.");
        if (body.length > GITHUB_REVIEW_BODY_MAX_LENGTH) fail("failed", "The reply is too long.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const path = `${repoPath(repository)}/pulls/${number}/comments/${commentId}/replies`;
        const transport = await chooseTransport(state, repository);
        // A write selects one transport once; a failure never triggers a second POST.
        const raw =
          transport.kind === "gh"
            ? parseJson<Record<string, unknown>>(
                await gh(state, repository, ["api", "--method=POST", `--hostname=${repository.host}`, path.slice(1), "--input", "-"], [0], undefined, JSON.stringify({ body })),
                "reply",
              )
            : await rest<Record<string, unknown>>(repository, transport.token, path, { method: "POST", body: { body } });
        const id = Number(raw?.id);
        return { id: Number.isSafeInteger(id) ? id : 0 };
      }),

    searchLabels: (request) =>
      guard(async () => {
        const query = String(request.query ?? "").trim().toLowerCase();
        if (query.length > 100) fail("failed", "The label search is too long.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const found: GitHubLabelCandidate[] = [];
        for (let page = 1; page <= 5; page += 1) {
          const raw = await apiCall<unknown[]>(state, repository, "GET", `${repoPath(repository)}/labels?per_page=100&page=${page}`);
          const rows = Array.isArray(raw) ? raw.filter(isRecord) : [];
          for (const row of rows) {
            const name = stringOrNull(row.name);
            if (!name) continue;
            if (query && !name.toLowerCase().includes(query)) continue;
            found.push({ name, color: stringOrNull(row.color) ?? "", description: stringOrNull(row.description) ?? "" });
          }
          if (rows.length < 100) break;
        }
        return found.slice(0, 50);
      }),

    setPullRequestLabel: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const label = String(request.label ?? "").trim();
        if (!label || label.length > 50 || /[\u0000\r\n]/u.test(label)) fail("failed", "Choose a label of at most 50 characters.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const base = `${repoPath(repository)}/issues/${number}/labels`;
        const raw = request.present === true
          ? await apiCall<unknown[]>(state, repository, "POST", base, { labels: [label] })
          : await apiCall<unknown[]>(state, repository, "DELETE", `${base}/${encodeURIComponent(label)}`);
        const labels = (Array.isArray(raw) ? raw : []).filter(isRecord).map((row) => stringOrNull(row.name)).filter((name): name is string => name !== null);
        return { number, labels };
      }),

    reactToReviewComment: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const commentId = Math.trunc(request.commentId);
        if (!(commentId > 0)) fail("failed", "Choose a review comment to react to.");
        if (!(GITHUB_REACTION_CONTENTS as readonly string[]).includes(request.content)) fail("failed", "Choose a reaction GitHub supports.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        void number;
        await apiCall(state, repository, "POST", `${repoPath(repository)}/pulls/comments/${commentId}/reactions`, { content: request.content });
        return { commentId, content: request.content };
      }),

    setReviewThreadResolved: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const threadId = String(request.threadId ?? "");
        if (!/^[A-Za-z0-9_=-]{8,200}$/u.test(threadId)) fail("failed", "Choose a review thread.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        // Verify the GraphQL node belongs to this exact repository and pull request before mutating (#3290).
        const ownership = await githubGraphql(
          state,
          repository,
          "query($threadId:ID!){node(id:$threadId){... on PullRequestReviewThread{id pullRequest{number repository{nameWithOwner}}}}}",
          { threadId },
          "the review thread",
          ["threadId"],
        );
        const node = isRecord(ownership.node) ? ownership.node : null;
        const threadPr = node && isRecord(node.pullRequest) ? node.pullRequest : null;
        const threadRepo = threadPr && isRecord(threadPr.repository) ? threadPr.repository : null;
        const ownerRepo = stringOrNull(threadRepo?.nameWithOwner)?.toLowerCase();
        const expectedRepo = `${repository.owner}/${repository.repo}`.toLowerCase();
        if (threadPr?.number !== number || ownerRepo !== expectedRepo) {
          fail("failed", "That review thread does not belong to this pull request.");
        }
        await githubGraphql(
          state,
          repository,
          request.resolved === true
            ? "mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}"
            : "mutation($threadId:ID!){unresolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}",
          { threadId },
          "the review thread",
          ["threadId"],
        );
        return { threadId, resolved: request.resolved === true };
      }),

    toggleDescriptionCheckbox: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const index = Math.trunc(request.index);
        if (!(index >= 0)) fail("failed", "Choose a checkbox.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const path = `${repoPath(repository)}/pulls/${number}`;
        const current = await apiCall<Record<string, unknown>>(state, repository, "GET", path);
        const body = typeof current?.body === "string" ? current.body : "";
        const normalize = (value: string) => value.replace(/\r\n/gu, "\n");
        if (normalize(body) !== normalize(String(request.expectedBody ?? ""))) {
          fail("failed", "The description changed on GitHub since you opened it. Refresh and tick the box again.");
        }
        const next = setDescriptionCheckbox(body, index, request.checked === true);
        if (next === null) fail("failed", "That checkbox is no longer in the description.");
        if (next.length > GITHUB_PULL_REQUEST_BODY_MAX_LENGTH) fail("failed", "The description is too long.");
        await apiCall(state, repository, "PATCH", path, { body: next });
        return { number, body: next };
      }),

    closePullRequests: (request) =>
      guard(async () => {
        const numbers = [...new Set((Array.isArray(request.numbers) ? request.numbers : []).map((n) => requirePullRequestNumber(n)))];
        if (numbers.length === 0) fail("failed", "Choose at least one pull request.");
        if (numbers.length > 50) fail("failed", "Close at most 50 pull requests at a time.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const outcomes: GitHubClosePullRequestsOutcome[] = [];
        for (const number of numbers) {
          try {
            await apiCall(state, repository, "PATCH", `${repoPath(repository)}/pulls/${number}`, { state: "closed" });
            outcomes.push({ number, ok: true });
          } catch (error) {
            outcomes.push({ number, ok: false, error: error instanceof GitHubFailure ? error.error.message : "GitHub refused the request." });
          }
        }
        return outcomes;
      }),

    listWaitingWorkflowRuns: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const pull = await apiCall<Record<string, unknown>>(state, repository, "GET", `${repoPath(repository)}/pulls/${number}`);
        const head = isRecord(pull?.head) ? stringOrNull(pull.head.sha) : null;
        if (!head) return [];
        const raw = await apiCall<Record<string, unknown>>(state, repository, "GET", `${repoPath(repository)}/actions/runs?status=action_required&head_sha=${encodeURIComponent(head)}&per_page=50`);
        const runs = Array.isArray(raw?.workflow_runs) ? raw.workflow_runs.filter(isRecord) : [];
        const result: GitHubWaitingWorkflowRun[] = [];
        for (const run of runs) {
          const id = Number(run.id);
          if (!Number.isSafeInteger(id) || id <= 0) continue;
          result.push({
            id,
            name: stringOrNull(run.name) ?? "Workflow",
            actor: isRecord(run.actor) ? (stringOrNull(run.actor.login) ?? "") : "",
            headSha: stringOrNull(run.head_sha) ?? head,
            url: stringOrNull(run.html_url) ?? "",
          });
        }
        return result;
      }),

    approveWorkflowRun: (request) =>
      guard(async () => {
        const runId = Math.trunc(request.runId);
        if (!(runId > 0)) fail("failed", "Choose a workflow run.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        await apiCall(state, repository, "POST", `${repoPath(repository)}/actions/runs/${runId}/approve`);
        return { runId };
      }),

    probeAuth: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const host = state.repository?.host ?? "github.com";
        const result = await run(ghCommand, ["auth", "status", "--hostname", host], {
          cwd: state.repoRoot,
          env: await ghEnv(host),
          timeoutMs: AUTH_PROBE_TIMEOUT_MS,
        });
        const output = redactGitHubSecrets(`${result.stdout}\n${result.stderr}`.trim()).slice(0, 4_000);
        const timeoutSeconds = AUTH_PROBE_TIMEOUT_MS / 1_000;
        if (result.notFound) return { state: "missing", output: "GitHub CLI (gh) is not installed.", timeoutSeconds } as GitHubAuthProbe;
        if (result.timedOut) return { state: "unknown", output: `gh auth status did not answer within ${timeoutSeconds} seconds.`, timeoutSeconds } as GitHubAuthProbe;
        return { state: result.exitCode === 0 ? "signed-in" : "signed-out", output, timeoutSeconds } as GitHubAuthProbe;
      }),

    markPullRequestReady: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        await withTransport(
          state,
          repository,
          async () => {
            await gh(state, repository, ["pr", "ready", String(number), repoArg(repository)]);
          },
          async () => fail("failed", "Marking a pull request ready needs GitHub CLI signed in (gh auth login)."),
        );
        return { number };
      }),

    markPullRequestDraft: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const transport = await chooseTransport(state, repository);
        if (transport.kind === "gh") {
          await gh(state, repository, ["pr", "ready", String(number), "--undo", repoArg(repository)]);
        } else {
          const read = await githubGraphql(
            state,
            repository,
            PULL_REQUEST_ID_QUERY,
            { owner: repository.owner, name: repository.repo, number },
            "the pull request id",
          );
          const prId = (read.repository as { pullRequest?: { id?: unknown } | null } | null)?.pullRequest?.id;
          if (typeof prId !== "string") fail("not-found", `Pull request #${number} was not found.`);
          await githubGraphql(
            state,
            repository,
            "mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){pullRequest{id}}}",
            { id: prId },
            "converting pull request to draft",
            ["id"],
          );
        }
        return { number };
      }),

    reopenPullRequest: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        await withTransport(
          state,
          repository,
          async () => {
            await gh(state, repository, ["pr", "reopen", String(number), repoArg(repository)]);
          },
          async (token) => {
            await rest(repository, token, `${repoPath(repository)}/pulls/${number}`, { method: "PATCH", body: { state: "open" } });
          },
        );
        return { number };
      }),

    deleteRemoteBranch: (request) =>
      guard(async () => {
        const branch = request.branch.trim();
        if (!branch || branch.startsWith("-") || branch.includes("..") || /[\s~^:?*[\\]/.test(branch) || branch.endsWith("/") || branch.endsWith(".lock")) {
          fail("failed", "Choose a valid branch name.");
        }
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const refPath = `${repoPath(repository)}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
        await withTransport(
          state,
          repository,
          async () => {
            await gh(state, repository, ["api", "--method=DELETE", `${refPath.replace(/^\//, "")}`]);
          },
          async (token) => {
            await rest(repository, token, refPath, { method: "DELETE" });
          },
        );
        return { branch };
      }),

    getMergeOptions: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const toOptions = (raw: Record<string, unknown>): GitHubMergeOptions => {
          const methods: GitHubMergeOptions["methods"] = [];
          if (raw.squashMergeAllowed === true || raw.allow_squash_merge === true) methods.push("squash");
          if (raw.mergeCommitAllowed === true || raw.allow_merge_commit === true) methods.push("merge");
          if (raw.rebaseMergeAllowed === true || raw.allow_rebase_merge === true) methods.push("rebase");
          return { methods, deleteBranchOnMerge: raw.deleteBranchOnMerge === true || raw.delete_branch_on_merge === true };
        };
        return await withTransport(
          state,
          repository,
          async () =>
            toOptions(
              parseJson<Record<string, unknown>>(
                await gh(state, repository, ["repo", "view", `${repository.owner}/${repository.repo}`, "--json=squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed,deleteBranchOnMerge"]),
                "merge options",
              ),
            ),
          async (token) => toOptions(await rest<Record<string, unknown>>(repository, token, repoPath(repository))),
        );
      }),

    submitReview: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const event = request.event;
        if (!REVIEW_EVENTS.has(event)) fail("failed", "Choose Approve, Comment or Request changes.");
        const body = typeof request.body === "string" ? request.body : "";
        if (body.length > GITHUB_REVIEW_BODY_MAX_LENGTH) fail("failed", "The review is too long.");
        if (event !== "APPROVE" && !body.trim()) fail("failed", "Write a review comment first.");
        const headSha = typeof request.headSha === "string" ? request.headSha.trim().toLowerCase() : "";
        if (!COMMIT_SHA_PATTERN.test(headSha)) fail("failed", "The reviewed head commit is not valid.");
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const parsedComments = gitHubReviewInlineCommentsSchema.safeParse(request.comments === undefined ? [] : request.comments);
        if (!parsedComments.success) fail("failed", "The inline review comments are not valid.");
        const comments = parsedComments.data;
        let transport: Transport;
        if (comments.length > 0) {
          const reviewed = await readReviewDiff(state, repository, number, headSha);
          const diff = reviewed.diff;
          transport = reviewed.transport;
          for (const comment of comments) {
            const file = diff.files.find((entry) => entry.path === comment.path);
            if (
              !file ||
              !hasReviewTarget(file.patch, comment.line, comment.side) ||
              (comment.start_line !== undefined &&
                !hasReviewTarget(file.patch, comment.start_line, comment.start_side ?? comment.side))
            ) {
              fail("failed", "An inline comment does not target a returned diff line.");
            }
          }
        } else {
          transport = await requireReviewHead(state, repository, number, headSha);
        }
        const payload = { event, commit_id: headSha, body, comments };
        const path = `${repoPath(repository)}/pulls/${number}/reviews`;
        // A write selects one transport once; failures never trigger a second POST.
        const raw = transport.kind === "gh"
          ? parseJson<Record<string, unknown>>(await gh(state, repository,
              ["api", "--method=POST", `--hostname=${repository.host}`, path.slice(1), "--input", "-"],
              [0], undefined, JSON.stringify(payload)), "review")
          : await rest<Record<string, unknown>>(repository, transport.token, path, { method: "POST", body: payload });
        const id = Number(raw?.id);
        return {
          id: Number.isSafeInteger(id) ? id : 0,
          state: String(raw?.state ?? event),
          url: stringOrNull(raw?.html_url),
        };
      }),

    saveToken: (request) =>
      guard(async () => {
        const token = request.token.trim();
        if (!token || /\s/.test(token)) fail("failed", "Paste a single GitHub token.");
        const store = options?.credentialStore;
        if (!store) return fail("failed", "Secure credential storage is not available on this host.");
        const host = request.host?.trim().toLowerCase() || requireRepository(await readRepoState(request.workspacePath)).host;
        // The credential service fails closed when OS-backed encryption is unavailable.
        await store.save(tokenKey(host), token);
        return { host };
      }),

    clearToken: (request) =>
      guard(async () => {
        const store = options?.credentialStore;
        if (!store) return fail("failed", "Secure credential storage is not available on this host.");
        const host = request.host?.trim().toLowerCase() || requireRepository(await readRepoState(request.workspacePath)).host;
        await store.delete(tokenKey(host));
        return { host };
      }),

    viewPullRequestForCheckout: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const reference = parsePullRequestReference(request.pullRequest, repository);
        if (!reference.ok) return fail("failed", reference.message);
        if (!(await isGhInstalled(state.repoRoot, repository.host))) {
          return fail("gh-not-installed", "Checking out a pull request needs GitHub CLI (gh).");
        }
        const raw = parseJson<Record<string, unknown>>(
          await gh(state, repository, [
            "pr",
            "view",
            String(reference.number),
            repoArg(repository),
            `--json=${CHECKOUT_JSON_FIELDS}`,
          ]),
          "pull request",
        );
        const author = raw.author as { login?: unknown } | null | undefined;
        const files = Array.isArray(raw.files) ? (raw.files as Array<Record<string, unknown>>) : [];
        return {
          repository,
          number: numberOrZero(raw.number) || reference.number,
          title: String(raw.title ?? ""),
          body: typeof raw.body === "string" ? raw.body : "",
          url: String(raw.url ?? ""),
          state: toPrState(raw.state),
          author: stringOrNull(author?.login),
          headRefName: String(raw.headRefName ?? ""),
          headRefOid: stringOrNull(raw.headRefOid),
          baseRefName: String(raw.baseRefName ?? ""),
          additions: numberOrZero(raw.additions),
          deletions: numberOrZero(raw.deletions),
          changedFiles: numberOrZero(raw.changedFiles) || files.length,
          files: files
            .filter((file) => typeof file.path === "string" && file.path.length > 0)
            .map((file) => ({
              path: String(file.path),
              additions: numberOrZero(file.additions),
              deletions: numberOrZero(file.deletions),
            })),
        };
      }),

    viewPullRequestForGitCheckout: (request) =>
      guard(async () => {
        const state = await readRepoState(request.workspacePath);
        const repository = requireRepository(state);
        const reference = parsePullRequestReference(request.pullRequest, repository);
        if (!reference.ok) return fail("failed", reference.message);
        // A saved token for this host, else no authentication at all; never a token from the environment.
        const token = await loadToken(repository.host);
        const base = `${repoPath(repository)}/pulls/${reference.number}`;
        let raw: Record<string, unknown>;
        let files: unknown;
        try {
          raw = await rest<Record<string, unknown>>(repository, token, base);
          files = await rest<unknown>(repository, token, `${base}/files?per_page=100`);
        } catch (error) {
          if (token === null && error instanceof GitHubFailure && error.error.code === "not-found") {
            fail(
              "not-found",
              `Pull request #${reference.number} was not found in ${repository.owner}/${repository.repo}. A private repository needs GitHub CLI signed in, or a token saved in the Git pane.`,
            );
          }
          throw error;
        }
        if (!isRecord(raw)) fail("failed", "GitHub returned an unexpected pull request.");
        const head = isRecord(raw.head) ? raw.head : {};
        const baseRef = isRecord(raw.base) ? raw.base : {};
        const user = isRecord(raw.user) ? raw.user : {};
        const fileList = Array.isArray(files) ? (files as unknown[]).filter(isRecord) : [];
        const headSha = stringOrNull(head.sha);
        return {
          repository,
          number: numberOrZero(raw.number) || reference.number,
          title: String(raw.title ?? ""),
          body: typeof raw.body === "string" ? raw.body : "",
          url: String(raw.html_url ?? ""),
          state: toPrState(raw.state, raw.merged_at),
          author: stringOrNull(user.login),
          headRefName: String(head.ref ?? ""),
          headRefOid: headSha && COMMIT_SHA_PATTERN.test(headSha.toLowerCase()) ? headSha.toLowerCase() : null,
          baseRefName: String(baseRef.ref ?? ""),
          additions: numberOrZero(raw.additions),
          deletions: numberOrZero(raw.deletions),
          changedFiles: numberOrZero(raw.changed_files) || fileList.length,
          files: fileList
            .filter((file) => typeof file.filename === "string" && file.filename.length > 0)
            .map((file) => ({
              path: String(file.filename),
              additions: numberOrZero(file.additions),
              deletions: numberOrZero(file.deletions),
            })),
        };
      }),

    checkoutPullRequestHead: (request) =>
      guard(async () => {
        const number = requirePullRequestNumber(request.number);
        const checkDestination = async () => {
          const message = await checkoutRefusal(options?.sharedCheckoutGuard, request.worktreePath);
          if (message) fail("checkout-busy", message);
        };
        await checkDestination();
        // Only fetches and checks out; nothing here pushes (specs/github.md). `gh` runs Git itself, so
        // it gets the environment of a hardened user action in this worktree (specs/git-hardening.md):
        // the repository's own programs run only once the user trusted it, fsmonitor never does.
        const selectedEnv = await ghEnv(request.repository.host);
        const hardened = await prepareGuardedGit(request.worktreePath, ["checkout", "--detach"], {
          trust: "user-action",
          // Review guides still need to fetch. Decline repository programs and suppress global hooks too.
          ...(request.ignoreHooks ? { suppressHooks: true, trustResolver: async () => "declined" as const } : {}),
          baseEnv: selectedEnv,
        });
        await checkDestination();
        await hardened.verify();
        const result = await run(
          ghCommand,
          ["pr", "checkout", String(number), repoArg(request.repository), "--detach"],
          { cwd: request.worktreePath, env: { ...hardened.env, ...ghVariables(request.repository.host) }, timeoutMs: GH_TIMEOUT_MS * 4 },
        );
        if (result.notFound) fail("gh-not-installed", "Checking out a pull request needs GitHub CLI (gh).");
        if (result.timedOut) fail("network", "GitHub CLI did not finish the checkout in time.");
        if (result.exitCode !== 0) throw new GitHubFailure(classifyGhFailure(result.stderr || result.stdout, result.exitCode));
        const head = await gitOut(request.worktreePath, ["rev-parse", "HEAD"]);
        if (!head.ok || !COMMIT_SHA_PATTERN.test(head.out)) fail("failed", "The checkout finished but its commit could not be read.");
        return { headSha: head.out };
      }),
  };
}

/** Reads of lists and of the branch's pull request are served from a short-lived snapshot; any other call forgets it. */
// The branch's own pull request depends on the checked-out branch, so only the repository-wide list is kept.
const CACHED_READS = new Set<keyof GitHubService>(["listPullRequests"]);
/** Calls that only read: they leave the snapshot alone. Anything not named here may write and forgets it. */
const READ_ONLY_CALLS = new Set<keyof GitHubService>([
  "referenceSuggestions",
  "getStatus", "getPullRequest", "listPullRequestReviewInbox", "getPullRequestReviewFiles", "getChecks", "getReviewComments", "getConversationCommentIds", "getConversationComments",
  "getReviewThreads", "getPullRequestDiff", "viewRemoteItem", "getPullRequestDetails", "getReviews", "getFailedRunLog",
  "probeAuth", "getMergeOptions", "getPullRequestReviewDiff", "viewPullRequestForCheckout", "viewPullRequestForGitCheckout",
]);

export function createGitHubService(options?: GitHubServiceOptions & { readCache?: GitHubReadCache | false }): GitHubService {
  const inner = createUncachedGitHubService(options);
  const cache = options?.readCache === false ? null : (options?.readCache ?? new GitHubReadCache());
  if (!cache) return inner;
  const wrapped = {} as Record<string, unknown>;
  wrapped.authentication = inner.authentication;
  for (const [name, method] of Object.entries(inner).filter(([, value]) => typeof value === "function") as Array<[keyof GitHubService, (...args: never[]) => Promise<GitHubResult<unknown>>]>) {
    wrapped[name] = CACHED_READS.has(name)
      ? (request: { workspacePath: string; state?: string }) =>
          inner.authentication?.policyBound() || options?.credentialStore
            ? (method as (r: unknown) => Promise<GitHubResult<unknown>>)(request)
            : cache.read(`${name}\0${request.workspacePath}\0${request.state ?? ""}`, () => (method as (r: unknown) => Promise<GitHubResult<unknown>>)(request))
      : READ_ONLY_CALLS.has(name)
        ? method
        : async (...args: unknown[]) => {
          // Anything else may change GitHub (or what a read means): forget the snapshot before and after it runs.
          cache.clear();
          try {
            return await (method as (...a: unknown[]) => Promise<GitHubResult<unknown>>)(...args);
          } finally {
            cache.clear();
          }
        };
  }
  return wrapped as unknown as GitHubService;
}
