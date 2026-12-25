// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Persisted named filter views for Pull Requests and Issues (specs/saved-filter-views.md).
// Browser-safe: pure Zod schemas, normalization, equality/dirty-state helpers, and CRUD functions.
import { z } from "zod";
import { issueTrackerKindSchema } from "./unified-issues.js";

export const SAVED_VIEW_NAME_MAX_LENGTH = 80;
export const SAVED_VIEWS_MAX_COUNT = 50;
export const SAVED_VIEWS_STORAGE_VERSION = 1;
export const PULL_REQUEST_SAVED_VIEWS_STORAGE_KEY = "orvlet.pullRequests.savedViews.v1";
export const ISSUE_SAVED_VIEWS_STORAGE_KEY = "orvlet.issues.savedViews.v1";

export const PULL_REQUEST_FILTER_STATES = ["open", "closed", "merged", "all"] as const;
export type PullRequestFilterStateValue = (typeof PULL_REQUEST_FILTER_STATES)[number];
export const PULL_REQUEST_FILTER_INVOLVEMENTS = ["all", "authored", "reviewing", "assigned"] as const;
export type PullRequestFilterInvolvement = (typeof PULL_REQUEST_FILTER_INVOLVEMENTS)[number];
export const PULL_REQUEST_FILTER_SORTS = ["project", "updated", "number"] as const;
export type PullRequestFilterSort = (typeof PULL_REQUEST_FILTER_SORTS)[number];

export const pullRequestFilterStateSchema = z.object({
  projectKeys: z.array(z.string().trim().min(1).max(4096)).max(100).default([]),
  state: z.enum(PULL_REQUEST_FILTER_STATES).default("open"),
  involvement: z.enum(PULL_REQUEST_FILTER_INVOLVEMENTS).default("all"),
  query: z.string().max(200).default(""),
  sort: z.enum(PULL_REQUEST_FILTER_SORTS).default("project"),
}).strict();
export type PullRequestFilterState = z.infer<typeof pullRequestFilterStateSchema>;

export const DEFAULT_PULL_REQUEST_FILTER_STATE: PullRequestFilterState = Object.freeze({
  projectKeys: [], state: "open", involvement: "all", query: "", sort: "project",
});

export const ISSUE_FILTER_STATES = ["open", "closed", "all"] as const;
export type IssueFilterStateValue = (typeof ISSUE_FILTER_STATES)[number];
export const ISSUE_FILTER_SORTS = ["updated", "created"] as const;
export type IssueFilterSort = (typeof ISSUE_FILTER_SORTS)[number];

export const issueFilterStateSchema = z.object({
  tracker: z.union([z.literal("all"), issueTrackerKindSchema]).default("all"),
  scope: z.string().max(1024).default(""),
  state: z.enum(ISSUE_FILTER_STATES).default("open"),
  labels: z.array(z.string().trim().min(1).max(200)).max(25).default([]),
  assignee: z.string().max(200).default(""),
  query: z.string().max(200).default(""),
  sort: z.enum(ISSUE_FILTER_SORTS).default("updated"),
}).strict();
export type IssueFilterState = z.infer<typeof issueFilterStateSchema>;

export const DEFAULT_ISSUE_FILTER_STATE: IssueFilterState = Object.freeze({
  tracker: "all", scope: "", state: "open", labels: [], assignee: "", query: "", sort: "updated",
});

export interface SavedFilterView<TFilters> {
  readonly id: string;
  readonly name: string;
  readonly filters: TFilters;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export function createSavedFilterViewSchema<TFiltersSchema extends z.ZodTypeAny>(filtersSchema: TFiltersSchema) {
  return z.object({
    id: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(SAVED_VIEW_NAME_MAX_LENGTH),
    filters: filtersSchema,
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  }).strict();
}

export function createSavedFilterViewsStorageSchema<TFiltersSchema extends z.ZodTypeAny>(filtersSchema: TFiltersSchema) {
  return z.object({
    version: z.literal(SAVED_VIEWS_STORAGE_VERSION),
    views: z.array(createSavedFilterViewSchema(filtersSchema)).max(SAVED_VIEWS_MAX_COUNT),
  }).strict();
}

export const pullRequestSavedViewSchema = createSavedFilterViewSchema(pullRequestFilterStateSchema);
export const pullRequestSavedViewsStorageSchema = createSavedFilterViewsStorageSchema(pullRequestFilterStateSchema);
export type PullRequestSavedView = SavedFilterView<PullRequestFilterState>;

export const issueSavedViewSchema = createSavedFilterViewSchema(issueFilterStateSchema);
export const issueSavedViewsStorageSchema = createSavedFilterViewsStorageSchema(issueFilterStateSchema);
export type IssueSavedView = SavedFilterView<IssueFilterState>;

function uniqueSortedStrings(
  values: readonly string[] | undefined,
  maxCount: number,
  maxLength: number,
): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim().slice(0, maxLength);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxCount) break;
  }
  return out.sort((left, right) => left.localeCompare(right));
}

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function normalizePullRequestFilterState(
  input?: Partial<PullRequestFilterState> | null,
): PullRequestFilterState {
  const state =
    input?.state && (PULL_REQUEST_FILTER_STATES as readonly string[]).includes(input.state)
      ? input.state
      : DEFAULT_PULL_REQUEST_FILTER_STATE.state;
  const involvement =
    input?.involvement &&
    (PULL_REQUEST_FILTER_INVOLVEMENTS as readonly string[]).includes(input.involvement)
      ? input.involvement
      : DEFAULT_PULL_REQUEST_FILTER_STATE.involvement;
  const sort =
    input?.sort && (PULL_REQUEST_FILTER_SORTS as readonly string[]).includes(input.sort)
      ? input.sort
      : DEFAULT_PULL_REQUEST_FILTER_STATE.sort;
  return {
    projectKeys: uniqueSortedStrings(input?.projectKeys, 100, 4096),
    state,
    involvement,
    query: typeof input?.query === "string" ? input.query.trim().slice(0, 200) : "",
    sort,
  };
}

export function normalizeIssueFilterState(
  input?: Partial<IssueFilterState> | null,
): IssueFilterState {
  const trackerCandidate = input?.tracker;
  const tracker =
    trackerCandidate === "all" ||
    (trackerCandidate !== undefined && issueTrackerKindSchema.safeParse(trackerCandidate).success)
      ? trackerCandidate
      : DEFAULT_ISSUE_FILTER_STATE.tracker;
  const state =
    input?.state && (ISSUE_FILTER_STATES as readonly string[]).includes(input.state)
      ? input.state
      : DEFAULT_ISSUE_FILTER_STATE.state;
  const sort =
    input?.sort && (ISSUE_FILTER_SORTS as readonly string[]).includes(input.sort)
      ? input.sort
      : DEFAULT_ISSUE_FILTER_STATE.sort;
  return {
    tracker,
    scope: typeof input?.scope === "string" ? input.scope.trim().slice(0, 1024) : "",
    state,
    labels: uniqueSortedStrings(input?.labels, 25, 200),
    assignee: typeof input?.assignee === "string" ? input.assignee.trim().slice(0, 200) : "",
    query: typeof input?.query === "string" ? input.query.trim().slice(0, 200) : "",
    sort,
  };
}

export function pullRequestFiltersEqual(
  left: Partial<PullRequestFilterState>,
  right: Partial<PullRequestFilterState>,
): boolean {
  const a = normalizePullRequestFilterState(left);
  const b = normalizePullRequestFilterState(right);
  return (
    a.state === b.state &&
    a.involvement === b.involvement &&
    a.query === b.query &&
    a.sort === b.sort &&
    stringArraysEqual(a.projectKeys, b.projectKeys)
  );
}

export function issueFiltersEqual(
  left: Partial<IssueFilterState>,
  right: Partial<IssueFilterState>,
): boolean {
  const a = normalizeIssueFilterState(left);
  const b = normalizeIssueFilterState(right);
  return (
    a.tracker === b.tracker &&
    a.scope === b.scope &&
    a.state === b.state &&
    a.assignee === b.assignee &&
    a.query === b.query &&
    a.sort === b.sort &&
    stringArraysEqual(a.labels, b.labels)
  );
}

export function isPullRequestFilterDefault(filters: Partial<PullRequestFilterState>): boolean {
  return pullRequestFiltersEqual(filters, DEFAULT_PULL_REQUEST_FILTER_STATE);
}

export function isIssueFilterDefault(filters: Partial<IssueFilterState>): boolean {
  return issueFiltersEqual(filters, DEFAULT_ISSUE_FILTER_STATE);
}

export function validateSavedViewName(
  name: string,
  views: ReadonlyArray<Pick<SavedFilterView<unknown>, "id" | "name">>,
  editingId?: string,
): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a name for this view.";
  if (trimmed.length > SAVED_VIEW_NAME_MAX_LENGTH) {
    return `Use ${SAVED_VIEW_NAME_MAX_LENGTH} characters or fewer.`;
  }
  const lower = trimmed.toLowerCase();
  return views.some(
    (view) => view.id !== editingId && view.name.trim().toLowerCase() === lower,
  )
    ? "A view with this name already exists."
    : null;
}

export function isSavedViewDirty<TFilters>(
  selectedView: SavedFilterView<TFilters> | null | undefined,
  currentFilters: TFilters,
  equals: (left: TFilters, right: TFilters) => boolean,
): boolean {
  return Boolean(selectedView && !equals(selectedView.filters, currentFilters));
}

export function findMatchingSavedView<TFilters>(
  views: readonly SavedFilterView<TFilters>[],
  currentFilters: TFilters,
  equals: (left: TFilters, right: TFilters) => boolean,
): SavedFilterView<TFilters> | null {
  return views.find((view) => equals(view.filters, currentFilters)) ?? null;
}

export function parseSavedFilterViews<TFilters>(
  raw: unknown,
  viewSchema: z.ZodType<SavedFilterView<TFilters>>,
  normalize: (filters: TFilters) => TFilters,
): SavedFilterView<TFilters>[] {
  let candidateList: unknown[] | null = null;
  if (Array.isArray(raw)) {
    candidateList = raw;
  } else if (
    typeof raw === "object" &&
    raw !== null &&
    (raw as { version?: unknown }).version === SAVED_VIEWS_STORAGE_VERSION &&
    Array.isArray((raw as { views?: unknown }).views)
  ) {
    candidateList = (raw as { views: unknown[] }).views;
  }
  if (!candidateList) return [];

  const result: SavedFilterView<TFilters>[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const item of candidateList) {
    if (result.length >= SAVED_VIEWS_MAX_COUNT) break;
    const parsed = viewSchema.safeParse(item);
    if (!parsed.success) continue;
    const view = parsed.data;
    const nameKey = view.name.toLowerCase();
    if (seenIds.has(view.id) || seenNames.has(nameKey)) continue;
    seenIds.add(view.id);
    seenNames.add(nameKey);
    result.push({ ...view, filters: normalize(view.filters) });
  }
  return result;
}

export function serializeSavedFilterViews<TFilters>(
  views: readonly SavedFilterView<TFilters>[],
): string {
  return JSON.stringify({
    version: SAVED_VIEWS_STORAGE_VERSION,
    views: views.slice(0, SAVED_VIEWS_MAX_COUNT),
  });
}

export type SavedViewMutationResult<TFilters> =
  | { ok: true; views: SavedFilterView<TFilters>[]; view: SavedFilterView<TFilters> }
  | { ok: false; error: string };

export function createSavedView<TFilters>(
  views: readonly SavedFilterView<TFilters>[],
  input: { id: string; name: string; filters: TFilters; now?: number },
  normalize: (filters: TFilters) => TFilters,
): SavedViewMutationResult<TFilters> {
  if (views.length >= SAVED_VIEWS_MAX_COUNT) {
    return {
      ok: false,
      error: `You can save at most ${SAVED_VIEWS_MAX_COUNT} views. Delete an existing view first.`,
    };
  }
  const nameError = validateSavedViewName(input.name, views);
  if (nameError) return { ok: false, error: nameError };
  const id = input.id.trim();
  if (!id) return { ok: false, error: "View identifier cannot be empty." };
  if (views.some((view) => view.id === id)) {
    return { ok: false, error: "A view with this identifier already exists." };
  }
  const timestamp = input.now ?? Date.now();
  const view: SavedFilterView<TFilters> = {
    id,
    name: input.name.trim(),
    filters: normalize(input.filters),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  return { ok: true, views: [...views, view], view };
}

export function updateSavedViewFilters<TFilters>(
  views: readonly SavedFilterView<TFilters>[],
  id: string,
  filters: TFilters,
  normalize: (filters: TFilters) => TFilters,
  now = Date.now(),
): SavedViewMutationResult<TFilters> {
  const index = views.findIndex((view) => view.id === id);
  if (index < 0) return { ok: false, error: "This saved view was removed." };
  const updated: SavedFilterView<TFilters> = {
    ...views[index]!,
    filters: normalize(filters),
    updatedAt: now,
  };
  const next = [...views];
  next[index] = updated;
  return { ok: true, views: next, view: updated };
}

export function renameSavedView<TFilters>(
  views: readonly SavedFilterView<TFilters>[],
  id: string,
  nextName: string,
  now = Date.now(),
): SavedViewMutationResult<TFilters> {
  const index = views.findIndex((view) => view.id === id);
  if (index < 0) return { ok: false, error: "This saved view was removed." };
  const nameError = validateSavedViewName(nextName, views, id);
  if (nameError) return { ok: false, error: nameError };
  const updated: SavedFilterView<TFilters> = {
    ...views[index]!,
    name: nextName.trim(),
    updatedAt: now,
  };
  const next = [...views];
  next[index] = updated;
  return { ok: true, views: next, view: updated };
}

export function deleteSavedView<TFilters>(
  views: readonly SavedFilterView<TFilters>[],
  id: string,
): { deleted: boolean; views: SavedFilterView<TFilters>[] } {
  const next = views.filter((view) => view.id !== id);
  return { deleted: next.length !== views.length, views: next };
}

export function suggestedPullRequestViewName(filters: PullRequestFilterState): string {
  if (filters.involvement === "reviewing") return "PRs requesting my review";
  if (filters.involvement === "authored") return "My pull requests";
  if (filters.involvement === "assigned") return "Assigned pull requests";
  return "";
}

export function suggestedIssueViewName(filters: IssueFilterState): string {
  const assignee = filters.assignee.trim();
  if (assignee) return `Issues assigned to ${assignee}`.slice(0, SAVED_VIEW_NAME_MAX_LENGTH);
  if (filters.scope.trim()) return `${filters.scope.trim()} issues`.slice(0, SAVED_VIEW_NAME_MAX_LENGTH);
  return "";
}
