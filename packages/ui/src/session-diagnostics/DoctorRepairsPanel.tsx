// Doctor repairs (specs/doctor-repairs.md): Analyse asks the selected model to choose from the
// Host's closed repair catalog; each proposal says what it changes and runs only on Apply; applied
// repairs can be undone. Nothing here runs commands.
import { useCallback, useEffect, useState } from "react";
import type { DoctorRepairAnalysis, DoctorRepairEntry, DoctorRepairProposal } from "@orvlet/shared/doctor-repairs";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

type Analysis =
  | { status: "idle" }
  | { status: "running" }
  | { status: "done"; value: DoctorRepairAnalysis }
  | { status: "failed"; message: string };

export function DoctorRepairsPanel({
  workspacePath,
  workspaceIdentity,
  onChanged,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Runs the checks again after an apply or undo. */
  onChanged: () => void;
}) {
  const { systemService } = useServices();
  const [analysis, setAnalysis] = useState<Analysis>({ status: "idle" });
  const [journal, setJournal] = useState<DoctorRepairEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const target = { ...(workspacePath ? { workspacePath } : {}), ...(workspaceIdentity ? { workspaceIdentity } : {}) };

  const reloadJournal = useCallback(async () => {
    if (!systemService.listDoctorRepairs) return;
    setJournal(await systemService.listDoctorRepairs().catch(() => []));
  }, [systemService]);
  useEffect(() => {
    void reloadJournal();
  }, [reloadJournal]);

  if (!systemService.analyzeDoctorReport || !systemService.applyDoctorRepair) return null;

  const analyse = async () => {
    setMessage(null);
    setAnalysis({ status: "running" });
    try {
      setAnalysis({ status: "done", value: await systemService.analyzeDoctorReport!(target) });
    } catch (error) {
      setAnalysis({ status: "failed", message: getErrorMessage(error) });
    }
  };
  const apply = async (proposal: DoctorRepairProposal) => {
    setBusy(true);
    setMessage(null);
    try {
      await systemService.applyDoctorRepair!({ ...target, repair: proposal.repair, target: proposal.target });
      setMessage({ tone: "ok", text: `Applied: ${proposal.change}` });
      setAnalysis({ status: "idle" });
      await reloadJournal();
      onChanged();
    } catch (error) {
      setMessage({ tone: "error", text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };
  const undo = async (entry: DoctorRepairEntry) => {
    if (!systemService.undoDoctorRepair) return;
    setBusy(true);
    setMessage(null);
    try {
      await systemService.undoDoctorRepair({ entryId: entry.id });
      setMessage({ tone: "ok", text: `Undone: ${entry.change}` });
      await reloadJournal();
      onChanged();
    } catch (error) {
      setMessage({ tone: "error", text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-2 rounded-md border border-border p-3" aria-label="Repairs" data-doctor-repairs="">
      <div className="flex items-center justify-between gap-3">
        <p className="text-ui-sm text-foreground-subtle">
          The selected model can propose repairs from a fixed list. Nothing changes until you apply one.
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={analysis.status === "running" || busy}
          data-doctor-analyse=""
          onClick={() => void analyse()}
        >
          {analysis.status === "running" ? "Analysing…" : "Analyse with model"}
        </Button>
      </div>
      {analysis.status === "failed" ? (
        <p role="alert" className="break-words text-ui-sm text-destructive">
          The analysis failed: {analysis.message}
        </p>
      ) : null}
      {analysis.status === "done" ? (
        <div className="space-y-2" data-doctor-analysis="">
          <p className="text-ui-sm text-foreground-subtle" role="status">
            {analysis.value.eligible === 0
              ? "No repair in the list applies to this setup."
              : `${analysis.value.model ? `${analysis.value.model.providerId} / ${analysis.value.model.modelId}` : "The model"} proposed ${analysis.value.proposals.length} of ${analysis.value.eligible} possible repairs.`}
          </p>
          {analysis.value.proposals.map((proposal) => (
            <div
              key={`${proposal.repair}:${proposal.target}`}
              className="space-y-1 rounded-md border border-border bg-card p-2"
              data-doctor-proposal={proposal.repair}
              data-doctor-proposal-target={proposal.target}
            >
              <p className="text-ui-base font-medium text-foreground">{proposal.title}</p>
              <p className="text-ui-sm text-foreground">Changes: {proposal.change}</p>
              <p className="text-ui-sm text-foreground-subtle">Model's reason: {proposal.reason}</p>
              <Button type="button" size="sm" disabled={busy} data-doctor-apply="" onClick={() => void apply(proposal)}>
                Apply
              </Button>
            </div>
          ))}
          {analysis.value.refused.map((refusal, index) => (
            <p key={index} className="break-words text-ui-sm text-warning" data-doctor-refused={refusal.repair}>
              Refused “{refusal.repair}”: {refusal.why}
            </p>
          ))}
        </div>
      ) : null}
      {message ? (
        <p role={message.tone === "error" ? "alert" : "status"} className={message.tone === "error" ? "text-ui-sm text-destructive" : "text-ui-sm text-success"} data-doctor-repair-message="">
          {message.text}
        </p>
      ) : null}
      {journal.length > 0 ? (
        <ul className="space-y-1" aria-label="Applied repairs" data-doctor-journal="">
          {journal.slice(0, 5).map((entry) => (
            <li key={entry.id} className="flex items-center justify-between gap-2 text-ui-sm" data-doctor-journal-entry={entry.repair} data-undone={entry.undoneAt ? "true" : "false"}>
              <span className="min-w-0 break-words text-foreground-subtle">
                {entry.undoneAt ? "Undone" : "Applied"}: {entry.change}
              </span>
              {entry.undoneAt ? null : (
                <Button type="button" size="sm" variant="ghost" disabled={busy} data-doctor-undo="" onClick={() => void undo(entry)}>
                  Undo
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
