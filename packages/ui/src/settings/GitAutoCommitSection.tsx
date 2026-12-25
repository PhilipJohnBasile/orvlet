// Settings → Git → Automatic commits for the active local project (specs/auto-commit.md). The Host
// that owns the project keeps the setting and does the commits.
import { useEffect, useState } from "react";
import { AUTO_COMMIT_MAX_CHECKLIST_ITEMS, type AutoCommitChecklistItem, type AutoCommitState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { PLAN_STEP_REVIEW_MAX_FIX_ROUNDS, resolvePlanStepFixRounds } from "@orvlet/shared/plan-step-review";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const STATUS_LABEL: Record<AutoCommitState["recent"][number]["status"], string> = {
  committed: "Committed",
  "verification-failed": "Check failed",
  skipped: "Skipped",
  failed: "Failed",
};

type Outcome = AutoCommitState["recent"][number];

/** "schema passed · lint failed (exit 1) · tests not run" (specs/auto-commit.md, "Validation checklist"). */
export function describeAutoCommitChecks(checks: NonNullable<Outcome["checks"]>): string {
  return checks
    .map((check) =>
      check.status === "failed"
        ? `${check.name} failed (exit ${check.exitCode ?? "none"})`
        : `${check.name} ${check.status === "not-run" ? "not run" : check.status === "timed-out" ? "timed out" : check.status === "refused" ? "not run (no sandbox)" : "passed"}`,
    )
    .join(" · ");
}

/** The checklist to save: rows with both fields filled, trimmed. */
export function checklistForSave(rows: readonly AutoCommitChecklistItem[]): AutoCommitChecklistItem[] {
  return rows
    .map((row) => ({ name: row.name.trim(), command: row.command.trim() }))
    .filter((row) => row.name && row.command);
}

export function GitAutoCommitSection({ workspacePath, workspaceIdentity }: { workspacePath?: string | null; workspaceIdentity?: string }) {
  const { gitService } = useServices();
  const [state, setState] = useState<AutoCommitState | null>(null);
  const [command, setCommand] = useState("");
  const [checklist, setChecklist] = useState<AutoCommitChecklistItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const scope = workspacePath ? { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } : null;

  useEffect(() => {
    if (!workspacePath) return;
    let active = true;
    gitService.getAutoCommit({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }).then(
      (next) => {
        if (!active) return;
        setState(next);
        setCommand(next.settings.verifyCommand ?? "");
        setChecklist(next.settings.checklist ?? []);
        setError(null);
      },
      (failure: unknown) => {
        if (active) setError(getErrorMessage(failure));
      },
    );
    return () => {
      active = false;
    };
  }, [gitService, workspaceIdentity, workspacePath]);

  const save = async (enabled: boolean, verifyCommand: string, items: readonly AutoCommitChecklistItem[],
    commitPlanSteps = state?.settings.commitPlanSteps === true,
    reviewPlanSteps = state?.settings.reviewPlanSteps === true,
    fixRounds = state?.settings.planReviewFixRounds,
  ) => {
    if (!scope) return;
    setSaving(true);
    try {
      const saved = checklistForSave(items);
      const next = await gitService.setAutoCommit({
        ...scope,
        settings: {
          enabled,
          ...(commitPlanSteps ? { commitPlanSteps: true } : {}),
          ...(reviewPlanSteps ? { reviewPlanSteps: true } : {}),
          ...(fixRounds !== undefined ? { planReviewFixRounds: fixRounds } : {}),
          ...(verifyCommand.trim() ? { verifyCommand: verifyCommand.trim() } : {}),
          ...(saved.length > 0 ? { checklist: saved } : {}),
        },
      });
      setState(next);
      setChecklist(next.settings.checklist ?? []);
      toast("Saved.");
    } catch (failure) {
      toast(getErrorMessage(failure), { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };
  const updateRow = (index: number, patch: Partial<AutoCommitChecklistItem>) =>
    setChecklist((rows) => rows.map((row, position) => (position === index ? { ...row, ...patch } : row)));
  const savedChecklist = JSON.stringify(state?.settings.checklist ?? []);
  const unchanged =
    command.trim() === (state?.settings.verifyCommand ?? "") && JSON.stringify(checklistForSave(checklist)) === savedChecklist;

  return (
    <SettingsSubsection
      title="Automatic commits"
      description="For this project only. After each agent turn that finishes successfully, Orvlet commits exactly the files that changed during the turn with a Conventional Commit message from the current model. Nothing is pushed."
    >
      {!workspacePath ? (
        <p className="text-ui-base text-foreground-subtle">Open a project to change this.</p>
      ) : error ? (
        <p role="alert" className="text-ui-base text-destructive">{error}</p>
      ) : (
        <>
          <SwitchRow
            label="Commit after each successful agent turn"
            description="Off by default. Turns that stop, fail or change nothing commit nothing. Files you change while the turn runs are included."
            checked={state?.settings.enabled === true}
            disabled={!state || saving}
            testId="git-auto-commit-enabled"
            onChange={(enabled) => save(enabled, command, checklist)}
          />
          <SwitchRow
            label="Commit after each finished plan step"
            description="Off by default. When a step of the task's plan starts, Orvlet records the uncommitted paths and HEAD; when it is marked done it commits only the paths that changed meanwhile, with a one-line subject in this repository's style, and adopts commits made meanwhile. It keeps a path list instead when the step cannot be proven to own the change."
            checked={state?.settings.commitPlanSteps === true}
            disabled={!state || saving}
            testId="git-auto-commit-plan-steps"
            onChange={(commitPlanSteps) => save(state?.settings.enabled === true, command, checklist, commitPlanSteps)}
          />
          <SwitchRow
            label="Review each finished plan step"
            description="Off by default; it spends model calls. When a plan step is marked done, a hidden read-only reviewer on the default review model (Settings > Git > Code review; the worker's model when none is set) checks the step's changes and returns a verdict. Findings appear in the Review pane. If it asks for changes, a fix request goes to the task's chat, up to the fix rounds below. Local projects only; a remote project's steps are not reviewed."
            checked={state?.settings.reviewPlanSteps === true}
            disabled={!state || saving}
            testId="git-plan-step-review"
            onChange={(reviewPlanSteps) => save(state?.settings.enabled === true, command, checklist, state?.settings.commitPlanSteps === true, reviewPlanSteps)}
          />
          <SettingsRow
            label="Fix rounds"
            description={`How many times the reviewer may send a fix request for one step before the review stops with "Fix rounds exhausted" (0 to ${PLAN_STEP_REVIEW_MAX_FIX_ROUNDS}; 0 files findings without asking for fixes).`}
            control={
              <SegmentedControl
                label="Fix rounds"
                testId="git-plan-step-review-rounds"
                value={String(resolvePlanStepFixRounds(state?.settings.planReviewFixRounds))}
                options={Array.from({ length: PLAN_STEP_REVIEW_MAX_FIX_ROUNDS + 1 }, (_, rounds) => ({
                  value: String(rounds),
                  label: String(rounds),
                  disabled: !state || saving,
                  testId: `git-plan-step-review-rounds-${rounds}`,
                }))}
                onValueChange={(value) =>
                  void save(
                    state?.settings.enabled === true,
                    command,
                    checklist,
                    state?.settings.commitPlanSteps === true,
                    state?.settings.reviewPlanSteps === true,
                    resolvePlanStepFixRounds(Number(value)),
                  )
                }
              />
            }
          />
          <SettingsRow
            label="Check before committing"
            description="Optional command run in the project folder inside the command sandbox, like the agent's commands (for example pnpm test). The commit is made only when it exits with 0."
            control={
              <Input
                aria-label="Check before committing"
                className="h-8 w-56"
                placeholder="pnpm test"
                value={command}
                maxLength={500}
                disabled={!state || saving}
                onChange={(event) => setCommand(event.target.value)}
              />
            }
          />
          <SettingsRow
            label="Validation checklist"
            description={`Up to ${AUTO_COMMIT_MAX_CHECKLIST_ITEMS} named checks run in order after the check above, each in the command sandbox (for example schema, lint, tests). Every item must pass before anything is committed.`}
            control={
              <div className="flex flex-col items-end gap-2" data-testid="git-auto-commit-checklist">
                {checklist.map((row, index) => (
                  <div key={index} className="flex items-center gap-2">
                    <Input
                      aria-label={`Checklist item ${index + 1} name`}
                      className="h-8 w-24"
                      placeholder="lint"
                      value={row.name}
                      maxLength={20}
                      disabled={!state || saving}
                      onChange={(event) => updateRow(index, { name: event.target.value })}
                    />
                    <Input
                      aria-label={`Checklist item ${index + 1} command`}
                      className="h-8 w-56"
                      placeholder="pnpm lint"
                      value={row.command}
                      maxLength={500}
                      disabled={!state || saving}
                      onChange={(event) => updateRow(index, { command: event.target.value })}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!state || saving}
                      onClick={() => setChecklist((rows) => rows.filter((_, position) => position !== index))}
                    >
                      Remove
                    </Button>
                  </div>
                ))}
                <div className="flex items-center gap-2">
                  {checklist.length < AUTO_COMMIT_MAX_CHECKLIST_ITEMS ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!state || saving}
                      onClick={() => setChecklist((rows) => [...rows, { name: "", command: "" }])}
                    >
                      Add item
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!state || saving || unchanged}
                    onClick={() => void save(state?.settings.enabled === true, command, checklist)}
                  >
                    Save
                  </Button>
                </div>
              </div>
            }
          />
          {state?.recent.length ? (
            <ul aria-label="Recent automatic commits" className="flex flex-col gap-1 text-ui-sm text-foreground-subtle" data-testid="git-auto-commit-recent">
              {state.recent.map((entry) => (
                <li key={`${entry.at}:${entry.taskId}`}>
                  <span className="text-foreground">{STATUS_LABEL[entry.status]}</span>
                  {` · ${new Date(entry.at).toLocaleString()} · ${entry.step ? `step \u201c${entry.step}\u201d · ` : ""}${entry.commitId ? `${entry.commitId.slice(0, 7)} ` : ""}${entry.message}`}
                  {entry.checks?.length ? <div>{describeAutoCommitChecks(entry.checks)}</div> : null}
                  {entry.published ? (
                    <div data-testid="git-auto-commit-published">
                      {entry.published.message}
                      {entry.published.pullRequest ? (
                        <>
                          {" "}
                          <a href={entry.published.pullRequest.url} target="_blank" rel="noreferrer" className="hover:underline">
                            #{entry.published.pullRequest.number}
                          </a>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                  {entry.lateStart ? (
                    <div data-testid="git-auto-commit-late-start">
                      Start recorded late: edits made before it may be missing from this commit.
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}
    </SettingsSubsection>
  );
}
