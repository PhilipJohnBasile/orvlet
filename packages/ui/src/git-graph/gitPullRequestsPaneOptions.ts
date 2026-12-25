import type { GitHubPullRequestReviewInboxFilter } from "@orvlet/shared";

export type PullRequestState = "open" | "merged" | "closed" | "all";
export type PullRequestListMode = "repository" | "inbox";
export type PullRequestLayout = "list" | "stacked";
export const STATES: Array<{ id: PullRequestState; label: string }> = [
  { id: "open", label: "Open" },
  { id: "merged", label: "Merged" },
  { id: "closed", label: "Closed" },
  { id: "all", label: "All" },
];

export const INBOX_FILTERS: Array<{ id: GitHubPullRequestReviewInboxFilter; label: string }> = [
  { id: "review-requested", label: "Review requested" },
  { id: "assigned", label: "Assigned to me" },
  { id: "authored", label: "Authored by me" },
];


