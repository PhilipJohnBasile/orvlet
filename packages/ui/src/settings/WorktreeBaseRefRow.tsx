// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings -> Git -> "Start new worktrees from" (specs/worktrees.md, "Worktree settings").
import type { GitWorkflowSettings, WorktreeBaseRefSetting } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function WorktreeBaseRefRow({
  stored,
  saving,
  save,
}: {
  stored: GitWorkflowSettings;
  saving: boolean;
  save: (patch: Partial<GitWorkflowSettings>, message: string) => Promise<void>;
}) {
  return (
    <SettingsRow
      label="Start new worktrees from"
      description="Used when you leave the starting branch empty. The remote default branch is the remote's HEAD (for example origin/main); without one, the worktree starts at HEAD."
      control={
        <Select
          value={stored.worktreeBaseRef ?? "head"}
          disabled={saving}
          onValueChange={(value) =>
            void save(
              { worktreeBaseRef: value as WorktreeBaseRefSetting },
              value === "remote-default"
                ? "New worktrees start from the remote default branch."
                : "New worktrees start from HEAD.",
            )
          }
        >
          <SelectTrigger size="lg" className="w-56 justify-between" aria-label="Start new worktrees from" data-testid="settings-git-worktree-base">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="head">Current HEAD</SelectItem>
            <SelectItem value="remote-default">Remote default branch</SelectItem>
          </SelectContent>
        </Select>
      }
    />
  );
}
