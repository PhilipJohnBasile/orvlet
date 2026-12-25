// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings -> Git -> "Fast worktree checkout (macOS APFS)" (row 3296, specs/worktrees.md).
import type { GitWorkflowSettings } from "@orvlet/shared";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

export function WorktreeFastCheckoutRow({
  stored,
  saving,
  save,
}: {
  stored: GitWorkflowSettings;
  saving: boolean;
  save: (patch: Partial<GitWorkflowSettings>, message: string) => Promise<void>;
}) {
  return (
    <SwitchRow
      label="Fast worktree checkout (macOS APFS)"
      description="Opt in to copy-on-write cloning on macOS APFS volumes to speed up new full worktrees. Falls back cleanly to standard git worktree on unsupported volumes; turning this off deletes the checkout cache immediately."
      checked={stored.fastWorktreeCheckout === true}
      disabled={saving}
      testId="settings-git-fast-worktree-checkout"
      onChange={(checked) =>
        save(
          { fastWorktreeCheckout: checked },
          checked
            ? "Fast worktree checkout is on."
            : "Fast worktree checkout is off and its cache was cleared.",
        )
      }
    />
  );
}
