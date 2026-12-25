// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Issue detail panel (specs/unified-issues-hub.md): description, state transitions, comments,
// linked pull requests, linked threads, and strict disabled read-only handling when `!writable`.
import { useEffect, useState } from "react";
import type {
  IssueComment,
  IssueDetail,
  IssueLinkedPullRequest,
  IssueLinkedThread,
  IssueProjectDescriptor,
} from "@orvlet/shared/unified-issues";
import type { IIssueService } from "@orvlet/services";
import {
  ChevronDownIcon,
  ExternalLinkIcon,
  GitPullRequestIcon,
  LockIcon,
  RefreshCwIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { IssueEditor } from "./IssueEditor.js";
import { Textarea } from "@/components/ui/textarea.js";
import {
  IssueStateIndicator,
  issueReadOnlyNotice,
  issueScopeRoleLabel,
  issueStateLabel,
  issueTrackerLabel,
} from "./issuePresentation.js";
import { IssueThreadLinks } from "./IssueThreadLinks.js";

export interface IssueDetailPanelProps {
  detail: IssueDetail;
  issueService?: Pick<
    IIssueService,
    "update" | "comment" | "comments" | "setState" | "listIssueThreads" | "linkIssue" | "unlinkIssue"
  >;
  project?: IssueProjectDescriptor;
  projects?: readonly IssueProjectDescriptor[];
  activeThread?: {
    taskId: string;
    taskTitle?: string;
    workspacePath: string;
    workspaceIdentity?: string;
  } | null;
  linkedThreads?: readonly IssueLinkedThread[];
  refreshing?: boolean;
  onRefresh?: () => void;
  onMutated?: () => void;
  onSelectPullRequest?: (pr: IssueLinkedPullRequest) => void;
  onOpenThread?: (thread: IssueLinkedThread) => void;
}

export function IssueDetailPanel({
  detail,
  issueService,
  project,
  projects,
  activeThread = null,
  linkedThreads,
  refreshing = false,
  onRefresh,
  onMutated,
  onSelectPullRequest,
  onOpenThread,
}: IssueDetailPanelProps) {
  const [commentDraft, setCommentDraft] = useState("");
  const [extraComments, setExtraComments] = useState<IssueComment[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(detail.commentsCursor);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [submittingComment, setSubmittingComment] = useState(false);
  const [changingState, setChangingState] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setExtraComments([]);
    setNextCursor(detail.commentsCursor);
    setActionError(null);
  }, [detail.url, detail.commentsCursor, detail.updatedAt]);

  const allComments = [...detail.comments, ...extraComments];
  const ref = {
    projectId: detail.projectId,
    tracker: detail.tracker,
    host: detail.host,
    scope: detail.scope,
    key: detail.key,
  };
  const roleLabel = issueScopeRoleLabel(detail.scopeRole);
  const readOnlyReason = detail.writable ? null : issueReadOnlyNotice(detail.scopeRole);
  const canComment = detail.writable && detail.capabilities.comment && Boolean(issueService);
  const otherStates = detail.states.filter(
    (state) => (state.planningStatusId ?? state.name.toLowerCase()) !==
      (detail.state.planningStatusId ?? detail.state.name.toLowerCase()),
  );
  const canChangeState = detail.writable && otherStates.length > 0 && Boolean(issueService);

  const handleLoadOlderComments = async () => {
    if (!issueService || !nextCursor || loadingOlder) return;
    setLoadingOlder(true);
    setActionError(null);
    try {
      const page = await issueService.comments({ ...ref, cursor: nextCursor }, project);
      setExtraComments((prev) => [...prev, ...page.comments]);
      setNextCursor(page.nextCursor);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not load older comments.");
    } finally {
      setLoadingOlder(false);
    }
  };

  const handleStateChange = async (nextState: string) => {
    if (!issueService || !detail.writable || changingState) return;
    setChangingState(true);
    setActionError(null);
    try {
      await issueService.setState({ ...ref, state: nextState }, project);
      onMutated?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not change issue state.");
    } finally {
      setChangingState(false);
    }
  };

  const handleCommentSubmit = async () => {
    const trimmed = commentDraft.trim();
    if (!issueService || !detail.writable || !trimmed || submittingComment) return;
    setSubmittingComment(true);
    setActionError(null);
    try {
      await issueService.comment({ ...ref, body: trimmed }, project);
      setCommentDraft("");
      onMutated?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not post comment.");
    } finally {
      setSubmittingComment(false);
    }
  };

  return (
    <article
      data-testid="issue-detail-panel"
      data-writable={String(detail.writable)}
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
    >
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <header className="flex flex-col gap-2 border-b border-border pb-4">
          <div className="flex flex-wrap items-center gap-1.5 text-ui-sm text-foreground-subtle">
            <span className="truncate font-medium text-foreground-subtle">{detail.scope}</span>
            <a
              href={detail.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-1 font-mono text-brand hover:underline"
            >
              <span>{detail.displayKey}</span>
              <ExternalLinkIcon aria-hidden="true" className="size-3" />
            </a>
            <Badge variant="outline">{issueTrackerLabel(detail.tracker)}</Badge>
            {roleLabel ? <Badge variant="outline">{roleLabel}</Badge> : null}
            {!detail.writable ? (
              <Badge variant="secondary" data-testid="issue-read-only-badge">
                <LockIcon aria-hidden="true" className="size-3" />
                <span>Read-only</span>
              </Badge>
            ) : null}
            <div className="min-w-0 flex-1" />
            {otherStates.length > 0 ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={!canChangeState || changingState}
                    title={readOnlyReason ?? "Change issue state"}
                    data-testid="issue-state-menu-trigger"
                  >
                    <IssueStateIndicator state={detail.state} />
                    <ChevronDownIcon aria-hidden="true" className="size-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {otherStates.map((state) => (
                    <DropdownMenuItem
                      key={state.planningStatusId ?? state.name}
                      onSelect={() => void handleStateChange(state.planningStatusId ?? state.name)}
                    >
                      {issueStateLabel(state)}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <IssueStateIndicator state={detail.state} />
            )}
            {onRefresh ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="Refresh issue"
                disabled={refreshing}
                onClick={onRefresh}
              >
                <RefreshCwIcon aria-hidden="true" className="size-3.5" />
              </Button>
            ) : null}
          </div>

          <IssueEditor key={JSON.stringify([detail.projectId, detail.url])} detail={detail} issueService={issueService} project={project} onMutated={onMutated} />
          <h2 className="text-ui-lg font-semibold text-foreground">{detail.title}</h2>

          <div className="flex flex-wrap items-center gap-2 text-ui-sm text-foreground-subtle">
            {detail.author ? <span>Opened by {detail.author.name || detail.author.login}</span> : null}
            {detail.assignees.length > 0 ? (
              <span>· Assignees: {detail.assignees.map((a) => a.login).join(", ")}</span>
            ) : null}
          </div>

          {detail.labels.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              {detail.labels.map((label) => (
                <Badge key={label.name} variant="outline">
                  {label.name}
                </Badge>
              ))}
            </div>
          ) : null}

          <div className="pt-1">
            <IssueThreadLinks
              issueKey={{
                tracker: detail.tracker,
                host: detail.host,
                scope: detail.scope,
                key: detail.key,
              }}
              issueUrl={detail.url}
              projectId={detail.projectId}
              issueService={issueService}
              threads={linkedThreads}
              activeThread={activeThread}
              projects={projects}
              onOpenThread={onOpenThread}
            />
          </div>
        </header>

        {readOnlyReason ? (
          <p
            role="status"
            data-testid="issue-read-only-notice"
            className="mt-3 rounded-lg border border-border bg-surface px-3 py-2 text-ui-sm text-foreground-subtle"
          >
            {readOnlyReason}
          </p>
        ) : null}

        {actionError ? (
          <p role="alert" className="mt-3 text-ui-sm text-destructive">
            {actionError}
          </p>
        ) : null}

        <section aria-label="Description" className="mt-4">
          <h3 className="mb-1.5 text-ui-sm font-medium text-foreground-subtle">Description</h3>
          <div
            data-testid="issue-detail-body"
            className="rounded-xl border border-card-border bg-card p-4 text-ui-base whitespace-pre-wrap break-words text-foreground"
          >
            {detail.body.trim().length > 0 ? detail.body : "No description provided."}
          </div>
        </section>

        {detail.linkedPullRequests.length > 0 ? (
          <section aria-label="Linked pull requests" className="mt-4">
            <h3 className="mb-1.5 text-ui-sm font-medium text-foreground-subtle">
              Linked pull requests
            </h3>
            <ul className="flex flex-col gap-1" data-testid="issue-linked-prs">
              {detail.linkedPullRequests.map((pr) => (
                <li key={pr.url}>
                  {onSelectPullRequest ? (
                    <button
                      type="button"
                      onClick={() => onSelectPullRequest(pr)}
                      className="flex w-full items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-left text-ui-sm hover:bg-hover"
                    >
                      <GitPullRequestIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtle" />
                      <span className="min-w-0 flex-1 truncate text-foreground">{pr.title}</span>
                      <span className="shrink-0 font-mono text-ui-xs text-foreground-subtle">
                        {pr.repository}#{pr.number}
                      </span>
                      <Badge variant="outline">{pr.state}</Badge>
                    </button>
                  ) : (
                    <a
                      href={pr.url}
                      target="_blank"
                      rel="noreferrer"
                      className="flex w-full items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-ui-sm hover:bg-hover"
                    >
                      <GitPullRequestIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtle" />
                      <span className="min-w-0 flex-1 truncate text-foreground">{pr.title}</span>
                      <span className="shrink-0 font-mono text-ui-xs text-foreground-subtle">
                        {pr.repository}#{pr.number}
                      </span>
                      <Badge variant="outline">{pr.state}</Badge>
                    </a>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section aria-label="Comments" className="mt-4">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <h3 className="text-ui-sm font-medium text-foreground-subtle">
              Comments ({allComments.length})
            </h3>
            {nextCursor ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={loadingOlder}
                onClick={() => void handleLoadOlderComments()}
              >
                {loadingOlder ? "Loading…" : "Load older comments"}
              </Button>
            ) : null}
          </div>
          {allComments.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">No comments yet.</p>
          ) : (
            <ul className="flex flex-col gap-2" data-testid="issue-comments-list">
              {allComments.map((comment) => (
                <li
                  key={comment.id}
                  className="rounded-xl border border-card-border bg-card p-3 text-ui-base"
                >
                  <div className="mb-1 flex items-center gap-2 text-ui-xs text-foreground-subtle">
                    <span className="font-medium text-foreground">
                      {comment.author?.name || comment.author?.login || "Unknown"}
                    </span>
                    {comment.createdAt ? <span>{comment.createdAt}</span> : null}
                  </div>
                  <p className="whitespace-pre-wrap break-words text-ui-base text-foreground">
                    {comment.body}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <form
        className="flex flex-col gap-2 border-t border-border bg-background p-4"
        onSubmit={(event) => {
          event.preventDefault();
          void handleCommentSubmit();
        }}
      >
        <Textarea
          aria-label="Write a comment"
          placeholder={
            canComment
              ? "Add a comment…"
              : readOnlyReason ?? "Comments are unavailable on this tracker."
          }
          value={commentDraft}
          disabled={!canComment || submittingComment}
          data-testid="issue-comment-input"
          onChange={(event) => setCommentDraft(event.target.value)}
        />
        <div className="flex items-center justify-end gap-2">
          <Button
            type="submit"
            size="sm"
            disabled={!canComment || submittingComment || commentDraft.trim().length === 0}
            data-testid="issue-comment-submit"
          >
            {submittingComment ? "Posting…" : "Comment"}
          </Button>
        </div>
      </form>
    </article>
  );
}
