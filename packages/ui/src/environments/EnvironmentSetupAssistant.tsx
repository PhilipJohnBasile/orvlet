// "Prepare setup" for a project with no setup script (specs/environment-setup-assistant.md, row 1934):
// Orvlet inspects the repository and proposes install and test commands, checks them in a fresh Git
// worktree, and saves the verified script to the project's environment file only when the user
// presses Save on exactly that script.
import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, CircleX, Loader2, Wand2 } from "lucide-react";
import type { EnvironmentSetupProposal, EnvironmentSetupVerification } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { errorText, FOLDER_UNTRUSTED_REASON } from "@/environments/environmentUiModel.js";
import type { ProjectEnvironmentController } from "@/environments/useProjectEnvironment.js";

const DEFAULT_POLL_MS = 1_000;

const STEP_LABEL: Record<EnvironmentSetupVerification["steps"][number]["status"], string> = {
  pending: "Waiting",
  running: "Running",
  succeeded: "Passed",
  failed: "Failed",
  "timed-out": "Timed out",
  skipped: "Skipped",
};

export function EnvironmentSetupAssistant({
  controller,
  pollMs = DEFAULT_POLL_MS,
}: {
  controller: ProjectEnvironmentController;
  /** How often a running check is read from the Host. */
  pollMs?: number;
}) {
  const { service, ref, state } = controller;
  const [open, setOpen] = useState(false);
  const [proposal, setProposal] = useState<EnvironmentSetupProposal | null>(null);
  const [script, setScript] = useState("");
  const [testCommand, setTestCommand] = useState("");
  const [verification, setVerification] = useState<EnvironmentSetupVerification | null>(null);
  /** The script and test command the shown check ran, to tell whether the text was edited since. */
  const [checked, setChecked] = useState<{ script: string; testCommand: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const hasSetup = state?.file.status === "ok" && Boolean(state.file.definition.setup);
  const folderUntrusted = state?.folderTrusted === false;

  const load = useCallback(async () => {
    if (!service || !ref) return;
    setError(null);
    setVerification(null);
    setChecked(null);
    try {
      const next = await service.proposeSetup(ref);
      setProposal(next);
      setScript(next.script);
      setTestCommand(next.testCommand ?? "");
    } catch (cause) {
      setProposal(null);
      setError(errorText(cause));
    }
  }, [ref, service]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  // Polls the Host's check until it ends; the Host removes the fresh worktree before it reports an end.
  useEffect(() => {
    if (!service || !verification || verification.status !== "running") return;
    const timer = setTimeout(() => {
      service
        .getSetupVerification({ verificationId: verification.verificationId })
        .then((next) => {
          if (next && openRef.current) setVerification(next);
        })
        .catch((cause: unknown) => setError(errorText(cause)));
    }, pollMs);
    return () => clearTimeout(timer);
  }, [pollMs, service, verification]);

  if (!service || !ref || !state || state.file.status === "invalid" || hasSetup) return null;

  const edited = checked !== null && (checked.script !== script || checked.testCommand !== testCommand);
  const running = verification?.status === "running";
  const canCheck = Boolean(script.trim()) && !busy && !running && !folderUntrusted && proposal?.gitRepository !== false;
  const canSave = verification?.status === "passed" && !edited && !busy;

  const check = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await service.startSetupVerification({ ...ref, script, testCommand: testCommand.trim() || null });
      setChecked({ script, testCommand });
      setVerification(next);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!verification) return;
    setBusy(true);
    setError(null);
    try {
      // The user pressed Save on the script shown here, which is exactly the script that was checked.
      await service.saveVerifiedSetup({ ...ref, verificationId: verification.verificationId, approved: true });
      await controller.refresh();
      toast("Setup saved to .orvlet/environment.toml. Review and enable the environment to run it.");
      setOpen(false);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="min-w-0" data-testid="environment-setup-assistant">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 text-ui-sm text-foreground-subtle">This project has no setup script.</div>
        <Button size="sm" variant="outline" data-testid="environment-setup-open" onClick={() => setOpen(true)}>
          <Wand2 className="size-3.5" />
          Prepare setup
        </Button>
      </div>
      <Dialog open={open} onOpenChange={(next) => (busy ? undefined : setOpen(next))}>
        <DialogContent className="max-w-2xl" data-testid="environment-setup-dialog">
          <DialogHeader>
            <DialogTitle>Prepare this project's setup</DialogTitle>
            <DialogDescription>
              Orvlet looked at the files in this project and proposes the commands below. Nothing runs until you press
              Check. The check runs them in a fresh Git worktree of the last commit and removes it afterwards. The
              script is saved to the project only when you press Save.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] min-w-0 space-y-3 overflow-y-auto pr-1">
            {folderUntrusted ? <div className="text-ui-sm text-destructive">{FOLDER_UNTRUSTED_REASON}</div> : null}
            {proposal?.notes.map((note) => (
              <div key={note} className="text-ui-sm text-foreground-subtle">{note}</div>
            ))}
            {proposal && proposal.detections.length > 0 ? (
              <ul className="space-y-1 text-ui-sm text-foreground-subtle" data-testid="environment-setup-detections">
                {proposal.detections.map((detection) => (
                  <li key={detection.manager}>
                    <span className="font-medium text-foreground">{detection.manager}</span>: found {detection.evidence.join(", ")}
                  </li>
                ))}
              </ul>
            ) : null}
            <label className="block space-y-1">
              <span className="text-ui-sm font-medium text-foreground">Setup script</span>
              <Textarea
                value={script}
                rows={5}
                spellCheck={false}
                className="font-mono text-ui-sm"
                data-testid="environment-setup-script"
                onChange={(event) => setScript(event.target.value)}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-ui-sm font-medium text-foreground">Test command (optional, also saved as a Test action)</span>
              <Textarea
                value={testCommand}
                rows={1}
                spellCheck={false}
                className="font-mono text-ui-sm"
                data-testid="environment-setup-test"
                onChange={(event) => setTestCommand(event.target.value)}
              />
            </label>
            {verification ? (
              <div className="space-y-2" data-testid="environment-setup-result">
                {verification.steps.map((step) => (
                  <div key={step.name} className="min-w-0 space-y-1">
                    <div className="flex items-center gap-1.5 text-ui-sm text-foreground">
                      {step.status === "succeeded" ? (
                        <CheckCircle2 className="size-4 text-green-500" />
                      ) : step.status === "running" ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : step.status === "failed" || step.status === "timed-out" ? (
                        <CircleX className="size-4 text-destructive" />
                      ) : null}
                      <span>
                        {step.name}: {STEP_LABEL[step.status]}
                        {step.exitCode !== null ? ` (exit ${step.exitCode})` : ""}
                      </span>
                    </div>
                    {step.outputTail ? (
                      <pre className="max-h-32 overflow-auto rounded-md border border-border bg-card px-2 py-1.5 font-mono text-ui-sm whitespace-pre-wrap break-all text-foreground">
                        {step.outputTail}
                      </pre>
                    ) : null}
                  </div>
                ))}
                {verification.error ? <div className="text-ui-sm text-destructive">{verification.error}</div> : null}
                {verification.status === "passed" && !edited ? (
                  <div className="text-ui-sm text-foreground-subtle" data-testid="environment-setup-passed">
                    Passed in a fresh worktree at {verification.commit?.slice(0, 12)}, which has been removed. Saving writes
                    this script to .orvlet/environment.toml; you still review and enable it before it runs.
                  </div>
                ) : null}
                {edited ? (
                  <div className="text-ui-sm text-foreground-subtle">The text changed since the check. Check it again before saving.</div>
                ) : null}
              </div>
            ) : null}
            {error ? <div role="alert" className="text-ui-sm text-destructive" data-testid="environment-setup-error">{error}</div> : null}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" variant="outline" disabled={!canCheck} data-testid="environment-setup-check" onClick={() => void check()}>
              {running ? "Checking..." : "Check in a fresh worktree"}
            </Button>
            <Button size="sm" disabled={!canSave} data-testid="environment-setup-save" onClick={() => void save()}>
              Save to the project
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
