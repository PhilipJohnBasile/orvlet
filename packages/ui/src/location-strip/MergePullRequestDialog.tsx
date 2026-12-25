// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useState } from "react";
import type { GitHubPullRequest } from "@orvlet/shared";
import { LoaderIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Label } from "@/components/ui/label.js";
import { MergeAgentCreditsOption } from "@/git-action-menu/MergeAgentCreditsOption.js";
import { loadMergePrefs } from "@/git-action-menu/mergePrefs.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export type MergeMethod = "merge" | "squash" | "rebase";

const METHOD_LABELS: Record<MergeMethod, string> = {
  merge: "Merge commit",
  squash: "Squash and merge",
  rebase: "Rebase and merge",
};

/**
 * Per-merge confirmation for the location strip (specs/github.md "Merge from the location strip").
 * It names the pull request, its branches, the method and the head commit the Host will insist on.
 */
export function MergePullRequestDialog({
  workspacePath,
  workspaceIdentity,
  pullRequest,
  pending,
  error,
  onCancel,
  onConfirm,
}: {
  workspacePath: string;
  workspaceIdentity?: string | undefined;
  pullRequest: GitHubPullRequest | null;
  pending: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (method: MergeMethod, headSha: string, removeAgentCredits: boolean) => void;
}) {
  const [method, setMethod] = useState<MergeMethod>("merge");
  // Row 3050: the project's remembered choice wins over the Settings → Git default.
  const { settings } = useSettings();
  const [removeCredits, setRemoveCredits] = useState(false);
  const opened = pullRequest !== null;
  useEffect(() => {
    if (!opened) return;
    let storage: Storage | null = null;
    try {
      storage = globalThis.localStorage ?? null;
    } catch {
      storage = null;
    }
    const remembered = loadMergePrefs(storage, workspaceIdentity?.trim() || workspacePath).removeAgentCredits;
    setRemoveCredits(remembered ?? settings?.gitWorkflow?.removeAgentCreditsOnMerge === true);
  }, [opened, settings?.gitWorkflow?.removeAgentCreditsOnMerge, workspaceIdentity, workspacePath]);
  const headSha = pullRequest?.headSha ?? null;
  return (
    <Dialog open={pullRequest !== null} onOpenChange={(next) => !next && !pending && onCancel()}>
      <DialogContent className="max-w-md gap-4" data-testid="location-strip-merge-dialog">
        <DialogHeader>
          <DialogTitle>{pullRequest ? `Merge pull request #${pullRequest.number}?` : "Merge pull request?"}</DialogTitle>
          <DialogDescription>
            {pullRequest
              ? `${pullRequest.title}. ${pullRequest.headRefName} into ${pullRequest.baseRefName}. Orvlet merges only if the head is still ${headSha ? headSha.slice(0, 12) : "unknown"} and its checks pass.`
              : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="location-strip-merge-method">Merge method</Label>
          <Select value={method} disabled={pending} onValueChange={(nextValue) => setMethod(nextValue as MergeMethod)}>
<SelectTrigger size="sm" className="h-7" id="location-strip-merge-method">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {(Object.keys(METHOD_LABELS) as MergeMethod[]).map((key) => (
              <SelectItem value={key} key={key}>
                {METHOD_LABELS[key]}
              </SelectItem>
            ))}
          </SelectContent>
</Select>
        </div>
        {pullRequest ? (
          <MergeAgentCreditsOption
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            number={pullRequest.number}
            method={method}
            checked={removeCredits}
            onCheckedChange={setRemoveCredits}
            disabled={pending}
            testIdPrefix="location-strip-merge"
          />
        ) : null}
        {!headSha ? (
          <p className="text-ui-base text-destructive">This host did not report the head commit, so it cannot be merged from here.</p>
        ) : null}
        {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={pending} onClick={onCancel}>
            Not now
          </Button>
          <Button
            type="button"
            disabled={pending || !headSha}
            data-testid="location-strip-merge-confirm"
            onClick={() => headSha && onConfirm(method, headSha, removeCredits)}
          >
            {pending ? <LoaderIcon className="animate-spin" /> : null}
            Merge
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
