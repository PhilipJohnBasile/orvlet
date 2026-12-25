/**
 * Train -> Verifier lab (specs/verifier-lab-surface.md, rows 2796, 2797, 2798): audit a verifier command against a labelled gold
 * set, fit a composite of weak checks, and band a dataset by a local model's pass rate under an audited verifier.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { OrvletEngineModel, StoredAudit, VerifierLabRequest, VerifierLabResult } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useAction } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";
import { BANDED_DATASETS_CHANGED } from "./TrainBandedDatasetPicker.js";
import { AuditForm, BandForm, CompositeForm } from "./TrainVerifierLabForms.js";
import { surgeryModels } from "./trainSurgeryModel.js";
import { describeAudit, describeBand, describeComposite, labRequest } from "./trainVerifierLabModel.js";

type Kind = "audit" | "composite" | "band";
const KIND_LABELS: Record<Kind, string> = { audit: "Audit a verifier", composite: "Composite verifier", band: "Difficulty banding" };
const KIND_HELP: Record<Kind, string> = {
  audit: "A verifier is a command that reads one JSON sample on stdin and exits 0 to pass. The gold set is a JSONL file of {\"sample\": ..., \"label\": \"good\" or \"bad\"}. The audit counts bad samples the verifier passes; above your limit, or with too few samples, it is refused and cannot gate anything.",
  composite: "Combine two to five weak checks. Weights are fitted on half of the gold set and measured on the other half; the result says plainly whether the composite beats the best single check.",
  band: "Samples several completions per dataset row from a local model, scores each with an audited verifier, and writes the hard rows (low pass rate) as a new JSONL beside the source. Rows need a \"prompt\"; the verifier receives {id, prompt, completion, expected}. The source file is never changed.",
};

function ResultView({ lines, testId }: { lines: readonly string[]; testId: string }) {
  return (
    <div className="space-y-1 rounded border border-border p-2 text-ui-sm" data-testid={testId}>
      {lines.map((line) => <div key={line}>{line}</div>)}
    </div>
  );
}

export function TrainVerifierLab({ models, call }: { models: readonly OrvletEngineModel[]; call: TrainCall }) {
  const candidates = useMemo(() => surgeryModels(models), [models]);
  const [kind, setKind] = useState<Kind>("audit");
  const [result, setResult] = useState<VerifierLabResult | null>(null);
  const [audits, setAudits] = useState<readonly StoredAudit[]>([]);
  const { busy, error, note, run } = useAction();
  const refresh = useCallback(() => call(labRequest({ action: "list" })).then((response) => setAudits(response.verifierLab?.audits ?? []), () => undefined), [call]);
  useEffect(() => { void refresh(); }, [refresh]);
  const onRun = (request: () => VerifierLabRequest) =>
    void run("verifier-lab", async () => {
      setResult(null);
      const built = request();
      const response = await call(labRequest(built));
      setResult(response.verifierLab ?? null);
      if (built.action === "audit") await refresh();
      if (built.action === "band") window.dispatchEvent(new Event(BANDED_DATASETS_CHANGED));
    });
  const lines = !result ? [] : kind === "audit" && result.audit ? describeAudit(result.audit.report) : kind === "composite" && result.composite ? describeComposite(result.composite) : kind === "band" && result.band ? describeBand(result.band.report, result.band.outputPath, result.band.hardRows) : [];
  const formProps = { busy: busy !== null, onRun };
  return (
    <div className="space-y-2 border-t border-border px-4 py-3" data-testid="train-verifier-lab">
      <div className="text-ui-sm text-foreground">Verifier lab</div>
      <Select value={kind} onValueChange={(value) => { setKind(value as Kind); setResult(null); }}>
        <SelectTrigger aria-label="Verifier lab action" className="w-56"><SelectValue /></SelectTrigger>
        <SelectContent>{(Object.keys(KIND_LABELS) as Kind[]).map((value) => <SelectItem key={value} value={value}>{KIND_LABELS[value]}</SelectItem>)}</SelectContent>
      </Select>
      {kind === "audit" ? <AuditForm {...formProps} /> : kind === "composite" ? <CompositeForm {...formProps} /> : <BandForm {...formProps} models={candidates} audits={audits} />}
      <p className="text-ui-xs text-foreground-subtle">{KIND_HELP[kind]} Commands run without a shell, with a time limit per sample, no inherited environment{result ? (result.networkDenied ? " and network access denied" : " (network access could not be denied on this system)") : " and, where the system allows, network access denied"}.</p>
      {busy ? <p className="text-ui-xs text-foreground-subtle" role="status">{kind === "band" ? "Scoring... this loads the model and can take several minutes." : "Running the verifier on the gold set..."}</p> : null}
      {lines.length > 0 ? <ResultView lines={lines} testId={`verifier-lab-result-${kind}`} /> : null}
      {note ? <p className="text-ui-sm text-foreground" role="status">{note}</p> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive" data-testid="verifier-lab-error">{error}</p> : null}
    </div>
  );
}
