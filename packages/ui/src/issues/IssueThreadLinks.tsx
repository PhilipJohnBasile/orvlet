// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bidirectional thread↔issue link chips (specs/unified-issues-hub.md).
// Obeys DESIGN.md semantic typography and color tokens.
import { useEffect, useState } from "react";
import {
  canonicalIssueKey,
  issueProjectWorkspaceKey,
  type IssueLinkedThread,
  type IssueProjectDescriptor,
  type ThreadIssueLink,
  type ThreadIssueLinkKey,
} from "@orvlet/shared/unified-issues";
import type { IIssueService } from "@orvlet/services";
import { CircleDotIcon, ExternalLinkIcon, Link2Icon, Link2OffIcon, MessageSquareIcon, XIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { IssueLinkPreview } from "./IssueLinkPreview.js";
import { issueTrackerLabel } from "./issuePresentation.js";

export interface IssueThreadLinksProps {
  issueKey: ThreadIssueLinkKey;
  issueUrl: string;
  projectId: string;
  issueService?: Pick<IIssueService, "listIssueThreads" | "linkIssue" | "unlinkIssue">;
  /** Optional pre-loaded linked threads (for controlled or server-provided views). */
  threads?: readonly IssueLinkedThread[];
  /** Active task context so the user can toggle linking this issue to the current thread. */
  activeThread?: {
    taskId: string;
    taskTitle?: string;
    workspacePath: string;
    workspaceIdentity?: string;
  } | null;
  projects?: readonly IssueProjectDescriptor[];
  onOpenThread?: (thread: IssueLinkedThread) => void;
  onLinksChanged?: (threads: IssueLinkedThread[]) => void;
}

/** Displays linked threads for one issue and lets the user link/unlink the current thread. */
export function IssueThreadLinks({
  issueKey,
  issueUrl,
  projectId,
  issueService,
  threads: initialThreads,
  activeThread = null,
  projects,
  onOpenThread,
  onLinksChanged,
}: IssueThreadLinksProps) {
  const [threads, setThreads] = useState<IssueLinkedThread[]>(() => [...(initialThreads ?? [])]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keySignature = canonicalIssueKey(issueKey);

  useEffect(() => {
    if (initialThreads !== undefined) {
      setThreads([...initialThreads]);
      return;
    }
    if (!issueService) return;
    let cancelled = false;
    void issueService
      .listIssueThreads(issueKey)
      .then((loaded) => {
        if (!cancelled) setThreads(loaded);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [initialThreads, issueService, keySignature]);

  const activeWorkspaceKey = activeThread ? issueProjectWorkspaceKey(activeThread) : null;
  const linkedToActive = Boolean(
    activeThread &&
      threads.some(
        (entry) =>
          entry.taskId === activeThread.taskId &&
          issueProjectWorkspaceKey(entry) === activeWorkspaceKey,
      ),
  );

  const toggleActiveLink = async () => {
    if (!issueService || !activeThread || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (linkedToActive) {
        await issueService.unlinkIssue(
          {
            workspacePath: activeThread.workspacePath,
            ...(activeThread.workspaceIdentity ? { workspaceIdentity: activeThread.workspaceIdentity } : {}),
            projectId,
            taskId: activeThread.taskId,
            issueKey,
          },
          projects,
        );
      } else {
        await issueService.linkIssue(
          {
            workspacePath: activeThread.workspacePath,
            ...(activeThread.workspaceIdentity ? { workspaceIdentity: activeThread.workspaceIdentity } : {}),
            projectId,
            taskId: activeThread.taskId,
            ...(activeThread.taskTitle ? { taskTitle: activeThread.taskTitle } : {}),
            url: issueUrl,
            source: "manual",
          },
          projects,
        );
      }
      const next = await issueService.listIssueThreads(issueKey);
      setThreads(next);
      onLinksChanged?.(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update thread link.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="issue-thread-links" className="flex flex-wrap items-center gap-1.5">
      {threads.map((thread) => (
        <Button
          key={`${issueProjectWorkspaceKey(thread)}:${thread.taskId}`}
          type="button"
          size="xs"
          variant="outline"
          data-testid="issue-linked-thread-chip"
          onClick={() => onOpenThread?.(thread)}
          className="max-w-52 gap-1 text-ui-xs"
        >
          <MessageSquareIcon aria-hidden="true" className="size-3 shrink-0 text-foreground-subtle" />
          <span className="min-w-0 truncate">{thread.taskTitle || thread.taskId}</span>
        </Button>
      ))}
      {activeThread && issueService ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={busy}
          data-testid="issue-thread-link-toggle"
          aria-pressed={linkedToActive}
          onClick={() => void toggleActiveLink()}
          className="gap-1 text-ui-xs"
        >
          {linkedToActive ? (
            <>
              <Link2OffIcon aria-hidden="true" className="size-3" />
              <span>Unlink thread</span>
            </>
          ) : (
            <>
              <Link2Icon aria-hidden="true" className="size-3" />
              <span>Link thread</span>
            </>
          )}
        </Button>
      ) : null}
      {error ? (
        <span role="alert" className="text-ui-xs text-destructive">
          {error}
        </span>
      ) : null}
    </div>
  );
}

/** Chip strip of issues linked to a thread, with hover preview and unlink controls. */
export function ThreadLinkedIssuesChips({
  links,
  busy = false,
  issueService,
  onSelectIssue,
  onUnlink,
}: {
  links: readonly ThreadIssueLink[];
  busy?: boolean;
  issueService?: Pick<IIssueService, "detail">;
  onSelectIssue?: (link: ThreadIssueLink) => void;
  onUnlink?: (link: ThreadIssueLink) => void;
}) {
  if (links.length === 0) return null;
  return (
    <ul data-testid="thread-linked-issues-chips" className="flex flex-wrap items-center gap-1.5">
      {links.map((link) => {
        const key = canonicalIssueKey(link);
        const ref = {
          projectId: link.projectId,
          tracker: link.tracker,
          host: link.host,
          scope: link.scope,
          key: link.key,
        };
        return (
          <li
            key={key}
            data-linked-issue={key}
            className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-ui-xs text-foreground"
          >
            <IssueLinkPreview reference={ref} issueService={issueService} originalUrl={link.url}>
              {onSelectIssue ? (
                <button
                  type="button"
                  onClick={() => onSelectIssue(link)}
                  className="inline-flex min-w-0 items-center gap-1 hover:underline"
                >
                  <CircleDotIcon aria-hidden="true" className="size-3 shrink-0 text-success" />
                  <span className="shrink-0 font-mono">{link.displayKey}</span>
                  <span className="min-w-0 truncate text-foreground-subtle">{link.title}</span>
                </button>
              ) : (
                <a
                  href={link.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-w-0 items-center gap-1 hover:underline"
                >
                  <CircleDotIcon aria-hidden="true" className="size-3 shrink-0 text-success" />
                  <span className="shrink-0 font-mono">{link.displayKey}</span>
                  <span className="min-w-0 truncate text-foreground-subtle">{link.title}</span>
                  <ExternalLinkIcon aria-hidden="true" className="size-2.5 shrink-0 text-foreground-subtlest" />
                </a>
              )}
            </IssueLinkPreview>
            <Badge variant="outline">{issueTrackerLabel(link.tracker)}</Badge>
            {onUnlink ? (
              <button
                type="button"
                disabled={busy}
                aria-label={`Unlink ${link.displayKey}`}
                onClick={() => onUnlink(link)}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-foreground-subtlest hover:bg-hover hover:text-foreground disabled:text-foreground-subtlest"
              >
                <XIcon aria-hidden="true" className="size-3" />
              </button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
