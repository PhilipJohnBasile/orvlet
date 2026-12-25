// "Remove agent credits when merging" in a merge dialog (specs/github.md, row 3050): a checkbox and
// the exact lines the Host would remove from the merge or squash commit message, read before the
// user confirms. A rebase merge and a merge queue keep GitHub's own message, and the note says so.
import { useEffect, useState } from "react";
import type { GitHubMergeMessagePreviewResult } from "@orvlet/shared";
import { Checkbox } from "@/components/ui/checkbox.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export function MergeAgentCreditsOption({
  workspacePath,
  workspaceIdentity,
  number,
  method,
  checked,
  onCheckedChange,
  disabled,
  testIdPrefix = "git-merge",
}: {
  workspacePath: string;
  workspaceIdentity?: string | undefined;
  number: number;
  method: "merge" | "squash" | "rebase";
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  testIdPrefix?: string;
}) {
  const { gitService } = useServices();
  const [preview, setPreview] = useState<GitHubMergeMessagePreviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setPreview(null);
    setError(null);
    if (!checked || method === "rebase") return;
    let cancelled = false;
    void gitService
      .previewMergeMessage({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), number, method })
      .then((result) => {
        if (cancelled) return;
        if (result.ok) setPreview(result.value);
        else setError(result.error.message);
      })
      .catch((nextError: unknown) => !cancelled && setError(getErrorMessage(nextError)));
    return () => {
      cancelled = true;
    };
  }, [checked, gitService, method, number, workspaceIdentity, workspacePath]);

  return (
    <div className="flex flex-col gap-1.5" data-testid={`${testIdPrefix}-agent-credits`}>
      <label className="flex items-center gap-2 text-ui-base text-foreground">
        <Checkbox
          checked={checked}
          disabled={disabled}
          onCheckedChange={(next) => onCheckedChange(next === true)}
          data-testid={`${testIdPrefix}-agent-credits-toggle`}
        />
        Remove agent credits from the commit message
      </label>
      {checked && method === "rebase" ? (
        <p className="text-ui-sm text-foreground-subtle">A rebase merge keeps the original commits, so nothing is removed.</p>
      ) : null}
      {checked && method !== "rebase" && error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
      {checked && method !== "rebase" && preview ? (
        !preview.applies ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid={`${testIdPrefix}-agent-credits-note`}>
            {preview.reason}
          </p>
        ) : preview.removed.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid={`${testIdPrefix}-agent-credits-note`}>
            No agent credits found; GitHub's message is used as it is.
          </p>
        ) : (
          <div className="flex flex-col gap-1" data-testid={`${testIdPrefix}-agent-credits-removed`}>
            <p className="text-ui-sm text-foreground-subtle">These lines will be removed from the commit message. Human co-authors and the pull request's commits are not changed.</p>
            <ul className="rounded bg-muted px-2 py-1 font-mono text-ui-xs">
              {preview.removed.map((line) => (
                <li key={line} className="break-all">{line}</li>
              ))}
            </ul>
          </div>
        )
      ) : null}
    </div>
  );
}
