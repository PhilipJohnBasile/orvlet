// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Hover preview card for issue links (specs/unified-issues-hub.md), obeying DESIGN.md tokens.
import { useEffect, useState, type ReactNode } from "react";
import type {
  IssueDetail,
  IssueProjectDescriptor,
  IssueRef,
  IssueSummary,
} from "@orvlet/shared/unified-issues";
import type { IIssueService } from "@orvlet/services";
import { Badge } from "@/components/ui/badge.js";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card.js";
import { IssueStateIndicator, issueScopeRoleLabel, issueTrackerLabel } from "./issuePresentation.js";

export interface IssueLinkPreviewProps {
  children: ReactNode;
  /** Optional already-loaded summary or detail; avoids a network fetch when provided. */
  issue?: Pick<
    IssueSummary,
    "tracker" | "scope" | "displayKey" | "title" | "state" | "author" | "writable" | "scopeRole" | "updatedAt"
  > | null;
  /** Optional lazy detail loader when hovering a bare reference. */
  reference?: IssueRef;
  project?: IssueProjectDescriptor;
  issueService?: Pick<IIssueService, "detail">;
  originalUrl?: string;
}

export function IssueLinkPreview({
  children,
  issue,
  reference,
  project,
  issueService,
  originalUrl,
}: IssueLinkPreviewProps) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<IssueDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || issue || loaded || !reference || !issueService) return;
    let cancelled = false;
    void issueService
      .detail(reference, project)
      .then((detail) => {
        if (!cancelled) {
          setLoaded(detail);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load issue preview.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, issue, loaded, reference, project, issueService]);

  const shown = issue ?? loaded;
  const roleLabel = shown ? issueScopeRoleLabel(shown.scopeRole) : null;

  return (
    <HoverCard open={open} onOpenChange={setOpen} openDelay={250} closeDelay={120}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent
        align="start"
        data-testid="issue-link-preview-card"
        className="w-80 max-w-[calc(100vw-2rem)] p-3"
      >
        {shown ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5 text-ui-xs text-foreground-subtle">
              <span className="min-w-0 truncate">{shown.scope}</span>
              <span className="shrink-0 font-mono text-foreground">{shown.displayKey}</span>
              <span aria-hidden="true">·</span>
              <span className="shrink-0">{issueTrackerLabel(shown.tracker)}</span>
              {roleLabel ? <Badge variant="outline">{roleLabel}</Badge> : null}
              {!shown.writable ? <Badge variant="secondary">Read-only</Badge> : null}
            </div>
            <p className="text-ui-base font-medium text-foreground">{shown.title}</p>
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-ui-sm text-foreground-subtle">
              <IssueStateIndicator state={shown.state} />
              {shown.author ? (
                <span className="min-w-0 truncate">by {shown.author.name || shown.author.login}</span>
              ) : null}
            </div>
          </div>
        ) : error ? (
          <div className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            <p>{error}</p>
            {originalUrl ? <p className="truncate font-mono text-ui-xs">{originalUrl}</p> : null}
          </div>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">Loading issue preview…</p>
        )}
      </HoverCardContent>
    </HoverCard>
  );
}
