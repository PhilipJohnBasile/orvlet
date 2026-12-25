// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Label tooltip pills and GitLab MR lifecycle actions (revert with explicit confirmation,
// resolve overview discussion, toggle fork maintainer edits) for ForgePullRequestPanel
// (specs/forge-files-worktree-dx.md).
import { useState } from "react";
import type { ForgeCapability, ForgePullRequest } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { PrLabelPill } from "./PrLabelPill.js";

export function ForgePullRequestLifecycleBar({
  pr,
  actions,
  pending,
  onRevert,
  onResolveDiscussion,
  onToggleAllowCollaboration,
}: {
  pr: ForgePullRequest;
  actions: readonly ForgeCapability[];
  pending: boolean;
  onRevert: () => void;
  onResolveDiscussion: (discussionId: string, resolved: boolean) => void;
  onToggleAllowCollaboration: (nextValue: boolean) => void;
}) {
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [discussionOpen, setDiscussionOpen] = useState(false);
  const [discussionId, setDiscussionId] = useState("");
  const [resolveTarget, setResolveTarget] = useState(true);

  const canRevert = actions.includes("revert");
  const canResolveDiscussion = actions.includes("resolve-discussion");
  const canToggleCollab = actions.includes("allow-collaboration");
  const labels = pr.labels ?? [];

  if (labels.length === 0 && !canRevert && !canResolveDiscussion && !canToggleCollab) {
    return null;
  }

  return (
    <div className="flex flex-col gap-1.5" data-testid="forge-pr-lifecycle-bar">
      {labels.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1" data-testid="forge-pr-labels">
          {labels.map((label) => (
            <PrLabelPill key={label.name} label={label} />
          ))}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        {canRevert ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            data-testid="forge-pr-revert"
            onClick={() => setConfirmRevert((current) => !current)}
          >
            Revert…
          </Button>
        ) : null}
        {canToggleCollab ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            data-testid="forge-pr-allow-collaboration"
            onClick={() => onToggleAllowCollaboration(!(pr.allowCollaboration === true))}
          >
            {pr.allowCollaboration === true ? "Disable maintainer edits" : "Allow maintainer edits"}
          </Button>
        ) : null}
        {canResolveDiscussion ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            data-testid="forge-pr-discussion-toggle"
            onClick={() => setDiscussionOpen((current) => !current)}
          >
            Resolve discussion…
          </Button>
        ) : null}
      </div>

      {confirmRevert && canRevert ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-2 text-ui-sm"
          data-testid="forge-pr-revert-confirm"
        >
          <span className="min-w-0 flex-1 text-foreground">
            {`Create a revert for !${pr.number} “${pr.title}”?`}
          </span>
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setConfirmRevert(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={pending}
            data-testid="forge-pr-revert-confirm-submit"
            onClick={() => {
              setConfirmRevert(false);
              onRevert();
            }}
          >
            Confirm revert
          </Button>
        </div>
      ) : null}

      {discussionOpen && canResolveDiscussion ? (
        <form
          className="flex flex-wrap items-center gap-1.5"
          data-testid="forge-pr-discussion-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!discussionId.trim()) return;
            onResolveDiscussion(discussionId.trim(), resolveTarget);
            setDiscussionId("");
            setDiscussionOpen(false);
          }}
        >
          <Input
            aria-label="Discussion ID"
            placeholder="Discussion ID"
            value={discussionId}
            disabled={pending}
            className="h-7 w-44 text-ui-sm"
            data-testid="forge-pr-discussion-id"
            onChange={(event) => setDiscussionId(event.target.value)}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={() => setResolveTarget((current) => !current)}
            data-testid="forge-pr-discussion-mode"
          >
            {resolveTarget ? "Resolve" : "Reopen"}
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={pending || !discussionId.trim()}
            data-testid="forge-pr-discussion-submit"
          >
            Apply
          </Button>
        </form>
      ) : null}
    </div>
  );
}
