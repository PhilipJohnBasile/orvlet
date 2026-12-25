// Settings → Git: Branch naming (row 3041), "Pull the default branch automatically" (row 3040) and
// "Remove agent credits when merging" (row 3050).
import type { GitWorkflowSettings } from "@orvlet/shared";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { WorktreeBranchNamingRow } from "@/settings/WorktreeBranchNamingRow.js";

export function GitPullAndMergeRows({
  stored,
  saving,
  save,
}: {
  stored: GitWorkflowSettings;
  saving: boolean;
  save: (patch: Partial<GitWorkflowSettings>, message: string) => Promise<void>;
}) {
  return (
    <>
      <WorktreeBranchNamingRow stored={stored} saving={saving} save={save} />
      <SwitchRow
        label="Pull the default branch automatically"
        description="When a local project opens, fast-forward its default branch from its upstream, only if the checkout is on that branch, has no uncommitted changes and no local commits. It never merges, rebases, stashes or forces, does nothing while Work offline is on or a task is running, and says why on the project's hover card when it skips. Uses the network."
        checked={stored.autoPullDefaultBranch === true}
        disabled={saving}
        testId="settings-git-auto-pull-default"
        onChange={(checked) =>
          save({ autoPullDefaultBranch: checked }, checked ? "The default branch will be pulled when a project opens." : "The default branch is no longer pulled automatically.")
        }
      />
      <SwitchRow
        label="Remove agent credits when merging"
        description="On a GitHub merge or squash, remove recognized agent co-author and generated-by lines (for example Co-authored-by: Claude and Generated with Codex) from the merge commit message. Human co-authors are kept, the pull request's own commits are never changed, and rebase merges and merge queues are left alone. The merge dialog shows exactly what will be removed and can override this per project."
        checked={stored.removeAgentCreditsOnMerge === true}
        disabled={saving}
        testId="settings-git-remove-agent-credits"
        onChange={(checked) =>
          save({ removeAgentCreditsOnMerge: checked }, checked ? "Merges will remove agent credits." : "Merges keep the commit message GitHub proposes.")
        }
      />
    </>
  );
}
