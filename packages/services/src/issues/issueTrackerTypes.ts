// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Driver contracts and typed errors for the Unified Issues Hub (specs/unified-issues-hub.md).
import type {
  IssueActor,
  IssueCapabilities,
  IssueComment,
  IssueCommentsPage,
  IssueErrorCode,
  IssueLabel,
  IssueLinkedPullRequest,
  IssueListState,
  IssueState,
  IssueTrackerKind,
} from "@orvlet/shared/unified-issues";
import { redactForgeSecrets } from "../git/forge/forgeProvider.js";

export class IssueServiceError extends Error {
  readonly code: IssueErrorCode;
  readonly operation: string;
  readonly tracker?: IssueTrackerKind;
  readonly retryAt?: string;

  constructor(params: {
    code: IssueErrorCode;
    operation: string;
    message: string;
    tracker?: IssueTrackerKind;
    retryAt?: string;
    cause?: unknown;
  }) {
    super(redactIssueDetail(params.message), params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = "IssueServiceError";
    this.code = params.code;
    this.operation = params.operation;
    if (params.tracker) this.tracker = params.tracker;
    if (params.retryAt) this.retryAt = params.retryAt;
  }
}

export function redactIssueDetail(message: string): string {
  const cleaned = redactForgeSecrets(message)
    .replace(/\blin_(?:api|oauth)_[A-Za-z0-9_-]+\b/gu, "[redacted]")
    .trim();
  return cleaned || "The issue tracker request failed.";
}

export function isTrackerUnavailableCode(code: IssueErrorCode): boolean {
  return code === "unauthenticated" || code === "tool-missing" || code === "offline";
}

export interface ParsedIssueUrl {
  tracker: IssueTrackerKind;
  host: string;
  authority: string;
  scope: string;
  /** Optional alternate scope spelling (e.g., legacy vs canonical Azure DevOps path). */
  scopeAlias?: string;
  key: string;
  /** Linear workspace slug extracted from `https://linear.app/<workspace>/issue/<ID>`. */
  workspace?: string;
}

export interface TrackerDriverContext {
  cwd: string;
  workspaceIdentity?: string;
  host: string;
  authority?: string;
  scheme?: "http" | "https";
  subPath?: string;
  azure?: { organization: string; project: string } | null;
  scope: string;
}

export interface TrackerListIssuesInput extends TrackerDriverContext {
  state: IssueListState;
  limit: number;
  query?: string;
  labels?: readonly string[];
  assignee?: string;
  sort: "updated" | "created";
  cursor?: string;
}

export interface TrackerIssueSummary {
  key: string;
  displayKey: string;
  title: string;
  url: string;
  state: IssueState;
  author: IssueActor | null;
  assignees: IssueActor[];
  labels: IssueLabel[];
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  commentCount: number;
}

export interface TrackerIssueListPage {
  items: TrackerIssueSummary[];
  nextCursor: string | null;
}

export interface TrackerIssueDetail extends TrackerIssueSummary {
  body: string;
  states: IssueState[];
  comments: IssueComment[];
  commentsCursor: string | null;
  linkedPullRequests: IssueLinkedPullRequest[];
}

export interface TrackerIssueCreateResult {
  key: string;
  displayKey: string;
  url: string;
}

export interface StandaloneTrackerDescriptor {
  tracker: IssueTrackerKind;
  displayName: string;
  host: string;
  scopeNoun: string;
}

export interface StandaloneCredentialProbe {
  account: string;
  workspace?: string;
  scopes: Array<{ key: string; name: string }>;
}

export interface IssueTrackerDriver {
  readonly kind: IssueTrackerKind;
  readonly capabilities: IssueCapabilities;
  parseIssueUrl(url: URL): ParsedIssueUrl | null;
  listIssues(input: TrackerListIssuesInput): Promise<TrackerIssueListPage>;
  getIssue(input: TrackerDriverContext & { key: string }): Promise<TrackerIssueDetail>;
  getComments(input: TrackerDriverContext & { key: string; cursor?: string }): Promise<IssueCommentsPage>;
  create?(
    input: TrackerDriverContext & {
      title: string;
      body: string;
      labels: readonly string[];
      assignees: readonly string[];
    },
  ): Promise<TrackerIssueCreateResult>;
  comment?(input: TrackerDriverContext & { key: string; body: string }): Promise<void>;
  setState?(input: TrackerDriverContext & { key: string; state: string }): Promise<void>;
  update?(
    input: TrackerDriverContext & {
      key: string;
      title?: string;
      body?: string;
      labels?: readonly string[];
      assignees?: readonly string[];
    },
  ): Promise<void>;
}

export interface StandaloneIssueTrackerDriver extends IssueTrackerDriver {
  readonly standalone: StandaloneTrackerDescriptor;
  probeCredential?(token?: string): Promise<StandaloneCredentialProbe>;
}

export function isStandaloneIssueTracker(driver: IssueTrackerDriver): driver is StandaloneIssueTrackerDriver {
  return "standalone" in driver && typeof (driver as Partial<StandaloneIssueTrackerDriver>).standalone === "object";
}

export function parseHttpUrl(value: string): URL | null {
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed : null;
  } catch {
    return null;
  }
}
