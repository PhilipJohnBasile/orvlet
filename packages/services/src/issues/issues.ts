// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Browser-safe service contract for the Unified Issues Hub (specs/unified-issues-hub.md).
import { ServiceChannels } from "@orvlet/shared";
import type {
  IssueCommentInput,
  IssueCommentsPage,
  IssueCreateInput,
  IssueCreateResult,
  IssueDetail,
  IssueLinkedThread,
  IssueListInput,
  IssueListResult,
  IssueProjectDescriptor,
  IssueRef,
  IssueScopeRef,
  IssueSetStateInput,
  IssueTrackerKind,
  IssueUpdateInput,
  StandaloneTrackerProjectBinding,
  ThreadIssueLink,
  ThreadIssueLinkKey,
  ThreadIssueLinkSource,
} from "@orvlet/shared/unified-issues";
import { createServiceDescriptor } from "../descriptors.js";

export interface IssueCommentsInput extends IssueRef {
  cursor?: string;
}

export interface ResolveIssueUrlResult extends IssueRef {
  host: string;
  writable: boolean;
  url: string;
  /** Present when resolving a standalone URL already fetched the issue detail. */
  issue?: IssueDetail;
}

export interface ProjectIssueScopeResult extends IssueScopeRef {
  host: string;
  writable: boolean;
}

export interface LinkThreadIssueInput {
  workspacePath: string;
  workspaceIdentity?: string;
  projectId?: string;
  taskId: string;
  taskTitle?: string;
  /** Either an issue URL or an explicit ref/key. */
  url?: string;
  ref?: IssueRef;
  key?: string;
  source?: ThreadIssueLinkSource;
}

export interface LinkThreadIssueResult {
  link: ThreadIssueLink;
  alreadyLinked: boolean;
}

export interface UnlinkThreadIssueInput {
  workspacePath: string;
  workspaceIdentity?: string;
  projectId?: string;
  taskId: string;
  url?: string;
  ref?: IssueRef;
  key?: string;
  issueKey?: ThreadIssueLinkKey;
}

export interface UnlinkThreadIssueResult {
  wasLinked: boolean;
  removed?: ThreadIssueLink;
}

export interface ListThreadIssuesInput {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}

export interface SetProjectTrackerBindingInput {
  projectId: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  binding: { tracker: "linear"; scope: string; additionalScopes?: string[] } | null;
}

export interface IIssueService {
  /** Lists issues across one project or a supplied list of projects (including fork+upstream & bound standalone trackers). */
  list(input: IssueListInput): Promise<IssueListResult>;
  /** Reads one issue's full detail, comments, states, capabilities, linked PRs, and writability. */
  detail(ref: IssueRef, project?: IssueProjectDescriptor): Promise<IssueDetail>;
  /** Fetches an older page of comments for an issue. */
  comments(input: IssueCommentsInput, project?: IssueProjectDescriptor): Promise<IssueCommentsPage>;
  /** Creates an issue inside a writable project scope. Refuses read-only/external scopes. */
  create(input: IssueCreateInput, project?: IssueProjectDescriptor): Promise<IssueCreateResult>;
  /** Posts a comment on an issue inside a writable project scope. Refuses read-only/external/upstream scopes. */
  comment(input: IssueCommentInput, project?: IssueProjectDescriptor): Promise<void>;
  /** Transitions an issue's state inside a writable project scope. Refuses read-only/external/upstream scopes. */
  setState(input: IssueSetStateInput, project?: IssueProjectDescriptor): Promise<void>;
  /** Updates title, body, labels, or assignees inside a writable project scope. */
  update(input: IssueUpdateInput, project?: IssueProjectDescriptor): Promise<void>;
  /** Resolves an issue web URL through matching project credentials; external/upstream scopes are read-only. */
  resolveUrl(
    url: string,
    preferredProjectId?: string,
    projects?: readonly IssueProjectDescriptor[],
  ): Promise<ResolveIssueUrlResult>;
  /** Returns the primary writable tracker scope for a project (bound standalone tracker first, else primary Git remote). */
  projectScope(
    projectId: string,
    project?: IssueProjectDescriptor,
    createTarget?: { scope?: string },
  ): Promise<ProjectIssueScopeResult>;
  /** Links an issue to a task/thread in both forward and reverse indexes. */
  linkIssue(
    input: LinkThreadIssueInput,
    projects?: readonly IssueProjectDescriptor[],
  ): Promise<LinkThreadIssueResult>;
  /** Removes a task↔issue link without modifying the external issue. */
  unlinkIssue(
    input: UnlinkThreadIssueInput,
    projects?: readonly IssueProjectDescriptor[],
  ): Promise<UnlinkThreadIssueResult>;
  /** Lists all issues linked to one task/thread (forward index). */
  listThreadIssues(input: ListThreadIssuesInput): Promise<ThreadIssueLink[]>;
  /** Lists all tasks/threads linked to one issue across workspaces (reverse index). */
  listIssueThreads(key: ThreadIssueLinkKey): Promise<IssueLinkedThread[]>;
  /** Lists all standalone per-project tracker bindings (e.g., Linear team bindings). */
  listProjectBindings(): Promise<StandaloneTrackerProjectBinding[]>;
  /** Binds or unbinds a standalone tracker scope (e.g., Linear team) for one project. */
  setProjectBinding(input: SetProjectTrackerBindingInput): Promise<StandaloneTrackerProjectBinding | null>;
  /** Lists registered tracker kinds. */
  supportedTrackers(): Promise<IssueTrackerKind[]>;
}

export const IIssueService = createServiceDescriptor<IIssueService>(ServiceChannels.Issues);
