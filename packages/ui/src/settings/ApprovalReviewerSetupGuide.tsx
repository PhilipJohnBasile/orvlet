// Guided Auto-review setup (row 2475, specs/approval-reviewer.md "Guided setup"): three steps in one dialog. 1 Choose the reviewer model (the Approval
// reviewer role, or the chat model). 2 Read what Auto-review will and will not decide. 3 Turn it on. Nothing changes until its step is confirmed.
import { useEffect, useState } from "react";
import type { ModelRoleDefaultsView } from "@orvlet/provider";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useConfiguredModelOptions } from "@/hooks/useConfiguredModelOptions.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export const AUTO_REVIEW_WILL = [
  "Approve a complete request once when it rates the action low risk and consistent with your task.",
  "Refuse a request that clearly conflicts with your task or your review policy, with a reason the agent can use to try a safer approach.",
] as const;

export const AUTO_REVIEW_WILL_NOT = [
  "Decide anything it is unsure about: those requests wait for you.",
  "Decide Full access, leaving the sandbox, secrets, network access, destructive Git, changes outside the workspace or installs: those always ask you.",
  "Widen a sandbox, grant credentials or install plugins.",
  "Keep going after three refusals in one task: it pauses for that task and leaves the rest to you.",
] as const;

const SAME_AS_CHAT = "";

export function ApprovalReviewerSetupGuide({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  turnOn,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath?: string;
  workspaceIdentity?: string;
  /** Turns Auto-review on (the page's own save); resolves when saved. */
  turnOn: () => Promise<void>;
}) {
  const { modelSelectionService } = useBaseWorkspaceServices();
  const { options } = useConfiguredModelOptions(workspacePath ?? null, null, workspaceIdentity ?? null);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [roles, setRoles] = useState<ModelRoleDefaultsView | null>(null);
  const [choice, setChoice] = useState(SAME_AS_CHAT);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setStep(1);
    let cancelled = false;
    void modelSelectionService?.getRoleDefaults().then((view) => {
      if (cancelled) return;
      setRoles(view);
      const current = view.roles.find((entry) => entry.role === "approvalReviewer");
      setChoice(current?.status === "available" && current.selection ? `${current.selection.providerId}/${current.selection.modelId}` : SAME_AS_CHAT);
    }, () => undefined);
    return () => { cancelled = true; };
  }, [open, modelSelectionService]);

  const saveModel = async () => {
    setBusy(true);
    try {
      const picked = options.find((option) => option.id === choice);
      await modelSelectionService?.setRoleDefault("approvalReviewer", picked ? (picked.selection as never) : null);
      setStep(2);
    } catch (error) {
      logger.warn("[approval-reviewer] guided setup could not save the model", { error });
      toast(error instanceof Error ? error.message : "The reviewer model was not saved.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };
  const finish = async () => {
    setBusy(true);
    try {
      await turnOn();
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };
  const reviewerLabel = choice === SAME_AS_CHAT ? "the chat model" : (options.find((option) => option.id === choice)?.label ?? choice);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="approval-reviewer-setup-guide" className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{`Set up Auto-review (step ${step} of 3)`}</DialogTitle>
          <DialogDescription>
            {step === 1 ? "Choose the model that reviews approval requests." : step === 2 ? "What Auto-review will and will not do." : "Turn it on."}
          </DialogDescription>
        </DialogHeader>
        {step === 1 ? (
          <div className="space-y-2" data-testid="approval-reviewer-setup-step-model">
            <label className="block text-ui-sm text-foreground-subtle" htmlFor="approval-reviewer-setup-model">Reviewer model</label>
            <Select value={choice} disabled={busy || !roles} onValueChange={(nextValue) => setChoice(nextValue)}>
<SelectTrigger size="default" className="h-7 w-full" id="approval-reviewer-setup-model">
<SelectValue />
</SelectTrigger>
<SelectContent>
              <SelectItem value={SAME_AS_CHAT}>Same as the chat model</SelectItem>
              {options.map((option) => (<SelectItem value={option.id} key={option.id}>{option.label}</SelectItem>))}
            </SelectContent>
</Select>
            <p className="text-ui-sm text-foreground-subtle">A separate model call with no tools checks each request. A model on this Mac works.</p>
          </div>
        ) : null}
        {step === 2 ? (
          <div className="space-y-3 text-ui-base" data-testid="approval-reviewer-setup-step-scope">
            <div>
              <p className="font-medium text-foreground">{`With ${reviewerLabel} as reviewer, Auto-review will:`}</p>
              <ul className="list-disc space-y-1 pl-5 text-foreground-subtle">{AUTO_REVIEW_WILL.map((line) => (<li key={line}>{line}</li>))}</ul>
            </div>
            <div>
              <p className="font-medium text-foreground">It will not:</p>
              <ul className="list-disc space-y-1 pl-5 text-foreground-subtle">{AUTO_REVIEW_WILL_NOT.map((line) => (<li key={line}>{line}</li>))}</ul>
            </div>
          </div>
        ) : null}
        {step === 3 ? (
          <p className="text-ui-base text-foreground-subtle" data-testid="approval-reviewer-setup-step-confirm">
            {`Auto-review will use ${reviewerLabel}. You can still answer every prompt yourself, and you can turn it off in Settings → Approval reviewer.`}
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>Cancel</Button>
          {step === 1 ? <Button onClick={() => void saveModel()} disabled={busy || !roles} data-testid="approval-reviewer-setup-next">Use this model</Button> : null}
          {step === 2 ? <Button onClick={() => setStep(3)} data-testid="approval-reviewer-setup-next">I understand</Button> : null}
          {step === 3 ? <Button onClick={() => void finish()} disabled={busy} data-testid="approval-reviewer-setup-finish">Turn on Auto-review</Button> : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The "Set up Auto-review…" button of the settings section and the guide it opens. */
export function ApprovalReviewerSetupEntry({ disabled, ...guide }: { disabled: boolean; workspacePath?: string; workspaceIdentity?: string; turnOn: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" className="mt-2" disabled={disabled} onClick={() => setOpen(true)} data-testid="approval-reviewer-setup-start">
        Set up Auto-review…
      </Button>
      <ApprovalReviewerSetupGuide open={open} onOpenChange={setOpen} {...guide} />
    </>
  );
}
