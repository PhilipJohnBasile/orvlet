// The Settings review of one project's memory (specs/memory-review-corrections.md, "Review with
// source traces"). Read-only: builds, through the same view as every other derived view, each
// memory's summary, time label, source trace and whether an exclusion hides it.

import { checkReviewFeedbackMemories } from "./review-feedback-checks.js";
import { describeExclusion, type MemoryExclusion } from "./exclusions.js";
import { buildMemoryView } from "./memory-views.js";
import type { MemoryRecord } from "./record.js";
import type { FileMemoryStore } from "./store.js";
import { classifySensitive } from "./sensitive.js";
import type { SensitiveSaveNotice } from "./state.js";
import { localDateKey, memoryEventStatus } from "./temporal.js";

export const MEMORY_REVIEW_LIMIT = 500;
export const MEMORY_REVIEW_REPLACED_LIMIT = 100;

export interface MemoryReviewEntry {
  name: string;
  description: string;
  body: string;
  type?: string;
  layer: string;
  author: "model" | "user";
  originTaskId?: string;
  updatedAt: number;
  status: "shown" | "hidden";
  hiddenBy?: { exclusionId: string; kind: MemoryExclusion["kind"]; label: string };
  event?: { start: string; end?: string; state: "upcoming" | "ongoing" | "past"; label: string };
  supersedes: string[];
  mergedFrom: Array<{ name: string; taskId?: string; at?: string }>;
  contradictedBy?: string;
  pinned: boolean;
  editedByUser: boolean;
  /** Sensitive categories (saved flag, or found by the rules now). */
  sensitive: string[];
}

export interface MemoryReviewReplaced {
  name: string;
  description: string;
  supersededBy?: string;
  supersededAt?: string;
  updatedAt: number;
}

export interface MemoryReview {
  today: string;
  revision: number;
  memories: MemoryReviewEntry[];
  replaced: MemoryReviewReplaced[];
  exclusions: Array<{ id: string; kind: MemoryExclusion["kind"]; label: string; createdAt: number }>;
  truncated: boolean;
  /** "Include sensitive topics" (default off, row 1765). */
  includeSensitive: boolean;
  /** One notice per sensitive save the user has not reviewed, newest last. */
  sensitiveNotices: Array<Pick<SensitiveSaveNotice, "id" | "name" | "categories" | "at">>;
}

function entry(
  record: MemoryRecord,
  options: { nowMs: number; timeZone?: string; hiddenBy?: MemoryExclusion; contradictedBy?: string },
): MemoryReviewEntry {
  const status = memoryEventStatus(record.event, options.nowMs, options.timeZone);
  return {
    name: record.name,
    description: record.description,
    body: record.body,
    ...(record.type ? { type: record.type } : {}),
    layer: record.layer,
    author: record.author,
    ...(record.originSessionId ? { originTaskId: record.originSessionId } : {}),
    updatedAt: record.updatedAtMs,
    status: options.hiddenBy ? "hidden" : "shown",
    ...(options.hiddenBy
      ? { hiddenBy: { exclusionId: options.hiddenBy.id, kind: options.hiddenBy.kind, label: describeExclusion(options.hiddenBy) } }
      : {}),
    ...(record.event && status
      ? { event: { start: record.event.start, ...(record.event.end ? { end: record.event.end } : {}), state: status.state, label: status.label } }
      : {}),
    supersedes: record.supersedes,
    mergedFrom: record.mergedFrom.map((trace) => ({
      name: trace.name,
      ...(trace.task ? { taskId: trace.task } : {}),
      ...(trace.at ? { at: trace.at } : {}),
    })),
    ...(options.contradictedBy ? { contradictedBy: options.contradictedBy } : {}),
    pinned: record.layer === "pinned",
    editedByUser: record.editedByUser,
    sensitive: [...new Set([...record.sensitive, ...classifySensitive(`${record.description}\n${record.body}`)])],
  };
}

export async function buildMemoryReview(store: FileMemoryStore, options: { timeZone?: string } = {}): Promise<MemoryReview> {
  const nowMs = store.now();
  const [records, archived, state] = await Promise.all([store.list(), store.list({ archived: true }), store.readState()]);
  const view = buildMemoryView(records, state.exclusions, await checkReviewFeedbackMemories(records, store.fileSystemPort));
  const newestFirst = (left: { updatedAtMs: number; name: string }, right: { updatedAtMs: number; name: string }) =>
    right.updatedAtMs - left.updatedAtMs || left.name.localeCompare(right.name, "en");
  const all = [
    ...view.shown.map((record) =>
      entry(record, { nowMs, ...(options.timeZone ? { timeZone: options.timeZone } : {}), ...(view.contradictions.get(record.name) ? { contradictedBy: view.contradictions.get(record.name)!.newer } : {}) }),
    ),
    // Review-feedback memories whose symbol changed stay listed here; only recall leaves them out.
    ...view.suppressed.map(({ record }) => entry(record, { nowMs, ...(options.timeZone ? { timeZone: options.timeZone } : {}) })),
    ...view.hidden.map(({ record, exclusion }) =>
      entry(record, { nowMs, ...(options.timeZone ? { timeZone: options.timeZone } : {}), hiddenBy: exclusion }),
    ),
  ].sort((left, right) => right.updatedAt - left.updatedAt || left.name.localeCompare(right.name, "en"));
  const replaced = archived
    .filter((record) => record.supersededBy !== undefined)
    .sort(newestFirst)
    .slice(0, MEMORY_REVIEW_REPLACED_LIMIT)
    .map((record) => ({
      name: record.name,
      description: record.description,
      ...(record.supersededBy ? { supersededBy: record.supersededBy } : {}),
      ...(record.supersededAt ? { supersededAt: record.supersededAt } : {}),
      updatedAt: record.updatedAtMs,
    }));
  return {
    today: localDateKey(nowMs, options.timeZone),
    revision: state.revision,
    memories: all.slice(0, MEMORY_REVIEW_LIMIT),
    replaced,
    exclusions: state.exclusions.map((exclusion) => ({
      id: exclusion.id,
      kind: exclusion.kind,
      label: describeExclusion(exclusion),
      createdAt: exclusion.createdAt,
    })),
    truncated: all.length > MEMORY_REVIEW_LIMIT,
    includeSensitive: state.includeSensitive,
    sensitiveNotices: state.sensitiveNotices
      .filter((notice) => !notice.reviewed)
      .map(({ id, name, categories, at }) => ({ id, name, categories, at })),
  };
}
