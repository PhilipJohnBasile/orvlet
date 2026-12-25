// Review changes (specs/change-review.md): the single owner of review state in the renderer. Memory
// only, one entry per review key (workspace key + Review pane source). A result, progress or error
// is applied only while its operation id is still the entry's current one, so a stopped or replaced
// review can never overwrite a newer one.
import { create } from "zustand";
import type {
  ChangeReviewProgressPhase,
  ChangeReviewResult,
  ChangeReviewUsage,
} from "@orvlet/shared/change-review";
import type { AnchoredChangeReviewFinding, ReviewedFileRecord } from "@/lib/changeReview.js";

export type ChangeReviewStatus = "running" | "done" | "stopped" | "failed";

export interface ChangeReviewEntry {
  key: string;
  operationId: string;
  status: ChangeReviewStatus;
  startedAt: number;
  finishedAt: number | null;
  phase: "collecting" | ChangeReviewProgressPhase;
  detail: string | null;
  sourceLabel: string;
  reviewed: ReviewedFileRecord[];
  skipped: Array<{ path: string; reason: string }>;
  findings: AnchoredChangeReviewFinding[];
  droppedCount: number;
  dismissedIds: string[];
  sentIds: string[];
  usage: ChangeReviewUsage | null;
  costUsd: number | undefined;
  model: { providerId: string; modelId: string } | null;
  /** The reviewer's overall summary (specs/multi-agent-commands.md, "Ranked verdict"). */
  summary: string | null;
  /** The reviewer's reading order for the guide rail (specs/review-and-diff.md, "Guide rail"); absent or empty when none. */
  readingOrder?: ReadonlyArray<{ path: string; why: string }> | null;
  /** Parallel reviewers and their consensus (specs/multi-agent-commands.md); null for one reviewer. */
  reviewers: NonNullable<ChangeReviewResult["reviewers"]> | null;
  consensus: NonNullable<ChangeReviewResult["consensus"]> | null;
  /** The repository review rules of this review (specs/change-review.md, "Repository review rules"). */
  reviewRules: NonNullable<ChangeReviewResult["reviewRules"]> | null;
  /** Simplify changes (specs/simplify-changes.md): the proposed edits and the user's decisions. */
  simplifyEdits: NonNullable<ChangeReviewResult["simplifyEdits"]>;
  editStates: Record<string, ChangeSimplifyEditState>;
  error: string | null;
}

export type ChangeSimplifyEditState =
  | { status: "applying" }
  | { status: "accepted" }
  | { status: "rejected" }
  | { status: "failed"; message: string };

interface ChangeReviewStoreState {
  entries: Record<string, ChangeReviewEntry>;
  begin(key: string, operationId: string, sourceLabel: string, now: number): void;
  /** Applies a change only while `operationId` is the entry's current operation and it is running. */
  updateRunning(key: string, operationId: string, patch: Partial<ChangeReviewEntry>): boolean;
  stop(key: string, operationId: string, now: number): boolean;
  clear(key: string): void;
  /** Installs a whole entry built outside a review run (plan-step reviews, specs/plan-step-review.md). */
  replace(entry: ChangeReviewEntry): void;
  dismiss(key: string, findingId: string): void;
  markSent(key: string, findingId: string): void;
  /** Records a decision on a simplify edit of a finished review; false when the entry is not done. */
  setEditState(key: string, operationId: string, editId: string, state: ChangeSimplifyEditState): boolean;
}

export const useChangeReviewStore = create<ChangeReviewStoreState>()((set, get) => ({
  entries: {},
  begin(key, operationId, sourceLabel, now) {
    set((state) => ({
      entries: {
        ...state.entries,
        [key]: {
          key,
          operationId,
          status: "running",
          startedAt: now,
          finishedAt: null,
          phase: "collecting",
          detail: null,
          sourceLabel,
          reviewed: [],
          skipped: [],
          findings: [],
          droppedCount: 0,
          dismissedIds: [],
          sentIds: [],
          usage: null,
          costUsd: undefined,
          model: null,
          summary: null,
          reviewers: null,
          consensus: null,
          reviewRules: null,
          simplifyEdits: [],
          editStates: {},
          error: null,
        },
      },
    }));
  },
  updateRunning(key, operationId, patch) {
    const entry = get().entries[key];
    if (!entry || entry.operationId !== operationId || entry.status !== "running") return false;
    set((state) => ({ entries: { ...state.entries, [key]: { ...entry, ...patch } } }));
    return true;
  },
  stop(key, operationId, now) {
    const entry = get().entries[key];
    if (!entry || entry.operationId !== operationId || entry.status !== "running") return false;
    set((state) => ({
      entries: { ...state.entries, [key]: { ...entry, status: "stopped", finishedAt: now } },
    }));
    return true;
  },
  replace(entry) {
    set((state) => ({ entries: { ...state.entries, [entry.key]: entry } }));
  },
  clear(key) {
    set((state) => {
      if (!state.entries[key]) return state;
      const next = { ...state.entries };
      delete next[key];
      return { entries: next };
    });
  },
  dismiss(key, findingId) {
    const entry = get().entries[key];
    if (!entry || entry.dismissedIds.includes(findingId)) return;
    set((state) => ({
      entries: { ...state.entries, [key]: { ...entry, dismissedIds: [...entry.dismissedIds, findingId] } },
    }));
  },
  setEditState(key, operationId, editId, editState) {
    const entry = get().entries[key];
    if (!entry || entry.operationId !== operationId || entry.status !== "done") return false;
    if (!entry.simplifyEdits.some((edit) => edit.id === editId)) return false;
    set((state) => ({
      entries: { ...state.entries, [key]: { ...entry, editStates: { ...entry.editStates, [editId]: editState } } },
    }));
    return true;
  },
  markSent(key, findingId) {
    const entry = get().entries[key];
    if (!entry || entry.sentIds.includes(findingId)) return;
    set((state) => ({
      entries: { ...state.entries, [key]: { ...entry, sentIds: [...entry.sentIds, findingId] } },
    }));
  },
}));
