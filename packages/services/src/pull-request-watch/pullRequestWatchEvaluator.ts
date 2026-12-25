// Pure evaluation of one poll (specs/pull-request-watch.md "Reactions", "Auto-merge").
// Input: the durable record, the new facts and review comments; output: the next record and at
// most one follow-up candidate. No I/O and no clock reads.
import {
  derivePullRequestWatchStatus,
  detectPullRequestSnoozeWake,
  isPullRequestSignalCleared,
  pullRequestCiSignature,
  pullRequestConflictSignature,
  type GitHubReviewComment,
  type PullRequestWatchFacts,
  type PullRequestWatchRecord,
  type PullRequestWatchSettings,
  type PullRequestWatchSignalKind,
} from "@orvlet/shared";
import { nextReviewBatch } from "#src/pull-request-watch/pullRequestWatchMessages.js";

const SENT_SIGNATURE_LIMIT = 20;
const SIGNAL_ORDER: readonly PullRequestWatchSignalKind[] = ["conflict", "ci", "review"];

export interface FollowUpCandidate {
  kind: PullRequestWatchSignalKind;
  signature: string;
  reviewBatch?: GitHubReviewComment[];
}

export interface WatchEvaluation {
  record: PullRequestWatchRecord;
  /** Signals that became exhausted in this evaluation (notify once). */
  exhausted: PullRequestWatchSignalKind[];
  candidate: FollowUpCandidate | null;
}

function reactionEnabled(record: PullRequestWatchRecord, kind: PullRequestWatchSignalKind): boolean {
  switch (kind) {
    case "ci":
      return record.reactions.fixFailingCi;
    case "conflict":
      return record.reactions.resolveMergeConflicts;
    case "review":
      return record.reactions.addressReviewComments;
  }
}

function signatureFor(
  kind: PullRequestWatchSignalKind,
  facts: PullRequestWatchFacts,
  comments: readonly GitHubReviewComment[],
  reviewCursor: number,
): { signature: string; reviewBatch?: GitHubReviewComment[] } | null {
  if (kind === "ci") {
    const signature = pullRequestCiSignature(facts);
    return signature ? { signature } : null;
  }
  if (kind === "conflict") {
    const signature = pullRequestConflictSignature(facts);
    return signature ? { signature } : null;
  }
  const batch = nextReviewBatch(comments, reviewCursor);
  const last = batch.at(-1);
  return last ? { signature: `review:${last.id}`, reviewBatch: batch } : null;
}

/**
 * Evaluates one poll. A snoozed watch (row 3075) sends no follow-up; when the pull request changed it
 * records the wake and the one note, and pauses the watch so no agent turn starts until the user resumes.
 */
export function evaluateWatch(params: {
  record: PullRequestWatchRecord;
  facts: PullRequestWatchFacts;
  comments: readonly GitHubReviewComment[];
  settings: PullRequestWatchSettings;
  now: number;
}): WatchEvaluation {
  const result = evaluateWatchBase(params);
  const snooze = result.record.snooze;
  if (snooze?.state !== "snoozed") return result;
  const wake = detectPullRequestSnoozeWake(snooze.baseline, params.facts);
  if (wake.reasons.length > 0) {
    result.record.snooze = { ...snooze, state: "woke", wokeAt: params.now, reasons: wake.reasons, note: wake.note };
    if (!result.record.paused) {
      result.record.paused = { reason: "user", message: `Woke from snooze. ${wake.note}`, at: params.now };
    }
    delete result.record.mergeOffer;
  }
  return { ...result, candidate: null };
}

function evaluateWatchBase(params: {
  record: PullRequestWatchRecord;
  facts: PullRequestWatchFacts;
  comments: readonly GitHubReviewComment[];
  settings: PullRequestWatchSettings;
  now: number;
}): WatchEvaluation {
  const { facts, comments, settings, now } = params;
  const record: PullRequestWatchRecord = JSON.parse(JSON.stringify(params.record));
  const exhausted: PullRequestWatchSignalKind[] = [];

  if (facts.state !== "open") {
    record.paused = {
      reason: facts.state,
      message: facts.state === "merged" ? "The pull request was merged." : "The pull request was closed.",
      at: now,
    };
    delete record.mergeOffer;
    // The renderer archives the task once (specs/task-quick-actions.md §2).
    if (record.autoArchive?.enabled && !record.autoArchive.state) {
      record.autoArchive = { enabled: true, state: "pending", at: now };
    }
    return { record, exhausted, candidate: null };
  }

  for (const kind of SIGNAL_ORDER) {
    if (isPullRequestSignalCleared(kind, facts, record.reviewCursor)) {
      record.signals[kind].attempts = 0;
      record.signals[kind].exhausted = false;
    }
  }

  const status = derivePullRequestWatchStatus(facts);
  if (record.autoMerge.enabled && status === "mergeable" && facts.headSha) {
    if (facts.headSha !== record.declinedMergeHead && record.mergeOffer?.headSha !== facts.headSha) {
      record.mergeOffer = { headSha: facts.headSha, method: record.autoMerge.method, offeredAt: now };
    }
  } else if (record.mergeOffer) {
    delete record.mergeOffer;
  }

  let candidate: FollowUpCandidate | null = null;
  for (const kind of SIGNAL_ORDER) {
    if (!reactionEnabled(record, kind)) continue;
    const signal = record.signals[kind];
    const next = signatureFor(kind, facts, comments, record.reviewCursor);
    if (!next || signal.sentSignatures.includes(next.signature)) continue;
    if (signal.exhausted) continue;
    if (signal.attempts >= settings.maxAttempts) {
      signal.exhausted = true;
      exhausted.push(kind);
      continue;
    }
    candidate = { kind, ...next };
    break;
  }
  return { record, exhausted, candidate };
}

/** Records an accepted follow-up on the record (dedupe, attempts, review cursor). */
export function recordFollowUpSent(
  record: PullRequestWatchRecord,
  candidate: FollowUpCandidate,
  now: number,
): PullRequestWatchRecord {
  const next: PullRequestWatchRecord = JSON.parse(JSON.stringify(record));
  const signal = next.signals[candidate.kind];
  signal.attempts += 1;
  signal.lastSentAt = now;
  signal.sentSignatures = [...signal.sentSignatures, candidate.signature].slice(-SENT_SIGNATURE_LIMIT);
  if (candidate.kind === "review" && candidate.reviewBatch?.length) {
    next.reviewCursor = Math.max(next.reviewCursor, ...candidate.reviewBatch.map((comment) => comment.id));
  }
  next.lastFollowUp = { kind: candidate.kind, signature: candidate.signature, at: now };
  delete next.lastError;
  next.updatedAt = now;
  return next;
}
