// Pull request watch contract (specs/pull-request-watch.md). Types and pure functions shared by the
// Host-owned watch service and the renderer. Nothing here performs I/O.
import type { GitHubCheck, GitHubError } from "./git.js";
import type { PullRequestSnooze } from "./pull-request-snooze.js";

export type PullRequestWatchSignalKind = "ci" | "conflict" | "review";

export type PullRequestMergeMethod = "merge" | "squash" | "rebase";

export interface PullRequestWatchReactions {
  fixFailingCi: boolean;
  addressReviewComments: boolean;
  resolveMergeConflicts: boolean;
}

export interface PullRequestWatchAutoMerge {
  enabled: boolean;
  method: PullRequestMergeMethod;
}

export interface PullRequestWatchSettings {
  /** Check GitHub every N seconds (30–3600). */
  pollIntervalSeconds: number;
  /** Follow-ups per signal before stopping (1–10). */
  maxAttempts: number;
  /** Default of "Archive the task when the PR merges or closes" for new watches (off). */
  autoArchiveOnPrEnd: boolean;
  /** Loopback port of the automation webhook (specs/automation-triggers.md "Local webhook"). */
  webhookPort: number;
}

export const PULL_REQUEST_WATCH_DEFAULT_SETTINGS: PullRequestWatchSettings = {
  pollIntervalSeconds: 60,
  maxAttempts: 3,
  autoArchiveOnPrEnd: false,
  webhookPort: 47_811,
};
export const AUTOMATION_WEBHOOK_PORT_LIMITS = { min: 1024, max: 65_535 } as const;
export const PULL_REQUEST_WATCH_POLL_LIMITS = { min: 30, max: 3600 } as const;
export const PULL_REQUEST_WATCH_ATTEMPT_LIMITS = { min: 1, max: 10 } as const;

export interface PullRequestWatchSignalState {
  attempts: number;
  /** Signatures already sent (most recent last, bounded). */
  sentSignatures: string[];
  /** Set when a new signature arrived after the attempt limit; nothing more is sent. */
  exhausted: boolean;
  lastSentAt?: number;
}

export type PullRequestWatchPauseReason = "error" | "merged" | "closed" | "user";

export interface PullRequestWatchPause {
  reason: PullRequestWatchPauseReason;
  message: string;
  at: number;
}

/** What the renderer did when the PR of an auto-archive watch ended (specs/task-quick-actions.md §2). */
export type PullRequestAutoArchiveOutcome =
  | "archived"
  | "skipped-running"
  | "skipped-dirty"
  | "skipped-scheduled"
  | "task-missing"
  | "failed";

export interface PullRequestWatchAutoArchive {
  enabled: boolean;
  /** pending: the PR ended and nobody handled it yet; claimed: one renderer is handling it; done. */
  state?: "pending" | "claimed" | "done";
  outcome?: PullRequestAutoArchiveOutcome;
  at?: number;
}

export interface PullRequestMergeOffer {
  headSha: string;
  method: PullRequestMergeMethod;
  offeredAt: number;
}

/** Durable watch record (the facts are not part of it). */
export interface PullRequestWatchRecord {
  watchId: string;
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  repository: { host: string; owner: string; repo: string };
  number: number;
  url: string;
  title: string;
  headRefName: string;
  baseRefName: string;
  reactions: PullRequestWatchReactions;
  autoMerge: PullRequestWatchAutoMerge;
  /** Archive the task when the PR merges or closes; absent means off. */
  autoArchive?: PullRequestWatchAutoArchive;
  signals: Record<PullRequestWatchSignalKind, PullRequestWatchSignalState>;
  /** Highest review comment id already sent to the task (0 = none). */
  reviewCursor: number;
  paused?: PullRequestWatchPause;
  /** Snooze until the pull request changes (row 3075); while it is `snoozed` no follow-up turn is sent. */
  snooze?: PullRequestSnooze;
  mergeOffer?: PullRequestMergeOffer;
  declinedMergeHead?: string;
  lastError?: string;
  lastFollowUp?: { kind: PullRequestWatchSignalKind; signature: string; at: number };
  lease?: { hostId: string; expiresAt: number };
  createdAt: number;
  updatedAt: number;
}

/** Facts read by the last poll; in memory only. */
export interface PullRequestWatchFacts {
  state: "open" | "closed" | "merged";
  isDraft: boolean;
  headSha: string | null;
  baseSha: string | null;
  reviewDecision: string | null;
  mergeable: string | null;
  mergeStateStatus: string | null;
  checks: GitHubCheck[];
  /** Ids of review comments on the PR (for the unsent count). */
  reviewCommentIds: number[];
  /** Plain conversation comment ids; read only while a task is snoozed (row 3075). */
  conversationCommentIds?: number[];
  fetchedAt: number;
}

export type PullRequestWatchStatus =
  | "unknown"
  | "merged"
  | "closed"
  | "ci-failing"
  | "conflicts"
  | "changes-requested"
  | "checks-pending"
  | "mergeable"
  | "approved"
  | "review-pending";

export interface PullRequestWatchView extends Omit<PullRequestWatchRecord, "lease"> {
  facts: PullRequestWatchFacts | null;
  status: PullRequestWatchStatus;
  /** Whether this window's Host currently polls the watch. */
  ownedByThisHost: boolean;
  /** Another window's Host holds an unexpired lease (the facts live there). */
  leaseHeldElsewhere: boolean;
}

export type PullRequestWatchResult<T> = { ok: true; value: T } | { ok: false; error: GitHubError };

export interface PullRequestWatchTaskRef {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}

export interface PullRequestWatchSetRequest extends PullRequestWatchTaskRef {
  number: number;
  reactions: PullRequestWatchReactions;
  autoMerge: PullRequestWatchAutoMerge;
  /** Absent: the Settings default (`autoArchiveOnPrEnd`) for a new watch, unchanged otherwise. */
  autoArchive?: boolean;
}

export interface PullRequestWatchUpdateRequest {
  watchId: string;
  reactions?: PullRequestWatchReactions;
  autoMerge?: PullRequestWatchAutoMerge;
  autoArchive?: boolean;
}

export interface PullRequestWatchChangeEvent {
  watch: PullRequestWatchView | null;
  watchId: string;
  /** Set when the Host stopped reacting to a signal because of the attempt limit. */
  exhausted?: PullRequestWatchSignalKind;
  /** Set when a follow-up was sent in this change. */
  followUp?: PullRequestWatchSignalKind;
}

export function resolvePullRequestWatchWorkspaceKey(ref: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return ref.workspaceIdentity?.trim() || ref.workspacePath;
}

export function emptyPullRequestWatchSignals(): Record<
  PullRequestWatchSignalKind,
  PullRequestWatchSignalState
> {
  return {
    ci: { attempts: 0, sentSignatures: [], exhausted: false },
    conflict: { attempts: 0, sentSignatures: [], exhausted: false },
    review: { attempts: 0, sentSignatures: [], exhausted: false },
  };
}

export function clampPullRequestWatchSettings(
  input: Partial<PullRequestWatchSettings> | null | undefined,
): PullRequestWatchSettings {
  const clamp = (value: unknown, min: number, max: number, fallback: number) =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.min(max, Math.max(min, Math.round(value)))
      : fallback;
  return {
    pollIntervalSeconds: clamp(
      input?.pollIntervalSeconds,
      PULL_REQUEST_WATCH_POLL_LIMITS.min,
      PULL_REQUEST_WATCH_POLL_LIMITS.max,
      PULL_REQUEST_WATCH_DEFAULT_SETTINGS.pollIntervalSeconds,
    ),
    maxAttempts: clamp(
      input?.maxAttempts,
      PULL_REQUEST_WATCH_ATTEMPT_LIMITS.min,
      PULL_REQUEST_WATCH_ATTEMPT_LIMITS.max,
      PULL_REQUEST_WATCH_DEFAULT_SETTINGS.maxAttempts,
    ),
    autoArchiveOnPrEnd:
      typeof input?.autoArchiveOnPrEnd === "boolean"
        ? input.autoArchiveOnPrEnd
        : PULL_REQUEST_WATCH_DEFAULT_SETTINGS.autoArchiveOnPrEnd,
    webhookPort: clamp(
      input?.webhookPort,
      AUTOMATION_WEBHOOK_PORT_LIMITS.min,
      AUTOMATION_WEBHOOK_PORT_LIMITS.max,
      PULL_REQUEST_WATCH_DEFAULT_SETTINGS.webhookPort,
    ),
  };
}

function hasCheck(facts: PullRequestWatchFacts, state: GitHubCheck["state"]): boolean {
  return facts.checks.some((check) => check.state === state);
}

/** Derived status (specs/pull-request-watch.md "Derived status"); recomputed on every read. */
export function derivePullRequestWatchStatus(
  facts: PullRequestWatchFacts | null,
): PullRequestWatchStatus {
  if (!facts) return "unknown";
  if (facts.state === "merged") return "merged";
  if (facts.state === "closed") return "closed";
  if (hasCheck(facts, "fail")) return "ci-failing";
  if (facts.mergeable === "CONFLICTING") return "conflicts";
  if (facts.reviewDecision === "CHANGES_REQUESTED") return "changes-requested";
  if (hasCheck(facts, "pending")) return "checks-pending";
  const reviewOk = facts.reviewDecision === "APPROVED" || facts.reviewDecision === null;
  const cleanMerge =
    facts.mergeable === "MERGEABLE" &&
    (facts.mergeStateStatus === "CLEAN" ||
      facts.mergeStateStatus === "HAS_HOOKS" ||
      facts.mergeStateStatus === "UNSTABLE");
  if (!facts.isDraft && reviewOk && cleanMerge) return "mergeable";
  if (facts.reviewDecision === "APPROVED") return "approved";
  return "review-pending";
}

export const PULL_REQUEST_WATCH_STATUS_LABEL: Record<PullRequestWatchStatus, string> = {
  unknown: "Checking",
  merged: "Merged",
  closed: "Closed",
  "ci-failing": "CI failing",
  conflicts: "Conflicts",
  "changes-requested": "Changes requested",
  "checks-pending": "Checks running",
  mergeable: "Ready to merge",
  approved: "Approved",
  "review-pending": "Review pending",
};

export const PULL_REQUEST_WATCH_SIGNAL_LABEL: Record<PullRequestWatchSignalKind, string> = {
  ci: "fixing CI",
  conflict: "resolving merge conflicts",
  review: "addressing review comments",
};

export function pullRequestCiSignature(facts: PullRequestWatchFacts): string | null {
  const failing = facts.checks
    .filter((check) => check.state === "fail")
    .map((check) => (check.workflow ? `${check.workflow}/${check.name}` : check.name))
    .sort();
  if (failing.length === 0) return null;
  return `ci:${facts.headSha ?? "unknown"}:${failing.join(",")}`;
}

export function pullRequestConflictSignature(facts: PullRequestWatchFacts): string | null {
  if (facts.mergeable !== "CONFLICTING") return null;
  return `conflict:${facts.headSha ?? "unknown"}:${facts.baseSha ?? "unknown"}`;
}

export function isPullRequestSignalCleared(
  kind: PullRequestWatchSignalKind,
  facts: PullRequestWatchFacts,
  reviewCursor: number,
): boolean {
  switch (kind) {
    case "ci":
      return (
        !hasCheck(facts, "fail") && !hasCheck(facts, "pending") && hasCheck(facts, "pass")
      );
    case "conflict":
      return facts.mergeable === "MERGEABLE";
    case "review":
      return (
        facts.reviewCommentIds.every((id) => id <= reviewCursor) &&
        facts.reviewDecision !== "CHANGES_REQUESTED"
      );
  }
}
