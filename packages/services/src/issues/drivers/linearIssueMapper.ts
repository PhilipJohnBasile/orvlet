// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure Linear GraphQL payload mappers and URL parser for the unified Linear issue driver.
import type {
  IssueActor,
  IssueComment,
  IssueLinkedPullRequest,
  IssueState,
} from "@orvlet/shared/unified-issues";
import type { ParsedIssueUrl, TrackerIssueSummary } from "../issueTrackerTypes.js";

export const CLOSED_TYPES = new Set(["completed", "canceled", "duplicate"]);
const STATE_ORDER = ["triage", "backlog", "unstarted", "started", "completed", "canceled", "duplicate"];
const PR_URL =
  /^https:\/\/(?:github\.com\/([^/]+\/[^/]+)\/pull|gitlab\.com\/(.+?)\/-\/merge_requests)\/(\d+)(?:\/|[?#]|$)/u;

export interface RawLinearUser {
  id: string;
  displayName?: string | null;
  name?: string | null;
  avatarUrl?: string | null;
}

export interface RawLinearState {
  id: string;
  name: string;
  type: string;
  position?: number;
}

export interface RawLinearComment {
  id: string;
  body: string;
  createdAt: string;
  url?: string | null;
  user?: RawLinearUser | null;
}

export interface RawLinearIssue {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  url: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
  canceledAt?: string | null;
  state: RawLinearState;
  team?: {
    id: string;
    key: string;
    states?: { nodes: RawLinearState[] };
    labels?: { nodes: Array<{ id: string; name: string }> };
  };
  creator?: RawLinearUser | null;
  assignee?: RawLinearUser | null;
  labels?: { nodes: Array<{ name: string; color?: string | null }> };
  comments?: { nodes: RawLinearComment[]; pageInfo?: { hasNextPage: boolean; endCursor?: string | null } };
  attachments?: { nodes: Array<{ url: string; title?: string; metadata?: Record<string, unknown> }> };
}

export function mapActor(user: RawLinearUser | null | undefined): IssueActor | null {
  if (!user) return null;
  return {
    login: user.displayName || user.name || user.id,
    name: user.name ?? null,
    avatarUrl: user.avatarUrl ?? null,
  };
}

export function mapState(state: RawLinearState): IssueState {
  return CLOSED_TYPES.has(state.type)
    ? { category: "closed", name: state.name, closeReason: state.type }
    : { category: "open", name: state.name };
}

export function sortStates(states: readonly RawLinearState[]): IssueState[] {
  return [...states]
    .sort((a, b) => STATE_ORDER.indexOf(a.type) - STATE_ORDER.indexOf(b.type) || (a.position ?? 0) - (b.position ?? 0))
    .map(mapState);
}

export function mapSummary(issue: RawLinearIssue, commentCount = 0): TrackerIssueSummary {
  return {
    key: issue.identifier,
    displayKey: issue.identifier,
    title: issue.title,
    url: issue.url,
    state: mapState(issue.state),
    author: mapActor(issue.creator),
    assignees: issue.assignee ? [mapActor(issue.assignee)!] : [],
    labels: (issue.labels?.nodes ?? []).map((label) => ({ name: label.name, color: label.color ?? null })),
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    closedAt: issue.completedAt ?? issue.canceledAt ?? null,
    commentCount,
  };
}

export function mapComment(comment: RawLinearComment): IssueComment {
  return {
    id: comment.id,
    author: mapActor(comment.user),
    body: comment.body,
    createdAt: comment.createdAt,
    url: comment.url ?? null,
  };
}

export function mapAttachments(
  nodes: NonNullable<RawLinearIssue["attachments"]>["nodes"],
): IssueLinkedPullRequest[] {
  const seen = new Set<string>();
  const out: IssueLinkedPullRequest[] = [];
  for (const attachment of nodes) {
    const match = PR_URL.exec(attachment.url);
    if (!match || seen.has(attachment.url)) continue;
    seen.add(attachment.url);
    const status = attachment.metadata?.status;
    out.push({
      repository: match[1] ?? match[2]!,
      number: Number(match[3]),
      title: attachment.title?.trim() || attachment.url,
      url: attachment.url,
      state: status === "merged" ? "merged" : status === "closed" ? "closed" : "open",
      isDraft: status === "draft" || attachment.metadata?.draft === true,
      closesIssue: false,
    });
  }
  return out;
}

export function parseLinearIssueUrl(url: URL): ParsedIssueUrl | null {
  if (url.hostname.toLowerCase() !== "linear.app") return null;
  const match = /^\/([^/]+)\/issue\/([A-Za-z][A-Za-z0-9]{0,9}-[1-9]\d*)(?:\/|$)/u.exec(url.pathname);
  if (!match) return null;
  const identifier = match[2]!.toUpperCase();
  const teamKey = identifier.slice(0, identifier.indexOf("-"));
  return {
    tracker: "linear",
    host: "linear.app",
    authority: "linear.app",
    scope: teamKey,
    key: identifier,
    workspace: match[1]!.toLowerCase(),
  };
}
