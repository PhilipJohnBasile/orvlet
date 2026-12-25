// Settings → Git → "Automatic worktree cleanup" (row 3053, specs/worktrees.md): the opt-in policy, the active
// project's inherit / off / custom choice, a preview (dry run), Run now, and the report of recent runs.
import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_WORKTREE_CLEANUP_POLICY,
  WORKTREE_CLEANUP_CRITERIA,
  WORKTREE_CLEANUP_CRITERION_LABEL,
  WORKTREE_CLEANUP_INACTIVE_DAYS,
  type GitWorkflowSettings,
  type WorktreeCleanupCriterion,
  type WorktreeCleanupLocalFiles,
  type WorktreeCleanupPolicy,
  type WorktreeCleanupRunReport,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const LOCAL_FILES_LABEL: Record<WorktreeCleanupLocalFiles, string> = {
  all: "Untracked and ignored files",
  untracked: "Untracked files only",
  none: "None (only unsaved changes and unmerged commits)",
};

function PolicyFields({
  policy,
  disabled,
  idPrefix,
  onChange,
}: {
  policy: WorktreeCleanupPolicy;
  disabled: boolean;
  idPrefix: string;
  onChange: (policy: WorktreeCleanupPolicy) => void;
}) {
  const toggle = (criterion: WorktreeCleanupCriterion, on: boolean) =>
    onChange({ ...policy, criteria: WORKTREE_CLEANUP_CRITERIA.filter((entry) => (entry === criterion ? on : policy.criteria.includes(entry))) });
  return (
    <>
      <SettingsRow
        label="Remove a safe worktree when"
        description="Any one is enough. A worktree is safe only when it has no unsaved changes, its commits are on another branch or in a merged pull request, and no task is using it."
        controlLayout="wide"
        control={
          <div className="flex flex-col gap-2" role="group" aria-label="Cleanup criteria">
            {WORKTREE_CLEANUP_CRITERIA.map((criterion) => (
              <label key={criterion} className="flex items-center gap-2 text-ui-base">
                <Checkbox
                  checked={policy.criteria.includes(criterion)}
                  disabled={disabled}
                  data-testid={`${idPrefix}-criterion-${criterion}`}
                  onCheckedChange={(checked) => toggle(criterion, checked === true)}
                />
                {WORKTREE_CLEANUP_CRITERION_LABEL[criterion]}
              </label>
            ))}
          </div>
        }
      />
      <SettingsRow
        label="Inactive after"
        description={`Days since the worktree was last opened (${WORKTREE_CLEANUP_INACTIVE_DAYS.min}–${WORKTREE_CLEANUP_INACTIVE_DAYS.max}). Used by "Inactive for some days".`}
        control={
          <Input
            aria-label="Inactive days"
            className="w-24"
            inputMode="numeric"
            defaultValue={String(policy.inactiveDays)}
            disabled={disabled}
            data-testid={`${idPrefix}-inactive-days`}
            onBlur={(event) => {
              const days = Number(event.target.value);
              if (Number.isInteger(days) && days >= WORKTREE_CLEANUP_INACTIVE_DAYS.min && days <= WORKTREE_CLEANUP_INACTIVE_DAYS.max && days !== policy.inactiveDays) onChange({ ...policy, inactiveDays: days });
            }}
          />
        }
      />
      <SettingsRow
        label="Local files that keep a worktree"
        description="Files Git does not track. A worktree holding a file of this class is kept; the other classes are deleted with the checkout."
        control={
          <Select value={policy.protectLocalFiles} disabled={disabled} onValueChange={(value) => onChange({ ...policy, protectLocalFiles: value as WorktreeCleanupLocalFiles })}>
            <SelectTrigger size="lg" className="w-72 justify-between" aria-label="Local files that keep a worktree" data-testid={`${idPrefix}-local-files`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(LOCAL_FILES_LABEL) as WorktreeCleanupLocalFiles[]).map((value) => (
                <SelectItem key={value} value={value}>
                  {LOCAL_FILES_LABEL[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
    </>
  );
}

const formatBytes = (bytes: number | null) =>
  bytes === null ? "size unknown" : bytes <= 0 ? "0 KB" : bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

export function WorktreeCleanupReport({ report }: { report: WorktreeCleanupRunReport }) {
  const removed = report.projects.flatMap((project) => project.removed);
  const kept = report.projects.flatMap((project) => project.kept);
  const failed = report.projects.flatMap((project) => project.failed);
  return (
    <section aria-label="Cleanup report" data-testid="worktree-cleanup-report" data-dry-run={String(report.dryRun)} className="space-y-2 px-4 py-3 text-ui-sm">
      <p role="status" className="font-medium" data-testid="worktree-cleanup-report-summary">
        {report.dryRun ? "Preview: would remove" : "Removed"} {removed.length}, kept {kept.length}, failed {failed.length} ({report.trigger}, {new Date(report.at).toLocaleString()})
      </p>
      <ul className="space-y-1" aria-label="Removed worktrees">
        {removed.map((entry) => (
          <li key={entry.path} data-cleanup-removed={entry.path}>
            <code>{entry.branch ?? entry.path}</code> · {entry.criteria.map((criterion) => WORKTREE_CLEANUP_CRITERION_LABEL[criterion]).join(", ")} · {formatBytes(entry.sizeBytes)} · safe: {entry.safeBecause}
          </li>
        ))}
      </ul>
      <ul className="space-y-1 text-foreground-subtle" aria-label="Kept worktrees">
        {kept.map((entry) => (
          <li key={entry.path} data-cleanup-kept={entry.path}>
            <code>{entry.branch ?? entry.path}</code> kept: {entry.reason}
          </li>
        ))}
      </ul>
      <ul className="space-y-1 text-danger" aria-label="Failed removals">
        {failed.map((entry) => (
          <li key={entry.path} data-cleanup-failed={entry.path}>
            <code>{entry.branch ?? entry.path}</code> failed: {entry.message}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function GitWorktreeAutoCleanupSettings({
  stored,
  saving,
  save,
  workspacePath,
  workspaceIdentity,
}: {
  stored: GitWorkflowSettings;
  saving: boolean;
  save: (patch: Partial<GitWorkflowSettings>, message: string) => Promise<void>;
  workspacePath?: string | null;
  workspaceIdentity?: string;
}) {
  const { gitService } = useServices();
  const current = stored.automaticWorktreeCleanup ?? { enabled: false, policy: DEFAULT_WORKTREE_CLEANUP_POLICY };
  const projectKey = workspaceIdentity?.trim() || workspacePath || "";
  const projectSetting = projectKey ? (current.projects?.[projectKey] ?? { mode: "inherit" as const }) : null;
  const [reports, setReports] = useState<WorktreeCleanupRunReport[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reload = useCallback(async () => setReports(await gitService.getWorktreeCleanupReports().catch(() => [])), [gitService]);
  // The Host also runs the policy by itself (startup, a change, every hour): keep the shown report current.
  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => void reload(), 4_000);
    return () => window.clearInterval(timer);
  }, [reload]);

  const run = async (dryRun: boolean) => {
    setBusy(true);
    setError("");
    try {
      await gitService.runWorktreeCleanupPolicy({ dryRun });
      await reload();
    } catch (caught) {
      setError(getErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };
  const setProject = (next: NonNullable<typeof projectSetting>) =>
    save({ automaticWorktreeCleanup: { ...current, projects: { ...current.projects, [projectKey]: next } } }, "Saved the cleanup setting for this project.");

  return (
    <SettingsSubsection
      title="Automatic worktree cleanup"
      description="Off by default. The Host removes safe worktrees at startup, when you change this and every hour, and keeps their branches. It never removes unmerged, unsaved or in-use work, and it reports every removal, keep and failure."
    >
      <SwitchRow
        label="Clean up worktrees automatically"
        description="Applies to every project that does not have its own choice below."
        checked={current.enabled}
        disabled={saving}
        testId="settings-git-auto-worktree-cleanup"
        onChange={(enabled) => save({ automaticWorktreeCleanup: { ...current, enabled } }, enabled ? "Automatic worktree cleanup is on." : "Automatic worktree cleanup is off.")}
      />
      <PolicyFields
        policy={current.policy}
        disabled={saving}
        idPrefix="settings-git-auto-cleanup"
        onChange={(policy) => void save({ automaticWorktreeCleanup: { ...current, policy } }, "Saved the cleanup policy.")}
      />
      {projectSetting ? (
        <>
          <SettingsRow
            label="This project"
            description="Inherit follows the policy above, Off never cleans this project, Custom uses its own criteria even when the global switch is off."
            control={
              <Select
                value={projectSetting.mode}
                disabled={saving}
                onValueChange={(mode) =>
                  void setProject(mode === "custom" ? { mode: "custom", policy: projectSetting.mode === "custom" ? projectSetting.policy : current.policy } : { mode: mode as "inherit" | "off" })
                }
              >
                <SelectTrigger size="lg" className="w-56 justify-between" aria-label="Cleanup for this project" data-testid="settings-git-auto-cleanup-project">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="inherit">Inherit</SelectItem>
                  <SelectItem value="off">Off</SelectItem>
                  <SelectItem value="custom">Custom</SelectItem>
                </SelectContent>
              </Select>
            }
          />
          {projectSetting.mode === "custom" ? (
            <PolicyFields
              policy={projectSetting.policy}
              disabled={saving}
              idPrefix="settings-git-auto-cleanup-project"
              onChange={(policy) => void setProject({ mode: "custom", policy })}
            />
          ) : null}
        </>
      ) : null}
      <div className="flex items-center justify-end gap-2 px-4">
        <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="settings-git-auto-cleanup-preview" onClick={() => void run(true)}>
          Preview
        </Button>
        <Button type="button" size="sm" disabled={busy} data-testid="settings-git-auto-cleanup-run" onClick={() => void run(false)}>
          Run now
        </Button>
      </div>
      {error ? (
        <p role="alert" className="px-4 text-danger">
          {error}
        </p>
      ) : null}
      {reports[0] ? <WorktreeCleanupReport report={reports[0]} /> : <p className="px-4 pb-3 text-ui-sm text-foreground-subtle">No cleanup has run yet.</p>}
    </SettingsSubsection>
  );
}
