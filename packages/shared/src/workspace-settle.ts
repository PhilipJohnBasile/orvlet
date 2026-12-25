// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settled shelf for worktree workspaces (specs/worktrees.md, "Settled shelf"): the facts kept per
// workspace and the pure rules that decide whether a workspace is live or sits on its project's shelf.
// Nothing here deletes anything; the shelf is a presentation of facts. Clean-room from the behaviour
// described in JetBrains ThinkRail's workspaces SPEC (no upstream code).

/** The choices of Settings → Git → "Settle idle workspaces after"; `null` is Never. */
export const SETTLE_IDLE_DAY_CHOICES = [1, 3, 7, 14] as const;
export type SettleIdleDays = (typeof SETTLE_IDLE_DAY_CHOICES)[number] | null;
export const DEFAULT_SETTLE_IDLE_DAYS: SettleIdleDays = 7;
/** A burst of activity is stamped at most once per minute, unless the stamp changes what the shelf shows. */
export const SETTLE_ACTIVITY_COALESCE_MS = 60_000;
/** The shelf is re-derived on this clock so a workspace that crosses its idle limit moves without a click. */
export const SETTLE_CLOCK_MS = 30_000;
const DAY_MS = 24 * 60 * 60_000;

/** The stored form of the setting: the day count, or 0 for Never. */
export function settleIdleDaysToStored(value: SettleIdleDays): number {
  return value === null ? 0 : value;
}

/** A missing or invalid stored value reads as the default; 0 and null read as Never. */
export function normalizeSettleIdleDays(value: unknown): SettleIdleDays {
  if (value === undefined) return DEFAULT_SETTLE_IDLE_DAYS;
  if (value === null || value === 0) return null;
  return (SETTLE_IDLE_DAY_CHOICES as readonly unknown[]).includes(value) ? (value as SettleIdleDays) : DEFAULT_SETTLE_IDLE_DAYS;
}

export type WorkspaceReviewState = "open" | "merged" | "closed";
export interface WorkspaceReviewFact {
  state: WorkspaceReviewState;
  /** When a merged or closed pull request ended (ms); without it the fact is incomplete and settles nothing. */
  changedAt?: number;
}

export interface WorkspaceSettleRecord {
  /** Last agent turn, terminal input or HEAD move (ms). */
  lastActiveAt?: number;
  /** The user's explicit choice: Settle puts the workspace on the shelf, Keep active keeps it off it. */
  override?: "settled" | "active";
  overrideAt?: number;
  review?: WorkspaceReviewFact;
  /** The last HEAD commit seen, to detect a move. */
  headSha?: string;
}

export type SettleReason = "manual" | "merged" | "closed" | "idle";

export const SETTLE_REASON_LABEL: Readonly<Record<SettleReason, string>> = {
  manual: "Settled",
  merged: "PR merged",
  closed: "PR closed",
  idle: "Idle",
};

export interface SettleDecision {
  settled: boolean;
  reason: SettleReason | null;
}

const LIVE: SettleDecision = { settled: false, reason: null };

/** Whether the workspace's merged or closed pull request currently settles it (no newer activity). */
function reviewSettles(record: WorkspaceSettleRecord): "merged" | "closed" | null {
  const review = record.review;
  if (!review || (review.state !== "merged" && review.state !== "closed")) return null;
  if (typeof review.changedAt !== "number" || !Number.isFinite(review.changedAt)) return null;
  if (record.lastActiveAt !== undefined && record.lastActiveAt > review.changedAt) return null;
  return review.state;
}

/**
 * The shelf rule. A workspace with a running turn is live. An explicit choice wins: Settle shelves it,
 * Keep active keeps it live. A permanent worktree is never shelved by a rule. Otherwise a merged or
 * closed pull request with no newer activity shelves it, then idleness longer than the setting.
 */
export function decideSettle(input: {
  record: WorkspaceSettleRecord | undefined;
  idleDays: SettleIdleDays;
  now: number;
  /** A permanent worktree: only an explicit Settle shelves it. */
  permanent?: boolean;
  /** A task of the workspace has an active turn. */
  running?: boolean;
}): SettleDecision {
  const { record } = input;
  if (input.running) return LIVE;
  if (record?.override === "settled") return { settled: true, reason: "manual" };
  if (record?.override === "active") return LIVE;
  if (!record || input.permanent) return LIVE;
  const ended = reviewSettles(record);
  if (ended) return { settled: true, reason: ended };
  if (input.idleDays !== null && record.lastActiveAt !== undefined && input.now - record.lastActiveAt > input.idleDays * DAY_MS) {
    return { settled: true, reason: "idle" };
  }
  return LIVE;
}

/**
 * Stamps activity. Real work clears an explicit choice (it was a statement about a quiet workspace).
 * Writes are coalesced to one per minute unless the stamp clears a choice or the workspace is shelved by
 * its pull request (newer work must un-shelve it). Returns the same object when nothing changes.
 */
export function recordActivity(record: WorkspaceSettleRecord | undefined, at: number): WorkspaceSettleRecord {
  const current = record ?? {};
  const keepsState = current.override !== undefined || reviewSettles(current) !== null;
  if (current.lastActiveAt !== undefined && !keepsState && at - current.lastActiveAt < SETTLE_ACTIVITY_COALESCE_MS && at >= current.lastActiveAt) {
    return current;
  }
  if (current.lastActiveAt !== undefined && at <= current.lastActiveAt && current.override === undefined) return current;
  const { override: _override, overrideAt: _overrideAt, ...rest } = current;
  return { ...rest, lastActiveAt: Math.max(at, current.lastActiveAt ?? 0) };
}

/** Sets the stamp only when there is none (an upgrade path); never touches an explicit choice. */
export function backfillActivity(record: WorkspaceSettleRecord | undefined, at: number): WorkspaceSettleRecord {
  if (record?.lastActiveAt !== undefined) return record;
  return { ...record, lastActiveAt: at };
}

export function settleWorkspaceRecord(record: WorkspaceSettleRecord | undefined, now: number): WorkspaceSettleRecord {
  return { ...record, override: "settled", overrideAt: now };
}

export function keepWorkspaceActiveRecord(record: WorkspaceSettleRecord | undefined, now: number): WorkspaceSettleRecord {
  return { ...record, override: "active", overrideAt: now };
}

/** Replaces the pull request fact; the same object comes back when it did not change. */
export function setReviewFact(record: WorkspaceSettleRecord | undefined, review: WorkspaceReviewFact | null): WorkspaceSettleRecord {
  const current = record ?? {};
  const same =
    review === null
      ? current.review === undefined
      : current.review?.state === review.state && current.review?.changedAt === review.changedAt;
  if (same) return current;
  const { review: _old, ...rest } = current;
  return review === null ? rest : { ...rest, review };
}

/**
 * Observes the workspace's HEAD. The first sight only seeds; a different commit afterwards is activity
 * (a commit, pull or checkout), at `at`.
 */
export function observeHead(record: WorkspaceSettleRecord | undefined, sha: string, at: number): WorkspaceSettleRecord {
  const current = record ?? {};
  if (current.headSha === sha) return current;
  const withSha = { ...current, headSha: sha };
  return current.headSha === undefined ? withSha : recordActivity(withSha, at);
}

export interface SettlePartitionItem<T> {
  item: T;
  decision: SettleDecision;
}

/** Splits workspaces into the live list and the shelf, keeping each list's order. */
export function partitionSettled<T>(
  items: readonly T[],
  decide: (item: T) => SettleDecision,
): { live: T[]; settled: Array<{ item: T; reason: SettleReason }> } {
  const live: T[] = [];
  const settled: Array<{ item: T; reason: SettleReason }> = [];
  for (const item of items) {
    const decision = decide(item);
    if (decision.settled && decision.reason) settled.push({ item, reason: decision.reason });
    else live.push(item);
  }
  return { live, settled };
}

/** The pull request fact of a workspace from its watches: the newest ended one, else open when any is watched. */
export function reviewFactFromWatches(
  watches: ReadonlyArray<{ status: string; paused?: { reason: string; at: number } | null }>,
): WorkspaceReviewFact | null {
  let ended: WorkspaceReviewFact | null = null;
  for (const watch of watches) {
    const state = watch.status === "merged" || watch.paused?.reason === "merged" ? "merged" : watch.status === "closed" || watch.paused?.reason === "closed" ? "closed" : null;
    if (!state) continue;
    const at = watch.paused?.at;
    if (!ended || (typeof at === "number" && at > (ended.changedAt ?? 0))) ended = { state, ...(typeof at === "number" ? { changedAt: at } : {}) };
  }
  if (ended) return ended;
  return watches.length > 0 ? { state: "open" } : null;
}

/** The notice shown the first time a workspace moves to the shelf by itself. */
export function formatFirstSettleNotice(label: string, reason: SettleReason, idleDays: SettleIdleDays): string {
  const why =
    reason === "merged"
      ? "its pull request merged"
      : reason === "closed"
        ? "its pull request closed"
        : reason === "idle"
          ? `it had no activity for ${idleDays ?? "many"} ${idleDays === 1 ? "day" : "days"}`
          : "you settled it";
  return `${label} moved to Settled because ${why}. Nothing was deleted; Keep active puts it back.`;
}
