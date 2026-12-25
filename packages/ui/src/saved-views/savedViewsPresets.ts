// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pre-configured saved filter view definitions for Pull Requests and Issues.
import {
  DEFAULT_ISSUE_FILTER_STATE,
  DEFAULT_PULL_REQUEST_FILTER_STATE,
  ISSUE_SAVED_VIEWS_STORAGE_KEY,
  issueFiltersEqual,
  issueSavedViewSchema,
  normalizeIssueFilterState,
  normalizePullRequestFilterState,
  PULL_REQUEST_SAVED_VIEWS_STORAGE_KEY,
  pullRequestFiltersEqual,
  pullRequestSavedViewSchema,
  suggestedIssueViewName,
  suggestedPullRequestViewName,
  type IssueFilterState,
  type PullRequestFilterState,
} from "@orvlet/shared/saved-views";
import type { SavedViewsMenuConfig } from "./SavedViewsMenu.js";

export const PULL_REQUEST_SAVED_VIEWS_CONFIG: SavedViewsMenuConfig<PullRequestFilterState> = {
  storageKey: PULL_REQUEST_SAVED_VIEWS_STORAGE_KEY,
  viewSchema: pullRequestSavedViewSchema,
  defaultFilters: DEFAULT_PULL_REQUEST_FILTER_STATE,
  normalize: normalizePullRequestFilterState,
  equals: pullRequestFiltersEqual,
  listKind: "pullRequest",
  placeholder: "PRs requesting my review",
  suggestedName: suggestedPullRequestViewName,
};

export const ISSUE_SAVED_VIEWS_CONFIG: SavedViewsMenuConfig<IssueFilterState> = {
  storageKey: ISSUE_SAVED_VIEWS_STORAGE_KEY,
  viewSchema: issueSavedViewSchema,
  defaultFilters: DEFAULT_ISSUE_FILTER_STATE,
  normalize: normalizeIssueFilterState,
  equals: issueFiltersEqual,
  listKind: "issue",
  placeholder: "Issues assigned to me",
  suggestedName: suggestedIssueViewName,
};
