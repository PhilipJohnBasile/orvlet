// Guided auto mode setup (specs/approval-reviewer.md, "Guided setup", row 2475): choose the mode, choose the
// reviewer model, read what the reviewer will and will not approve, then turn it on. Nothing changes until the
// last step's button; Cancel or closing the dialog saves nothing.
import { useCallback, useEffect, useMemo, useState } from "react";
import { ORVLET_AGENT_PROVIDER, type ModelSelection } from "@orvlet/shared";
import type { ModelRoleDefaultsView } from "@orvlet/provider";
import type { ApprovalReviewerMode } from "@orvlet/shared/approval-reviewer";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useApprovalReviewerSettings } from "@/hooks/useApprovalReviewerSettings.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { buildRegistryModelSelectGroups } from "@/lib/modelSelectionGroups.js";
import { useAutoModeSetupStore } from "@/lib/autoModeSetupStore.js";
import { logger } from "@/logger.js";
import { RoleDefaultRow } from "@/settings/model-provider-section/DefaultModelsSection.js";

type SetupMode = Exclude<ApprovalReviewerMode, "off">;

const MODE_CHOICES: ReadonlyArray<{ mode: SetupMode; label: string; description: string }> = [
  { mode: "auto_review", label: "Auto-review", description: "Allows low-risk actions and refuses clear conflicts with your task or policy, with a reason. Uncertain or protected requests ask you." },
  { mode: "auto_low_risk", label: "Auto-approve low risk", description: "May approve requests it rates low risk; everything else waits for you." },
  { mode: "suggest", label: "Suggest", description: "Only recommends in the prompt; you always decide." },
];

const WILL_NOT_APPROVE: readonly string[] = [
  "Full access, or anything that leaves the sandbox",
  "Secrets, credentials and network access it cannot see the end of",
  "Destructive Git (force push, hard reset, branch deletion)",
  "Changes outside the workspace, installs and shell commands it cannot fully read",
  "Anything the reviewer is unsure about: it asks you",
];

export function AutoModeSetupDialog() {
  const open = useAutoModeSetupStore((state) => state.open);
  const setOpen = useAutoModeSetupStore((state) => state.setOpen);
  const { modelSelectionService } = useBaseWorkspaceServices();
  const modelRead = useModelSelectionServiceView(modelSelectionService);
  const modelView = modelRead.state.status === "ready" ? modelRead.state.view : null;
  const reviewer = useApprovalReviewerSettings();
  const [mode, setMode] = useState<SetupMode>("auto_review");
  const [roles, setRoles] = useState<ModelRoleDefaultsView | null>(null);
  const [saving, setSaving] = useState(false);
  const groups = useMemo(() => (modelView ? buildRegistryModelSelectGroups(ORVLET_AGENT_PROVIDER, modelView) : []), [modelView]);
  const entry = roles?.roles.find((candidate) => candidate.role === "approvalReviewer");

  useEffect(() => {
    if (!open || !modelSelectionService) return;
    let cancelled = false;
    void modelSelectionService.getRoleDefaults().then((next) => {
      if (!cancelled) setRoles(next);
    }, () => undefined);
    const current = reviewer.view?.settings.mode;
    if (current && current !== "off") setMode(current);
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [open, modelSelectionService]);

  const chooseModel = useCallback(
    (_role: string, selection: ModelSelection | null) => {
      if (!modelSelectionService) return;
      void modelSelectionService.setRoleDefault("approvalReviewer", selection).then(setRoles, (error: unknown) => {
        logger.warn("[auto-mode-setup] Saving the reviewer model failed", { error });
        toast(error instanceof Error ? error.message : "The reviewer model was not saved.", { variant: "warning" });
      });
    },
    [modelSelectionService],
  );

  const turnOn = async () => {
    const settings = reviewer.view?.settings;
    setSaving(true);
    try {
      await reviewer.save({
        mode,
        timeoutMs: settings?.timeoutMs ?? 20_000,
        ...(settings?.instructions ? { instructions: settings.instructions } : {}),
        ...(settings?.shellPolicy ? { shellPolicy: settings.shellPolicy } : {}),
        ...(settings?.environmentNotesByWorkspace ? { environmentNotesByWorkspace: settings.environmentNotesByWorkspace } : {}),
        ...(settings?.dismissedEnvironmentSetupByWorkspace ? { dismissedEnvironmentSetupByWorkspace: settings.dismissedEnvironmentSetupByWorkspace } : {}),
      });
      toast(`Auto mode is on (${MODE_CHOICES.find((choice) => choice.mode === mode)?.label}).`);
      setOpen(false);
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not turn on auto mode.", { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && setOpen(next)}>
      <DialogContent className="max-w-xl gap-4" data-testid="auto-mode-setup">
        <DialogHeader>
          <DialogTitle>Set up auto mode</DialogTitle>
          <DialogDescription>
            A reviewer model looks at each approval request first. Nothing changes until you press Turn on.
          </DialogDescription>
        </DialogHeader>
        {reviewer.unavailable ? (
          <p className="text-ui-base text-foreground-subtle">This Host does not offer the approval reviewer.</p>
        ) : (
          <>
            <section aria-label="Mode" className="space-y-1.5">
              <h3 className="text-ui-base font-medium text-foreground">1. Choose how much the reviewer decides</h3>
              {MODE_CHOICES.map((choice) => (
                <label key={choice.mode} className="flex items-start gap-2 text-ui-base">
                  <input type="radio" name="auto-mode" className="mt-1" checked={mode === choice.mode} onChange={() => setMode(choice.mode)} data-testid={`auto-mode-setup-mode-${choice.mode}`} />
                  <span><span className="font-medium">{choice.label}</span> <span className="text-foreground-subtle">{choice.description}</span></span>
                </label>
              ))}
            </section>
            <section aria-label="Reviewer model" className="space-y-1.5">
              <h3 className="text-ui-base font-medium text-foreground">2. Choose the reviewer model</h3>
              {entry ? (
                <RoleDefaultRow entry={entry} modelGroups={groups} modelSelectionView={modelView} pending={false} onChange={chooseModel} />
              ) : (
                <p className="text-ui-sm text-foreground-subtle">Loading models…</p>
              )}
            </section>
            <section aria-label="What it will not approve" className="space-y-1.5" data-testid="auto-mode-setup-limits">
              <h3 className="text-ui-base font-medium text-foreground">3. What the reviewer will and will not approve</h3>
              <p className="text-ui-sm text-foreground-subtle">
                {mode === "suggest"
                  ? "It approves nothing by itself: it only recommends."
                  : mode === "auto_review"
                    ? "It may approve low-risk actions and may refuse clear conflicts with your task or policy."
                    : "It may approve only requests it rates low risk."}{" "}
                It never approves these; they always ask you:
              </p>
              <ul className="list-disc pl-5 text-ui-sm text-foreground">
                {WILL_NOT_APPROVE.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </section>
          </>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>Cancel</Button>
          <Button type="button" disabled={saving || reviewer.unavailable || !reviewer.view} onClick={() => void turnOn()} data-testid="auto-mode-setup-confirm">
            Turn on
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
