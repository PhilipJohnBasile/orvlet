// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unit tests for shared Saved Named Filter Views schemas, normalization, dirty-state detection,
// and CRUD helpers (specs/saved-filter-views.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  createSavedView,
  DEFAULT_ISSUE_FILTER_STATE,
  DEFAULT_PULL_REQUEST_FILTER_STATE,
  deleteSavedView,
  findMatchingSavedView,
  isIssueFilterDefault,
  isPullRequestFilterDefault,
  isSavedViewDirty,
  issueFiltersEqual,
  issueSavedViewSchema,
  normalizeIssueFilterState,
  normalizePullRequestFilterState,
  parseSavedFilterViews,
  pullRequestFiltersEqual,
  pullRequestSavedViewSchema,
  renameSavedView,
  SAVED_VIEW_NAME_MAX_LENGTH,
  SAVED_VIEWS_MAX_COUNT,
  SAVED_VIEWS_STORAGE_VERSION,
  serializeSavedFilterViews,
  suggestedIssueViewName,
  suggestedPullRequestViewName,
  updateSavedViewFilters,
  validateSavedViewName,
  type IssueSavedView,
  type PullRequestSavedView,
} from "../src/saved-views.js";

test("pull request filter normalization, equality, defaults, and suggested names", () => {
  const normalized = normalizePullRequestFilterState({
    projectKeys: [" /work/b ", "/work/a", "/work/b", ""],
    state: "open",
    involvement: "reviewing",
    query: "  auth fix  ",
    sort: "updated",
  });
  assert.deepEqual(normalized, {
    projectKeys: ["/work/a", "/work/b"],
    state: "open",
    involvement: "reviewing",
    query: "auth fix",
    sort: "updated",
  });
  assert.equal(
    pullRequestFiltersEqual(normalized, {
      projectKeys: ["/work/b", "/work/a"],
      state: "open",
      involvement: "reviewing",
      query: "auth fix",
      sort: "updated",
    }),
    true,
  );
  assert.equal(isPullRequestFilterDefault(DEFAULT_PULL_REQUEST_FILTER_STATE), true);
  assert.equal(isPullRequestFilterDefault(normalized), false);
  assert.equal(suggestedPullRequestViewName(normalized), "PRs requesting my review");
});

test("issue filter normalization, equality, defaults, and suggested names", () => {
  const normalized = normalizeIssueFilterState({
    tracker: "github",
    scope: "  acme/widgets  ",
    state: "all",
    labels: [" urgent ", "bug", "bug"],
    assignee: "  alice ",
    query: " crash ",
    sort: "created",
  });
  assert.deepEqual(normalized, {
    tracker: "github",
    scope: "acme/widgets",
    state: "all",
    labels: ["bug", "urgent"],
    assignee: "alice",
    query: "crash",
    sort: "created",
  });
  assert.equal(
    issueFiltersEqual(normalized, {
      ...normalized,
      labels: ["urgent", "bug"],
    }),
    true,
  );
  assert.equal(isIssueFilterDefault(DEFAULT_ISSUE_FILTER_STATE), true);
  assert.equal(isIssueFilterDefault(normalized), false);
  assert.equal(suggestedIssueViewName(normalized), "Issues assigned to alice");
});

test("CRUD lifecycle: create, dirty-state detection, update, rename, delete, and name/max-count limits", () => {
  let views: PullRequestSavedView[] = [];
  const firstFilters = normalizePullRequestFilterState({
    involvement: "reviewing",
    query: "security",
    sort: "updated",
  });
  const created = createSavedView(
    views,
    { id: "v1", name: "  Security reviews  ", filters: firstFilters, now: 1000 },
    normalizePullRequestFilterState,
  );
  assert.equal(created.ok, true);
  if (!created.ok) return;
  views = created.views;
  assert.equal(created.view.name, "Security reviews");
  assert.equal(isSavedViewDirty(created.view, firstFilters, pullRequestFiltersEqual), false);
  assert.equal(
    isSavedViewDirty(created.view, { ...firstFilters, query: "perf" }, pullRequestFiltersEqual),
    true,
  );
  assert.equal(findMatchingSavedView(views, firstFilters, pullRequestFiltersEqual)?.id, "v1");

  // Case-insensitive duplicate name is rejected on create.
  const duplicate = createSavedView(
    views,
    { id: "v2", name: "security REVIEWS", filters: DEFAULT_PULL_REQUEST_FILTER_STATE, now: 1001 },
    normalizePullRequestFilterState,
  );
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.ok ? "" : duplicate.error, /already exists/);

  // Name validation enforces non-empty and 80-character ceiling.
  assert.match(validateSavedViewName("   ", views) ?? "", /Enter a name/);
  assert.match(validateSavedViewName("a".repeat(SAVED_VIEW_NAME_MAX_LENGTH + 1), views) ?? "", /80/);
  assert.equal(validateSavedViewName("a".repeat(SAVED_VIEW_NAME_MAX_LENGTH), views), null);

  // Update filters clears dirty state and bumps updatedAt.
  const updatedFilters = normalizePullRequestFilterState({ ...firstFilters, query: "perf" });
  const updated = updateSavedViewFilters(views, "v1", updatedFilters, normalizePullRequestFilterState, 2000);
  assert.equal(updated.ok, true);
  if (!updated.ok) return;
  views = updated.views;
  assert.equal(updated.view.updatedAt, 2000);
  assert.equal(isSavedViewDirty(updated.view, updatedFilters, pullRequestFiltersEqual), false);

  // Self-rename to different casing succeeds.
  const renamed = renameSavedView(views, "v1", "SECURITY REVIEWS", 3000);
  assert.equal(renamed.ok, true);
  if (!renamed.ok) return;
  views = renamed.views;
  assert.equal(renamed.view.name, "SECURITY REVIEWS");

  // Delete removes view cleanly.
  const removed = deleteSavedView(views, "v1");
  assert.equal(removed.deleted, true);
  assert.equal(removed.views.length, 0);

  // Max-count limit (50 views) is enforced.
  let full: IssueSavedView[] = [];
  for (let index = 0; index < SAVED_VIEWS_MAX_COUNT; index += 1) {
    const res = createSavedView(
      full,
      { id: `id-${index}`, name: `View ${index}`, filters: DEFAULT_ISSUE_FILTER_STATE, now: index },
      normalizeIssueFilterState,
    );
    assert.equal(res.ok, true);
    if (res.ok) full = res.views;
  }
  const overflow = createSavedView(
    full,
    { id: "id-overflow", name: "One too many", filters: DEFAULT_ISSUE_FILTER_STATE },
    normalizeIssueFilterState,
  );
  assert.equal(overflow.ok, false);
  assert.match(overflow.ok ? "" : overflow.error, /at most 50/);
});

test("storage serialization round-trip and corrupt payload recovery", () => {
  const created = createSavedView(
    [],
    {
      id: "issue-view-1",
      name: "Linear bugs",
      filters: {
        tracker: "linear",
        scope: "ENG",
        state: "open",
        labels: ["p1", "bug"],
        assignee: "bob",
        query: "timeout",
        sort: "created",
      },
      now: 5000,
    },
    normalizeIssueFilterState,
  );
  assert.equal(created.ok, true);
  if (!created.ok) return;

  const json = serializeSavedFilterViews(created.views);
  const parsed = parseSavedFilterViews(JSON.parse(json), issueSavedViewSchema, normalizeIssueFilterState);
  assert.deepEqual(parsed, created.views);

  // Invalid entries, duplicate names, and wrong versions recover safely without throwing.
  const mixed = {
    version: SAVED_VIEWS_STORAGE_VERSION,
    views: [
      created.view,
      { ...created.view, id: "dup-name", name: "linear bugs" },
      { id: "", name: "Broken", filters: {} },
      "not-an-object",
    ],
  };
  const recovered = parseSavedFilterViews(mixed, issueSavedViewSchema, normalizeIssueFilterState);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.id, "issue-view-1");

  assert.deepEqual(parseSavedFilterViews({ version: 99, views: [] }, pullRequestSavedViewSchema, normalizePullRequestFilterState), []);
  assert.deepEqual(parseSavedFilterViews(null, pullRequestSavedViewSchema, normalizePullRequestFilterState), []);
});
