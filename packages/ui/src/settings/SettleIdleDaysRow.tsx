// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings -> Git -> "Settle idle workspaces after" (specs/worktrees.md, "Settled shelf").
import type { GitWorkflowSettings } from "@orvlet/shared";
import { SETTLE_IDLE_DAY_CHOICES, normalizeSettleIdleDays, settleIdleDaysToStored } from "@orvlet/shared/workspace-settle";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function SettleIdleDaysRow({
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
      label="Settle idle workspaces after"
      description="A worktree workspace moves to its project's Settled shelf when its pull request merges or closes, or when it has had no activity for this long. Activity is an agent turn, terminal input or a move of the worktree's HEAD. Nothing is deleted; Settle and Keep active in the workspace's menu override this."
      control={
        <Select
          value={String(settleIdleDaysToStored(normalizeSettleIdleDays(stored.workspaceSettleIdleDays)))}
          disabled={saving}
          onValueChange={(value) =>
            void save(
              { workspaceSettleIdleDays: Number(value) },
              Number(value) === 0 ? "Idle workspaces are no longer settled." : `Workspaces settle after ${value} idle ${value === "1" ? "day" : "days"}.`,
            )
          }
        >
          <SelectTrigger size="lg" className="w-56 justify-between" aria-label="Settle idle workspaces after" data-testid="settings-git-settle-idle-days">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SETTLE_IDLE_DAY_CHOICES.map((choice) => (
              <SelectItem key={choice} value={String(choice)}>
                {choice === 1 ? "1 day" : `${choice} days`}
              </SelectItem>
            ))}
            <SelectItem value="0">Never</SelectItem>
          </SelectContent>
        </Select>
      }
    />
  );
}
