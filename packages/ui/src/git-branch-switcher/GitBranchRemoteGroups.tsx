// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Remote branches grouped by remote, and the explicit Fetch strip with its failure message, in the branch picker
// (specs/branch-picker-remotes.md).
import { GitBranchIcon } from "lucide-react";
import type { GitFetchRemotesResult, GitRemoteBranch, GitRemoteBranchGroup, GitRemoteBranchListResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { CommandGroup, CommandItem } from "@/components/ui/command.js";

const GROUP_CLASS =
  "space-y-0.5 p-1 **:[[cmdk-group-heading]]:px-3 **:[[cmdk-group-heading]]:py-2 **:[[cmdk-group-heading]]:text-ui-base **:[[cmdk-group-heading]]:font-medium **:[[cmdk-group-heading]]:text-foreground-subtle";

export function GitBranchRemoteGroups({
  remotes,
  disabled,
  onSelect,
}: {
  remotes: readonly GitRemoteBranchGroup[];
  disabled: boolean;
  onSelect: (branch: GitRemoteBranch) => void;
}) {
  return (
    <>
      {remotes
        .filter((group) => group.branches.length > 0)
        .map((group) => (
          <CommandGroup key={`remote:${group.remote}`} heading={group.remote} data-testid="git-branch-remote-group" data-remote={group.remote} className={GROUP_CLASS}>
            {group.branches.map((branch) => (
              <CommandItem
                key={branch.ref}
                value={`remote ${branch.ref}`}
                data-testid="git-branch-remote-item"
                data-remote-ref={branch.ref}
                disabled={disabled}
                className="items-start gap-3 rounded-lg px-3 py-2 text-ui-base"
                onSelect={() => onSelect(branch)}
              >
                <GitBranchIcon className="mt-0.5 size-4 text-foreground-subtle" />
                <div className="min-w-0 flex-1 truncate text-left text-ui-base font-medium text-foreground">{branch.name}</div>
              </CommandItem>
            ))}
          </CommandGroup>
        ))}
    </>
  );
}

export function GitBranchFetchStrip({
  remoteBranches,
  fetchState,
  onFetch,
}: {
  remoteBranches: GitRemoteBranchListResult | null;
  fetchState: { pending: boolean; result: GitFetchRemotesResult | null };
  onFetch: () => void;
}) {
  if (!remoteBranches || remoteBranches.remotes.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 border-t border-border px-2 py-1.5" data-testid="git-branch-fetch">
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={fetchState.pending} onClick={onFetch} data-testid="git-branch-fetch-button">
          {fetchState.pending ? "Fetching…" : "Fetch remotes"}
        </Button>
        <span className="text-ui-sm text-foreground-subtle">Remote branches come from the last fetch.</span>
      </div>
      {fetchState.result?.status === "failed" ? (
        <p className="text-ui-sm text-destructive" role="alert" data-testid="git-branch-fetch-error">
          The fetch failed: {fetchState.result.message} The list below is from the last successful fetch.
        </p>
      ) : null}
    </div>
  );
}
