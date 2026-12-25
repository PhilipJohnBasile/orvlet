// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Compact task-header control placed beside LinkedPullRequestsControl in WorkspaceHeaderSections.
import { useCallback, useEffect, useState } from "react";
import {
  issueProjectWorkspaceKey,
  type IssueProjectDescriptor,
  type ThreadIssueLink,
} from "@orvlet/shared/unified-issues";
import { CircleDotIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { ThreadLinkedIssuesChips } from "./IssueThreadLinks.js";

function summarizeThreadIssues(links: readonly ThreadIssueLink[]): string {
  if (links.length === 0) return "";
  const first = links[0]!.displayKey;
  return links.length === 1 ? first : `${first} +${links.length - 1}`;
}

export function ThreadLinkedIssuesControl({
  workspacePath,
  workspaceIdentity,
  taskId,
  taskTitle,
  projectLabel,
  onSelectIssue,
}: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  taskId: string;
  taskTitle?: string;
  projectLabel?: string;
  onSelectIssue?: (link: ThreadIssueLink) => void;
}) {
  const services = useWorkspaceServices(workspacePath, undefined, workspaceIdentity);
  const issueService = services.issueService;
  const [links, setLinks] = useState<ThreadIssueLink[]>([]);
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const identity = workspaceIdentity?.trim() || undefined;
  const projectId = issueProjectWorkspaceKey({ workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) });

  const refresh = useCallback(async () => {
    if (!issueService) return;
    try {
      const next = await issueService.listThreadIssues({
        workspacePath,
        ...(identity ? { workspaceIdentity: identity } : {}),
        taskId,
      });
      setLinks(next);
    } catch {
      // Quietly ignore initial load failure on older hosts without issueService.
    }
  }, [identity, issueService, taskId, workspacePath]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!issueService) return null;

  const projectDescriptor: IssueProjectDescriptor = {
    projectId,
    projectTitle: projectLabel || workspacePath.split("/").filter(Boolean).pop() || workspacePath,
    workspacePath,
    ...(identity ? { workspaceIdentity: identity } : {}),
  };

  const handleLink = async () => {
    const trimmed = reference.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError("");
    try {
      const isUrl = /^https?:\/\//iu.test(trimmed);
      await issueService.linkIssue(
        {
          workspacePath,
          ...(identity ? { workspaceIdentity: identity } : {}),
          projectId,
          taskId,
          ...(taskTitle ? { taskTitle } : {}),
          ...(isUrl ? { url: trimmed } : { key: trimmed }),
          source: "manual",
        },
        [projectDescriptor],
      );
      setReference("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not link issue.");
    } finally {
      setBusy(false);
    }
  };

  const handleUnlink = async (link: ThreadIssueLink) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await issueService.unlinkIssue({
        workspacePath,
        ...(identity ? { workspaceIdentity: identity } : {}),
        projectId,
        taskId,
        issueKey: {
          tracker: link.tracker,
          host: link.host,
          scope: link.scope,
          key: link.key,
        },
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not unlink issue.");
    } finally {
      setBusy(false);
    }
  };

  const summary = summarizeThreadIssues(links);

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost-muted"
          size="sm"
          data-testid="linked-issues-button"
          aria-label={summary ? `Linked issues: ${summary}` : "Linked issues"}
          title="Linked issues"
          className={summary ? "gap-1 px-1.5" : "hidden gap-1 px-1.5 @min-[1160px]/workspace-header:inline-flex"}
        >
          <CircleDotIcon aria-hidden="true" className="size-3.5" />
          <span className="text-ui-sm">{summary || "Issues"}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 max-w-[calc(100vw-2rem)] p-3">
        <section aria-label="Linked issues" data-testid="linked-issues-panel" className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-ui-base font-medium text-foreground">Linked issues</h2>
            <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void refresh()}>
              Refresh
            </Button>
          </div>
          {links.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">No issues are linked to this task.</p>
          ) : (
            <ThreadLinkedIssuesChips
              links={links}
              busy={busy}
              issueService={issueService}
              onSelectIssue={onSelectIssue}
              onUnlink={(link) => void handleUnlink(link)}
            />
          )}
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void handleLink();
            }}
          >
            <Input
              size="sm"
              aria-label="Issue URL or key to link"
              placeholder="Issue URL or key (e.g. #42, ENG-12)"
              value={reference}
              onChange={(event) => setReference(event.target.value)}
            />
            <Button
              type="submit"
              size="sm"
              disabled={busy || reference.trim() === ""}
              data-testid="linked-issues-submit"
            >
              Link
            </Button>
          </form>
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
        </section>
      </PopoverContent>
    </Popover>
  );
}
