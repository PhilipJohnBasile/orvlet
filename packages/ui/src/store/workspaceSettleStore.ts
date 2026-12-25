// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settled shelf facts of worktree workspaces (specs/worktrees.md, "Settled shelf"): the renderer's one owner
// of the per-workspace record (last activity, explicit Settle / Keep active, pull request fact, last HEAD).
// The records are window-shared presentation state kept in the browser's local storage, keyed by
// `workspaceIdentity?.trim() || workspacePath`; they hold no content and deleting them loses nothing.
import { create } from "zustand";
import {
  backfillActivity,
  keepWorkspaceActiveRecord,
  observeHead,
  recordActivity,
  setReviewFact,
  settleWorkspaceRecord,
  type WorkspaceReviewFact,
  type WorkspaceSettleRecord,
} from "@orvlet/shared/workspace-settle";

export const WORKSPACE_SETTLE_STORAGE_KEY = "orvlet-workspace-settle";
const MAX_RECORDS = 300;

export interface WorkspaceSettleStoreState {
  records: Record<string, WorkspaceSettleRecord>;
  /** The "moved to Settled" notice was shown once; it is never shown again. */
  noticeShown: boolean;
  recordActivity(key: string, at?: number): void;
  backfillActivity(key: string, at: number): void;
  settle(key: string, at?: number): void;
  keepActive(key: string, at?: number): void;
  setReview(key: string, review: WorkspaceReviewFact | null): void;
  observeHead(key: string, sha: string, at?: number): void;
  markNoticeShown(): void;
  forget(key: string): void;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function storage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is WorkspaceSettleRecord {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  const finite = (field: unknown) => field === undefined || (typeof field === "number" && Number.isFinite(field));
  if (!finite(item.lastActiveAt) || !finite(item.overrideAt)) return false;
  if (item.override !== undefined && item.override !== "settled" && item.override !== "active") return false;
  if (item.headSha !== undefined && typeof item.headSha !== "string") return false;
  const review = item.review as Record<string, unknown> | undefined;
  if (review !== undefined && (typeof review !== "object" || review === null || !["open", "merged", "closed"].includes(String(review.state)) || !finite(review.changedAt))) return false;
  return true;
}

/** Reads the stored records, dropping anything malformed; storage that is missing or broken reads as empty. */
export function readWorkspaceSettleState(source: Pick<Storage, "getItem"> | null = storage()): { records: Record<string, WorkspaceSettleRecord>; noticeShown: boolean } {
  try {
    const parsed = JSON.parse(source?.getItem(WORKSPACE_SETTLE_STORAGE_KEY) ?? "null") as { records?: Record<string, unknown>; noticeShown?: unknown } | null;
    const records: Record<string, WorkspaceSettleRecord> = {};
    for (const [key, value] of Object.entries(parsed?.records ?? {})) if (key && isRecord(value)) records[key] = value;
    return { records, noticeShown: parsed?.noticeShown === true };
  } catch {
    return { records: {}, noticeShown: false };
  }
}

function persist(state: Pick<WorkspaceSettleStoreState, "records" | "noticeShown">): void {
  try {
    const entries = Object.entries(state.records);
    // Keep the most recently active records when the cap is exceeded.
    const kept = entries.length > MAX_RECORDS ? entries.sort((a, b) => (b[1].lastActiveAt ?? 0) - (a[1].lastActiveAt ?? 0)).slice(0, MAX_RECORDS) : entries;
    storage()?.setItem(WORKSPACE_SETTLE_STORAGE_KEY, JSON.stringify({ records: Object.fromEntries(kept), noticeShown: state.noticeShown }));
  } catch {
    // A full or blocked storage only means the shelf facts are not remembered.
  }
}

export const useWorkspaceSettleStore = create<WorkspaceSettleStoreState>()((set, get) => {
  const update = (key: string, next: (record: WorkspaceSettleRecord | undefined) => WorkspaceSettleRecord) => {
    const current = get().records[key];
    const updated = next(current);
    if (updated === current) return;
    const state = { records: { ...get().records, [key]: updated }, noticeShown: get().noticeShown };
    set(state);
    persist(state);
  };
  return {
    ...readWorkspaceSettleState(),
    recordActivity: (key, at = Date.now()) => update(key, (record) => recordActivity(record, at)),
    backfillActivity: (key, at) => update(key, (record) => backfillActivity(record, at)),
    settle: (key, at = Date.now()) => update(key, (record) => settleWorkspaceRecord(record, at)),
    keepActive: (key, at = Date.now()) => update(key, (record) => keepWorkspaceActiveRecord(record, at)),
    setReview: (key, review) => update(key, (record) => setReviewFact(record, review)),
    observeHead: (key, sha, at = Date.now()) => update(key, (record) => observeHead(record, sha, at)),
    markNoticeShown: () => {
      if (get().noticeShown) return;
      const state = { records: get().records, noticeShown: true };
      set(state);
      persist(state);
    },
    forget: (key) => {
      if (!(key in get().records)) return;
      const records = { ...get().records };
      delete records[key];
      const state = { records, noticeShown: get().noticeShown };
      set(state);
      persist(state);
    },
  };
});

// Another window of the same profile changed the facts: take them (never write back from here).
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key !== WORKSPACE_SETTLE_STORAGE_KEY) return;
    useWorkspaceSettleStore.setState(readWorkspaceSettleState());
  });
}
