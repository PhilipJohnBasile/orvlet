// Settings → Git → "Branch naming" (specs/worktrees.md, "Worktree branch names", row 3041): the
// static prefix (default), a model-chosen semantic prefix, or custom instructions.
import { useEffect, useState } from "react";
import {
  WORKTREE_BRANCH_NAMING_INSTRUCTIONS_MAX_CHARS,
  type GitWorkflowSettings,
  type WorktreeBranchNamingMode,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function WorktreeBranchNamingRow({
  stored,
  saving,
  save,
}: {
  stored: GitWorkflowSettings;
  saving: boolean;
  save: (patch: Partial<GitWorkflowSettings>, message: string) => Promise<void>;
}) {
  const mode: WorktreeBranchNamingMode = stored.worktreeBranchNaming?.mode ?? "prefix";
  const [instructions, setInstructions] = useState(stored.worktreeBranchNaming?.instructions ?? "");
  useEffect(() => setInstructions(stored.worktreeBranchNaming?.instructions ?? ""), [stored.worktreeBranchNaming?.instructions]);
  const trimmed = instructions.trim();
  return (
    <>
      <SettingsRow
        label="Branch naming"
        description="Prefix uses the branch prefix and the task title. Semantic asks your model for a prefix such as feat/ or fix/. Custom follows your instructions. If the model fails, takes too long or picks a name that is taken or not a valid branch name, the prefix branch is used instead and the worktree is still created."
        control={
          <Select
            value={mode}
            disabled={saving}
            onValueChange={(value) => {
              const next = value as WorktreeBranchNamingMode;
              if (next === "prefix") void save({ worktreeBranchNaming: { mode: "prefix" } }, "New worktree branches use the prefix.");
              else if (next === "semantic") void save({ worktreeBranchNaming: { mode: "semantic" } }, "Your model will choose a semantic prefix for new worktree branches.");
              else if (trimmed) void save({ worktreeBranchNaming: { mode: "custom", instructions: trimmed } }, "New worktree branches follow your instructions.");
              else void save({ worktreeBranchNaming: { mode: "prefix" } }, "Write the instructions below, then save them.");
            }}
          >
            <SelectTrigger size="lg" className="w-56 justify-between" aria-label="Branch naming" data-testid="settings-git-branch-naming">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="prefix">Prefix and task title</SelectItem>
              <SelectItem value="semantic">Model-chosen semantic prefix</SelectItem>
              <SelectItem value="custom">Custom instructions</SelectItem>
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Branch naming instructions"
        description="For custom naming: issue IDs, namespaces and casing, for example: use the issue number from the task as ENG-123/short-title in lowercase."
        controlLayout="wide"
        control={
          <div className="flex flex-col gap-2">
            <Textarea
              aria-label="Branch naming instructions"
              rows={3}
              maxLength={WORKTREE_BRANCH_NAMING_INSTRUCTIONS_MAX_CHARS}
              value={instructions}
              data-testid="settings-git-branch-naming-instructions"
              onChange={(event) => setInstructions(event.target.value)}
            />
            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                disabled={saving || !trimmed || (mode === "custom" && trimmed === (stored.worktreeBranchNaming?.instructions ?? ""))}
                data-testid="settings-git-branch-naming-save"
                onClick={() => void save({ worktreeBranchNaming: { mode: "custom", instructions: trimmed } }, "New worktree branches follow your instructions.")}
              >
                Save instructions
              </Button>
            </div>
          </div>
        }
      />
    </>
  );
}
