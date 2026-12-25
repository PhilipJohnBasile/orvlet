import { useEffect, useState } from "react";
import {
  APPROVAL_REVIEWER_DEFAULT_TIMEOUT_MS,
  APPROVAL_REVIEWER_MAX_ENV_NOTES_LENGTH,
  APPROVAL_REVIEWER_POLICY_MAX_CHARS,
  resolveApprovalReviewerTimeoutMs,
  resolveReviewerWorkspaceKey,
  shouldShowReviewerEnvironmentSetupBanner,
  type ApprovalReviewerMode,
  type ApprovalReviewerShellPolicy,
} from "@orvlet/shared/approval-reviewer";
import { Button } from "@/components/ui/button.js";
import { useAutoModeSetupStore } from "@/lib/autoModeSetupStore.js";
import { Switch } from "@/components/ui/switch.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useApprovalReviewerSettings } from "@/hooks/useApprovalReviewerSettings.js";
import { useReviewerEnvironmentSetup } from "@/settings/useReviewerEnvironmentSetup.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { ApprovalReviewerSetupEntry } from "@/settings/ApprovalReviewerSetupGuide.js";

/**
 * Settings → Models → Approval reviewer (specs/approval-reviewer.md): the opt-in reviewer that
 * pre-screens approval requests with the "Approval reviewer" model above.
 */

const MODES: ReadonlyArray<{ mode: ApprovalReviewerMode; label: string; description: string }> = [
  {
    mode: "off",
    label: "Off",
    description: "Every approval request waits for you, as before.",
  },
  {
    mode: "suggest",
    label: "Suggest",
    description: "The reviewer's recommendation appears in the prompt. You always decide.",
  },
  {
    mode: "auto_review",
    label: "Auto-review",
    description:
      "Allows low-risk actions and refuses clear conflicts with your task or policy, with a reason so the agent can try a safer approach. Uncertain or protected requests ask you. After three refusals, the reviewer pauses for this task.",
  },
  {
    mode: "auto_low_risk",
    label: "Auto-approve low risk",
    description:
      "The reviewer may approve requests it rates low risk; everything else waits for you. Full access, leaving the sandbox, secrets, network access, destructive Git, changes outside the workspace and installs always ask you.",
  },
];

const TIMEOUT_CHOICES_SECONDS = [5, 10, 20, 30, 60, 120] as const;

function timeoutChoices(current: number): number[] {
  return Array.from(new Set<number>([...TIMEOUT_CHOICES_SECONDS, current])).sort((a, b) => a - b);
}

export function ApprovalReviewerSettings({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string;
  workspaceIdentity?: string;
} = {}) {
  const reviewer = useApprovalReviewerSettings();
  const [saving, setSaving] = useState(false);
  const storedPolicy = reviewer.view?.policy?.text ?? "";
  const [policyDraft, setPolicyDraft] = useState(storedPolicy);
  useEffect(() => setPolicyDraft(storedPolicy), [storedPolicy]);
  const savedInstructions = reviewer.view?.settings.instructions ?? "";
  const [instructions, setInstructions] = useState(savedInstructions);
  useEffect(() => setInstructions(savedInstructions), [savedInstructions]);

  const workspaceKey = resolveReviewerWorkspaceKey({ workspacePath, workspaceIdentity });
  const savedEnvNotes = reviewer.view?.settings.environmentNotesByWorkspace?.[workspaceKey] ?? "";
  const [envNotesDraft, setEnvNotesDraft] = useState(savedEnvNotes);
  useEffect(() => setEnvNotesDraft(savedEnvNotes), [savedEnvNotes]);
  const { scanning, run: runEnvironmentSetupPass } = useReviewerEnvironmentSetup({
    reviewer,
    ...(workspacePath ? { workspacePath } : {}),
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    onDrafted: setEnvNotesDraft,
  });

  if (reviewer.unavailable) return null;
  const view = reviewer.view;
  const settings = view?.settings;
  const mode = settings?.mode ?? "off";
  const timeoutSeconds = Math.round(
    (settings ? resolveApprovalReviewerTimeoutMs(settings) : APPROVAL_REVIEWER_DEFAULT_TIMEOUT_MS) /
      1000,
  );
  const disabled = saving || !view || Boolean(view.error);

  const shellPolicy: ApprovalReviewerShellPolicy = settings?.shellPolicy ?? "off";
  const policyView = view?.policy;
  const showSetupBanner = shouldShowReviewerEnvironmentSetupBanner(settings, workspaceKey);

  const save = async (next: {
    mode: ApprovalReviewerMode;
    timeoutSeconds: number;
    instructions?: string;
    shellPolicy?: ApprovalReviewerShellPolicy;
    policyText?: string;
    environmentNotesByWorkspace?: Record<string, string>;
    dismissedEnvironmentSetupByWorkspace?: Record<string, boolean>;
  }) => {
    setSaving(true);
    try {
      const text = (next.instructions ?? savedInstructions).trim();
      await reviewer.save({
        mode: next.mode,
        timeoutMs: next.timeoutSeconds * 1000,
        ...(text ? { instructions: text } : {}),
        ...(next.shellPolicy ? { shellPolicy: next.shellPolicy } : {}),
        ...(next.policyText !== undefined ? { policyText: next.policyText } : {}),
        ...(next.environmentNotesByWorkspace
          ? { environmentNotesByWorkspace: next.environmentNotesByWorkspace }
          : {}),
        ...(next.dismissedEnvironmentSetupByWorkspace
          ? { dismissedEnvironmentSetupByWorkspace: next.dismissedEnvironmentSetupByWorkspace }
          : {}),
      });
    } catch (error) {
      logger.warn("[approval-reviewer] saving settings failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      toast(
        error instanceof Error ? error.message : "Could not save the approval reviewer setting.",
        {
          variant: "warning",
        },
      );
    } finally {
      setSaving(false);
    }
  };


  return (
    <section className="space-y-3" data-testid="approval-reviewer-settings">
      <div>
        <h3 className="text-ui-base font-medium text-foreground">Approval reviewer</h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          A separate model call checks proposed actions using the Approval reviewer model above.
          You can answer while it reviews. Secrets, sandbox changes, network access and other
          protected actions still need your approval.
        </p>
        <ApprovalReviewerSetupEntry disabled={!view || Boolean(view.error)} {...(workspacePath ? { workspacePath } : {})} {...(workspaceIdentity ? { workspaceIdentity } : {})} turnOn={() => save({ mode: "auto_review", timeoutSeconds })} />
        {view?.error ? (
          <p role="alert" className="mt-1 text-ui-base text-destructive">
            {`${view.error} The reviewer is off until you fix or remove ${view.filePath}.`}
          </p>
        ) : reviewer.error ? (
          <p role="alert" className="mt-1 text-ui-base text-destructive">
            {reviewer.error}
          </p>
        ) : null}
      </div>
      {showSetupBanner ? (
        <div
          className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3"
          data-testid="approval-reviewer-env-setup-banner"
        >
          <p className="text-ui-base text-foreground">
            Give the approval reviewer a quick summary of this workspace so auto mode makes sharper calls.
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <Button size="sm" disabled={disabled || scanning} data-testid="approval-reviewer-env-setup-start" onClick={() => void runEnvironmentSetupPass()}>
              Start
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              data-testid="approval-reviewer-env-setup-dismiss"
              onClick={() => void save({ mode, timeoutSeconds, dismissedEnvironmentSetupByWorkspace: { [workspaceKey]: true } })}
            >
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}
      <div className="flex justify-end">
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => useAutoModeSetupStore.getState().setOpen(true)} data-testid="approval-reviewer-guided-setup">
          Guided setup…
        </Button>
      </div>
      <SettingsGroupCard>
        <SettingsRow
          label="Mode"
          description={MODES.find((entry) => entry.mode === mode)?.description ?? ""}
          controlLayout="wide"
          control={
            <Select
              value={mode}
              disabled={disabled}
              onValueChange={(value) =>
                void save({ mode: value as ApprovalReviewerMode, timeoutSeconds })
              }
            >
              <SelectTrigger
                size="lg"
                className="w-full min-w-0 justify-between"
                aria-label="Approval reviewer mode"
                data-testid="approval-reviewer-mode"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {MODES.map((entry) => (
                  <SelectItem
                    key={entry.mode}
                    value={entry.mode}
                    data-testid={`approval-reviewer-mode-${entry.mode}`}
                  >
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <SettingsRow
          label="Time limit"
          description="If the reviewer takes longer, the request simply waits for you."
          controlLayout="wide"
          control={
            <Select
              value={String(timeoutSeconds)}
              disabled={disabled || mode === "off"}
              onValueChange={(value) => void save({ mode, timeoutSeconds: Number(value) })}
            >
              <SelectTrigger
                size="lg"
                className="w-full min-w-0 justify-between"
                aria-label="Approval reviewer time limit"
                data-testid="approval-reviewer-timeout"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {timeoutChoices(timeoutSeconds).map((seconds) => (
                  <SelectItem key={seconds} value={String(seconds)}>
                    {`${seconds} seconds`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        {/* A full-width block, like the shell policy below, so the textarea is not squeezed into the control column. */}
        <div className="space-y-2 border-t border-border px-4 py-3">
          <label
            className="block text-ui-base font-medium text-foreground"
            htmlFor="approval-reviewer-instructions-text"
          >
            Review instructions
          </label>
          <p className="text-ui-base leading-6 text-foreground-subtle">
            Optional guidance for the reviewer, for example what you consider routine or risky in your projects. It never lifts the categories that always ask you.
          </p>
          <Textarea
            id="approval-reviewer-instructions-text"
            aria-label="Approval reviewer instructions"
            data-testid="approval-reviewer-instructions"
            value={instructions}
            maxLength={2_000}
            rows={3}
            disabled={disabled}
            placeholder="Treat anything under migrations/ as high risk."
            onChange={(event) => setInstructions(event.target.value)}
          />
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || instructions.trim() === savedInstructions}
              onClick={() => void save({ mode, timeoutSeconds, instructions })}
            >
              Save instructions
            </Button>
          </div>
        </div>
        <div
          className="space-y-2 border-t border-border px-4 py-3"
          data-testid="approval-reviewer-env-notes-card"
        >
          <div className="flex items-center justify-between gap-3">
            <label
              className="block text-ui-base font-medium text-foreground"
              htmlFor="approval-reviewer-env-notes-text"
            >
              Environment notes (this workspace)
            </label>
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || scanning}
              data-testid="approval-reviewer-env-setup-rerun"
              onClick={() => void runEnvironmentSetupPass()}
            >
              Run environment setup
            </Button>
          </div>
          <p className="text-ui-base leading-6 text-foreground-subtle">
            Plain-language notes about this workspace&apos;s remotes, package manager, routine test/build/lint commands and disposable folders. Kept per workspace identity and never includes credentials.
          </p>
          <Textarea
            id="approval-reviewer-env-notes-text"
            aria-label="Workspace environment notes"
            data-testid="approval-reviewer-env-notes"
            value={envNotesDraft}
            maxLength={APPROVAL_REVIEWER_MAX_ENV_NOTES_LENGTH}
            rows={3}
            disabled={disabled}
            placeholder="pnpm test is routine here; origin is the user's own repository; .claude/worktrees holds disposable agent copies."
            onChange={(event) => setEnvNotesDraft(event.target.value)}
          />
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="outline"
              data-testid="approval-reviewer-env-notes-save"
              disabled={disabled || envNotesDraft.trim() === savedEnvNotes.trim()}
              onClick={() =>
                void save({
                  mode,
                  timeoutSeconds,
                  environmentNotesByWorkspace: { [workspaceKey]: envNotesDraft.trim() },
                })
              }
            >
              Save environment notes
            </Button>
          </div>
        </div>
      </SettingsGroupCard>
      {policyView ? (
        <SettingsGroupCard>
          <SettingsRow
            label="Shell policy"
            description={
              shellPolicy === "review" && !policyView.text
                ? "Write a policy first. Nothing is reviewed until the policy has text."
                : "Before any shell command runs, even one that would run without asking, the reviewer checks it against your policy. It can only block a command or ask you; it never approves anything."
            }
            controlLayout="wide"
            control={
              <Switch
                aria-label="Review shell commands against my policy"
                data-testid="approval-reviewer-shell-policy"
                checked={shellPolicy === "review"}
                disabled={disabled}
                onCheckedChange={(checked) =>
                  void save({ mode, timeoutSeconds, shellPolicy: checked ? "review" : "off" })
                }
              />
            }
          />
          <div className="space-y-2 px-4 py-3">
            <label
              className="block text-ui-base font-medium text-foreground"
              htmlFor="approval-reviewer-policy-text"
            >
              Policy (plain language)
            </label>
            <SettingsFormTextarea
              id="approval-reviewer-policy-text"
              data-testid="approval-reviewer-policy-text"
              value={policyDraft}
              maxLength={APPROVAL_REVIEWER_POLICY_MAX_CHARS}
              rows={5}
              disabled={disabled}
              placeholder="For example: Never run database migrations. Never delete anything under data/. Do not start servers that listen on every interface."
              onChange={(event) => setPolicyDraft(event.target.value)}
            />
            {policyView.error ? (
              <p role="alert" className="text-ui-base text-destructive">
                {`${policyView.error} The policy is not applied until you fix or remove ${policyView.filePath}.`}
              </p>
            ) : null}
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-0.5 text-ui-sm text-foreground-subtle">
                <p>{`${policyDraft.length.toLocaleString("en-US")} / ${APPROVAL_REVIEWER_POLICY_MAX_CHARS.toLocaleString("en-US")} characters`}</p>
                <p className="truncate font-mono" title={policyView.filePath}>
                  {policyView.filePath}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                data-testid="approval-reviewer-policy-save"
                disabled={disabled || policyDraft.trim() === storedPolicy.trim()}
                onClick={() => void save({ mode, timeoutSeconds, policyText: policyDraft })}
              >
                Save policy
              </Button>
            </div>
          </div>
        </SettingsGroupCard>
      ) : null}
    </section>
  );
}
