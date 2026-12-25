// Settings → Git (specs/worktrees.md, "Worktree settings"; specs/commit-and-pr-instructions.md).
// Stored as `gitWorkflow` in local settings; the Host that owns a workspace applies it.
import { useEffect, useState } from "react";
import {
  DEFAULT_ARCHIVED_WORKTREE_DAYS,
  DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS,
  WORKTREE_KEEP_LIMIT_MAX,
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  GIT_INSTRUCTIONS_MAX_CHARS,
  WORKTREE_AUTO_CLEANUP_MAX_DAYS,
  parseWorktreeSparsePaths,
  validateWorktreeBranchPrefix,
  validateWorktreeRootDirectory,
  validateWorktreeSparsePaths,
  type GitInstructionsView,
  type GitWorkflowSettings,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { GitAutoCommitSection } from "@/settings/GitAutoCommitSection.js";
import { GitScheduleRows } from "@/settings/GitScheduleRows.js";
import { GitPullAndMergeRows } from "@/settings/GitPullAndMergeRows.js";
import { SettleIdleDaysRow } from "@/settings/SettleIdleDaysRow.js";
import { GitAgentRulesSettings } from "@/settings/GitAgentRulesSettings.js";
import { WorktreeBaseRefRow } from "@/settings/WorktreeBaseRefRow.js";
import { WorktreeFastCheckoutRow } from "@/settings/WorktreeFastCheckoutRow.js";
import { GitWorktreeAutoCleanupSettings } from "@/settings/GitWorktreeAutoCleanupSettings.js";
import { GitSubmoduleInitSettings } from "@/settings/GitSubmoduleInitSettings.js";
import { GitCodeReviewSettings } from "@/settings/GitCodeReviewSettings.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { CrossProjectPullRequestsSection } from "@/settings/CrossProjectPullRequestsSection.js";
import { CrossProjectIssuesSection } from "@/settings/CrossProjectIssuesSection.js";
import { describeProjectFile } from "@/settings/describeProjectFile.js";

export function GitSettingsSection({
  workspacePath,
  workspaceIdentity,
}: {
  /** The active project, for the status of its instruction files. */
  workspacePath?: string | null;
  workspaceIdentity?: string;
}) {
  const { gitService } = useServices();
  const { settings, update } = useSettings();
  const stored: GitWorkflowSettings = settings?.gitWorkflow ?? {};
  const [prefix, setPrefix] = useState("");
  const [rootDirectory, setRootDirectory] = useState("");
  const [days, setDays] = useState("");
  const [sparseText, setSparseText] = useState("");
  const [archivedDays, setArchivedDays] = useState(""); const [keepLimit, setKeepLimit] = useState("");
  const [commitInstructions, setCommitInstructions] = useState(""); const [pullRequestInstructions, setPullRequestInstructions] = useState("");
  const [saving, setSaving] = useState(false);
  const [projectView, setProjectView] = useState<GitInstructionsView | null>(null);

  useEffect(() => {
    setPrefix(stored.worktreeBranchPrefix ?? DEFAULT_WORKTREE_BRANCH_PREFIX);
    setRootDirectory(stored.worktreeRootDirectory ?? "");
    setDays(String(stored.autoCleanupAfterDays ?? DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS));
    setSparseText((stored.worktreeSparsePaths ?? []).join("\n"));
    setArchivedDays(String(stored.archivedWorktreeDays ?? DEFAULT_ARCHIVED_WORKTREE_DAYS));
    setKeepLimit(stored.worktreeKeepLimit ? String(stored.worktreeKeepLimit) : "");
    setCommitInstructions(stored.commitInstructions ?? "");
    setPullRequestInstructions(stored.pullRequestInstructions ?? "");
  }, [
    stored.worktreeBranchPrefix,
    stored.worktreeRootDirectory,
    stored.autoCleanupAfterDays,
    stored.worktreeSparsePaths,
    stored.archivedWorktreeDays,
    stored.worktreeKeepLimit,
    stored.commitInstructions,
    stored.pullRequestInstructions,
  ]);

  useEffect(() => {
    if (!workspacePath) {
      setProjectView(null);
      return;
    }
    let cancelled = false;
    void gitService
      .getGitInstructions({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
      .then((view) => {
        if (!cancelled) setProjectView(view);
      })
      .catch(() => {
        if (!cancelled) setProjectView(null);
      });
    return () => {
      cancelled = true;
    };
  }, [gitService, workspaceIdentity, workspacePath]);

  const prefixError = validateWorktreeBranchPrefix(prefix.trim());
  const rootError = validateWorktreeRootDirectory(rootDirectory.trim());
  const sparsePaths = parseWorktreeSparsePaths(sparseText);
  const sparseError = validateWorktreeSparsePaths(sparsePaths);
  const sparseDirty = sparsePaths.join("\n") !== (stored.worktreeSparsePaths ?? []).join("\n");
  const parsedArchivedDays = Number(archivedDays);
  const archivedDaysError =
    Number.isInteger(parsedArchivedDays) && parsedArchivedDays >= 1 && parsedArchivedDays <= WORKTREE_AUTO_CLEANUP_MAX_DAYS
      ? null
      : `Enter a whole number of days from 1 to ${WORKTREE_AUTO_CLEANUP_MAX_DAYS}.`;
  const parsedKeepLimit = keepLimit.trim() ? Number(keepLimit) : null;
  const keepLimitError =
    parsedKeepLimit === null || (Number.isInteger(parsedKeepLimit) && parsedKeepLimit >= 1 && parsedKeepLimit <= WORKTREE_KEEP_LIMIT_MAX)
      ? null
      : `Enter a whole number from 1 to ${WORKTREE_KEEP_LIMIT_MAX}, or leave it empty for no limit.`;
  const parsedDays = Number(days);
  const daysError =
    Number.isInteger(parsedDays) && parsedDays >= 1 && parsedDays <= WORKTREE_AUTO_CLEANUP_MAX_DAYS
      ? null
      : `Enter a whole number of days from 1 to ${WORKTREE_AUTO_CLEANUP_MAX_DAYS}.`;
  const worktreeDirty =
    prefix.trim() !== (stored.worktreeBranchPrefix ?? DEFAULT_WORKTREE_BRANCH_PREFIX) ||
    rootDirectory.trim() !== (stored.worktreeRootDirectory ?? "") ||
    days.trim() !== String(stored.autoCleanupAfterDays ?? DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS) ||
    archivedDays.trim() !== String(stored.archivedWorktreeDays ?? DEFAULT_ARCHIVED_WORKTREE_DAYS) ||
    keepLimit.trim() !== (stored.worktreeKeepLimit ? String(stored.worktreeKeepLimit) : "") ||
    sparseDirty;
  const instructionsDirty =
    commitInstructions.trim() !== (stored.commitInstructions ?? "") ||
    pullRequestInstructions.trim() !== (stored.pullRequestInstructions ?? "");

  const save = async (patch: Partial<GitWorkflowSettings>, message: string) => {
    setSaving(true);
    try {
      await update({ gitWorkflow: { ...stored, ...patch } });
      toast(message);
    } catch (error) {
      logger.warn("[git-settings] could not save", { error: getErrorMessage(error) });
      toast("Could not save the Git settings.", { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-8">
      <SettingsSubsection
        title="Worktrees"
        description="How Orvlet names and places the worktrees it creates for tasks. Changes apply to new worktrees; existing ones stay where they are."
      >
        <SettingsRow
          label="Branch prefix"
          description={prefixError ?? "New worktree branches start with this, for example orvlet/fix-login."}
          control={
            <Input
              aria-label="Branch prefix"
              className="w-48"
              value={prefix}
              data-testid="settings-git-branch-prefix"
              onChange={(event) => setPrefix(event.target.value)}
            />
          }
        />
        <SettingsRow
          label="Worktrees folder"
          description={
            rootError ?? "Leave empty to use Orvlet's data folder. Must be outside your repositories."
          }
          controlLayout="wide"
          control={
            <Input
              aria-label="Worktrees folder"
              value={rootDirectory}
              placeholder="Default (Orvlet's data folder)"
              data-testid="settings-git-worktree-root"
              onChange={(event) => setRootDirectory(event.target.value)}
            />
          }
        />
        <WorktreeBaseRefRow stored={stored} saving={saving} save={save} />
        <SettingsRow
          label="Sparse checkout paths"
          description={
            sparseError ??
            "One directory per line, relative to the repository root. New task worktrees check out only these and the files at the root. Empty checks out everything."
          }
          controlLayout="wide"
          control={
            <Textarea
              aria-label="Sparse checkout paths"
              rows={3}
              value={sparseText}
              placeholder={"packages/app\npackages/shared"}
              data-testid="settings-git-worktree-sparse"
              onChange={(event) => setSparseText(event.target.value)}
            />
          }
        />
        <SwitchRow
          label="Fetch before creating"
          description="Fetch the base branch's remote with your own Git credentials before creating a worktree, so a remote base is current. Uses the network; a failed fetch does not stop creation."
          checked={stored.fetchBeforeCreatingWorktree === true}
          disabled={saving}
          testId="settings-git-fetch-before-create"
          onChange={(checked) =>
            save({ fetchBeforeCreatingWorktree: checked }, checked ? "Worktrees will fetch first." : "Worktrees will not fetch.")
          }
        />
        <WorktreeFastCheckoutRow stored={stored} saving={saving} save={save} />
        <GitSubmoduleInitSettings
          stored={stored}
          saving={saving}
          save={save}
          workspacePath={workspacePath}
          {...(workspaceIdentity ? { workspaceIdentity } : {})}
        />
        <GitScheduleRows stored={stored} saving={saving} save={save} />
        <GitPullAndMergeRows stored={stored} saving={saving} save={save} />
        <SettleIdleDaysRow stored={stored} saving={saving} save={save} />
        <SwitchRow
          label="Offer to clean up worktrees"
          description="The Git pane lists worktrees that are merged, or unchanged and old, with no uncommitted changes, and asks before removing any. Branches are kept. Unmerged or uncommitted work is never offered."
          checked={stored.autoCleanupWorktrees === true}
          disabled={saving}
          testId="settings-git-auto-cleanup"
          onChange={(checked) =>
            save({ autoCleanupWorktrees: checked }, checked ? "Cleanup suggestions are on." : "Cleanup suggestions are off.")
          }
        />
        <SwitchRow
          label="Finish worktree tasks with a draft pull request"
          description="When a turn of a task in an Orvlet worktree finishes successfully, commit its changes, push the worktree's branch with your own Git credentials and open a draft pull request (or keep the open one) instead of waiting for you. Uses the network and GitHub CLI or your saved token. Nothing is merged."
          checked={stored.finishWorktreeTasksWithDraftPullRequest === true}
          disabled={saving}
          testId="settings-git-finish-worktree-tasks"
          onChange={(checked) =>
            save(
              { finishWorktreeTasksWithDraftPullRequest: checked },
              checked ? "Worktree tasks will open draft pull requests." : "Worktree tasks will wait for you.",
            )
          }
        />
        <SwitchRow
          label="Clean up worktrees of archived tasks"
          description="When every task of an Orvlet worktree has been archived and none was opened for the days below, save a verified snapshot of its changes and remove the checkout. The branch stays; opening or unarchiving the task restores the worktree with its changes. A worktree whose changes cannot be saved (for example with ignored or linked files) is kept."
          checked={stored.cleanUpArchivedWorktrees === true}
          disabled={saving}
          testId="settings-git-archived-worktree-cleanup"
          onChange={(checked) =>
            save({ cleanUpArchivedWorktrees: checked }, checked ? "Archived tasks' worktrees will be cleaned up." : "Archived tasks' worktrees stay on disk.")
          }
        />
        <SettingsRow
          label="Clean up after"
          description={archivedDaysError ?? "Days since the tasks were archived or the worktree was last opened."}
          control={
            <Input
              aria-label="Archived worktree days"
              className="w-24"
              inputMode="numeric"
              value={archivedDays}
              data-testid="settings-git-archived-worktree-days"
              onChange={(event) => setArchivedDays(event.target.value)}
            />
          }
        />
        <SettingsRow
          label="Keep at most"
          description={keepLimitError ?? "Task worktrees per repository; beyond it the least recently used are cleaned up the same way (snapshot first). Empty means no limit."}
          control={
            <Input
              aria-label="Worktree limit"
              className="w-24"
              inputMode="numeric"
              value={keepLimit}
              placeholder="No limit"
              data-testid="settings-git-worktree-keep-limit"
              onChange={(event) => setKeepLimit(event.target.value)}
            />
          }
        />
        <SettingsRow
          label="Unchanged worktrees count as old after"
          description={daysError ?? "Days since a worktree without new commits was created."}
          control={
            <Input
              aria-label="Days"
              className="w-24"
              inputMode="numeric"
              value={days}
              data-testid="settings-git-cleanup-days"
              onChange={(event) => setDays(event.target.value)}
            />
          }
        />
        <div className="flex justify-end px-4">
          <Button
            type="button"
            size="sm"
            disabled={saving || !worktreeDirty || Boolean(prefixError || rootError || daysError || sparseError || archivedDaysError || keepLimitError)}
            data-testid="settings-git-worktrees-save"
            onClick={() =>
              void save(
                {
                  worktreeBranchPrefix: prefix.trim(),
                  worktreeRootDirectory: rootDirectory.trim(),
                  autoCleanupAfterDays: parsedDays,
                  worktreeSparsePaths: sparsePaths,
                  archivedWorktreeDays: parsedArchivedDays,
                  ...(parsedKeepLimit === null ? { worktreeKeepLimit: undefined } : { worktreeKeepLimit: parsedKeepLimit }),
                },
                "Saved the worktree settings.",
              )
            }
          >
            Save
          </Button>
        </div>
      </SettingsSubsection>

      <GitWorktreeAutoCleanupSettings stored={stored} saving={saving} save={save} workspacePath={workspacePath} {...(workspaceIdentity ? { workspaceIdentity } : {})} />
      <GitCodeReviewSettings stored={stored} saving={saving} save={save} />
      <GitAgentRulesSettings stored={stored} saving={saving} save={save} />

      <GitAutoCommitSection {...(workspacePath ? { workspacePath } : {})} {...(workspaceIdentity ? { workspaceIdentity } : {})} />

      <SettingsSubsection
        title="Commit and pull request instructions"
        description="Used when the agent writes a commit message or pull request text, by Generate commit message and by Draft description. They never commit, push or open a pull request on their own."
      >
        <div className="space-y-2 px-4 py-3">
          <label className="block text-ui-base font-medium text-foreground" htmlFor="settings-git-commit-instructions">
            Commit message instructions
          </label>
          <Textarea
            id="settings-git-commit-instructions"
            rows={4}
            maxLength={GIT_INSTRUCTIONS_MAX_CHARS}
            value={commitInstructions}
            placeholder="For example: Start the subject with the ticket id. Use the imperative mood."
            onChange={(event) => setCommitInstructions(event.target.value)}
          />
          <label className="block pt-2 text-ui-base font-medium text-foreground" htmlFor="settings-git-pr-instructions">
            Pull request instructions
          </label>
          <Textarea
            id="settings-git-pr-instructions"
            rows={4}
            maxLength={GIT_INSTRUCTIONS_MAX_CHARS}
            value={pullRequestInstructions}
            placeholder="For example: Add Summary and Testing sections. Link the issue."
            onChange={(event) => setPullRequestInstructions(event.target.value)}
          />
          <p className="text-ui-sm text-foreground-subtle">
            Projects can add their own in <code>.orvlet/commit-instructions.md</code> and{" "}
            <code>.orvlet/pull-request-instructions.md</code>; they are used only in trusted folders and come after
            yours.
          </p>
          {projectView ? (
            <ul className="text-ui-sm text-foreground-subtle" data-testid="settings-git-project-files">
              <li>
                <code>{projectView.projectCommit.path}</code>: {describeProjectFile(projectView.projectCommit)}
              </li>
              <li>
                <code>{projectView.projectPullRequest.path}</code>: {describeProjectFile(projectView.projectPullRequest)}
              </li>
            </ul>
          ) : null}
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              disabled={saving || !instructionsDirty}
              data-testid="settings-git-instructions-save"
              onClick={() =>
                void save(
                  {
                    commitInstructions: commitInstructions.trim(),
                    pullRequestInstructions: pullRequestInstructions.trim(),
                  },
                  "Saved the instructions. New and reopened tasks use them.",
                )
              }
            >
              Save
            </Button>
          </div>
        </div>
      </SettingsSubsection>
      <CrossProjectPullRequestsSection />
      <CrossProjectIssuesSection />
    </div>
  );
}
