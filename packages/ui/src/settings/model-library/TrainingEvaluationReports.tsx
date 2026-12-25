import { useState } from "react";
import { trainingEvaluationReportSchema, type TrainingAdapterView, type TrainingEvaluationReport } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";

const COMPONENT_LABELS = { config: "Config", tokenizer: "Tokenizer", processor: "Processor", generation: "Generation settings", head: "Output head" } as const;

function equivalenceText(value: TrainingEvaluationReport["outputEquivalence"], label = "Greedy outputs after reload"): string {
  if (!value) return `${label}: not recorded`;
  if (value.status === "missing") return `${label}: ${value.reason}`;
  const differing = value.divergences.map((item) => `prompt ${item.prompt + 1} from token ${item.position + 1}`).join(", ");
  return `${label} (temperature 0, up to ${value.maxNewTokens} new tokens): identical for ${value.identicalPrompts} of ${value.comparedPrompts} prompts${differing ? `; differs at ${differing}` : ""}`;
}

function GgufEvidence({ report }: { report: TrainingEvaluationReport }) {
  const gguf = report.gguf;
  if (!gguf) return null;
  const tensors = gguf.tensors.status === "missing" ? gguf.tensors.reason
    : `${gguf.tensors.identical} of ${gguf.tensors.compared} identical to the converter input (largest difference ${gguf.tensors.maxAbsDifference})`;
  const tokenizer = gguf.tokenizer.status === "missing" ? gguf.tokenizer.reason
    : `${gguf.tokenizer.matching} of ${gguf.tokenizer.vocabularyTokens} vocabulary tokens match (${gguf.tokenizer.ggufTokens} GGUF tokens)`;
  return (
    <div className="space-y-1" data-testid="train-evaluation-report-gguf">
      <p>GGUF export ({gguf.quantization}); reloaded file: the converter's 16-bit GGUF</p>
      <p>GGUF tensors: {tensors}</p>
      <p>GGUF vocabulary: {tokenizer}</p>
      <p>Reloaded 16-bit GGUF: {gguf.measurement.status === "measured" ? gguf.measurement.value : gguf.measurement.reason}</p>
      <p>{equivalenceText(gguf.outputEquivalence, "Greedy outputs of the reloaded 16-bit GGUF")}</p>
      <p className="break-all font-mono">16-bit GGUF SHA-256: {gguf.source.sha256 ?? gguf.source.reason ?? "Unavailable"}</p>
    </div>
  );
}

function supportText(report: TrainingEvaluationReport): string {
  const value = report.support;
  if (!value) return "Architecture support: not recorded";
  const training = value.training === "supported" ? `training supported${value.trainingRuntime ? ` by ${value.trainingRuntime}` : ""}`
    : value.training === "unsupported" ? "inference only (training unsupported)" : "training support unknown";
  const gguf = value.ggufConversion === "eligible" ? "GGUF conversion eligible" : value.ggufConversion === "ineligible" ? "GGUF conversion not eligible" : "GGUF eligibility unknown";
  return `Architecture: ${value.modelType ?? "unknown"}${value.architecture ? ` (${value.architecture})` : ""} · ${training} · inference in the Model library · ${gguf}`;
}

function ComponentEvidence({ report }: { report: TrainingEvaluationReport }) {
  const components = report.components;
  if (!components) return <p>Component hashes: not recorded</p>;
  const fusedModel = components.fusedModel;
  return (
    <dl className="space-y-1 break-all font-mono" data-testid="train-evaluation-report-components">
      {fusedModel ? null : <div><dt>Exported model components: inside the GGUF file (see GGUF vocabulary and tensors)</dt></div>}
      {(Object.keys(COMPONENT_LABELS) as Array<keyof typeof COMPONENT_LABELS>).map((key) => {
        const base = components.baseModel[key];
        if (!fusedModel) return <div key={key}><dt>Base {COMPONENT_LABELS[key]}</dt><dd>{base.sha256 ?? base.reason ?? ""}</dd></div>;
        const fused = fusedModel[key];
        const relation = !fused.sha256 ? `absent: ${fused.reason ?? "unavailable"}` : fused.sha256 === base.sha256 ? "same as base" : "differs from base";
        const detail = key === "head" ? (fusedModel.head.tied ? " (tied to embeddings)" : "")
          : key === "generation" && fusedModel.generation.temperature !== null ? ` (temperature ${fusedModel.generation.temperature})` : "";
        return <div key={key}><dt>{COMPONENT_LABELS[key]}{detail}: {relation}</dt><dd>{fused.sha256 ?? ""}</dd></div>;
      })}
      <div><dt>Adapter config</dt><dd>{components.adapterConfig.sha256 ?? components.adapterConfig.reason}</dd></div>
    </dl>
  );
}

function Report({ report }: { report: TrainingEvaluationReport }) {
  const platform = usePlatform();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const exportReport = async () => {
    setBusy(true);
    setError(null);
    try {
      const name = report.artifacts.fusedModel.id.split("/").at(-1)?.replace(/[^A-Za-z0-9._-]/gu, "_") || "model";
      const data = new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`);
      if (!platform.saveFile) throw new Error("Saving reports is unavailable on this platform.");
      const result = await platform.saveFile({ data: data.buffer, suggestedName: `${name}-training-evaluation.json` });
      if (!result.success && !result.canceled) throw new Error(result.error || "The report could not be saved.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  const measurements = [
    ["Base model", report.measurements.baseModel],
    ["Trained adapter", report.measurements.trainedAdapter],
    [report.gguf ? "Exported GGUF" : "Reloaded fused model", report.measurements.reloadedFusedModel],
  ] as const;
  return (
    <details className="rounded-lg border border-border p-3 text-ui-xs" data-testid="train-evaluation-report">
      <summary className="cursor-pointer text-foreground">
        {report.evidenceVerified ? "Artifact hashes verified" : "Artifact evidence unverified"} · {report.evaluation.split} split · {report.evaluation.evaluatedRows} of {report.evaluation.splitRows} examples
      </summary>
      <div className="mt-2 space-y-2 text-foreground-subtle">
        <p>{report.metric.label} ({report.metric.unit})</p>
        {measurements.map(([label, measurement]) => <p key={label}>{label}: {measurement.status === "measured" ? measurement.value : measurement.reason}</p>)}
        {report.evaluation.reason ? <p>{report.evaluation.reason}</p> : null}
        <p data-testid="train-evaluation-report-equivalence">{equivalenceText(report.outputEquivalence)}</p>
        <GgufEvidence report={report} />
        <p data-testid="train-evaluation-report-support">{supportText(report)}</p>
        <ComponentEvidence report={report} />
        <dl className="space-y-1 break-all font-mono">
          {Object.entries(report.artifacts).map(([kind, artifact]) => <div key={kind}><dt>{kind}: {artifact.id}</dt><dd>{artifact.sha256 ?? artifact.reason ?? "Hash unavailable"}</dd></div>)}
          <div><dt>Evaluation split SHA-256</dt><dd>{report.evaluation.splitSHA256 ?? "Unavailable"}</dd></div>
          <div><dt>Evaluated rows SHA-256</dt><dd>{report.evaluation.evaluatedRowsSHA256 ?? "Unavailable"}</dd></div>
        </dl>
        <Button type="button" variant="outline" size="sm" disabled={busy || !report.evidenceVerified || !platform.saveFile} onClick={() => void exportReport()} data-testid="train-evaluation-report-export">{busy ? "Saving…" : "Export report"}</Button>
        {error ? <p role="alert" className="text-destructive">{error}</p> : null}
      </div>
    </details>
  );
}

export function TrainingEvaluationReports({ view }: { view: TrainingAdapterView }) {
  const reports = (view.evaluationReports ?? []).flatMap((value) => {
    const result = trainingEvaluationReportSchema.safeParse(value);
    if (!result.success) return [];
    const report = result.data;
    if (report.artifacts.adapter.id !== view.record.id || report.artifacts.baseModel.id !== view.record.baseModel ||
      report.artifacts.adapter.sha256 !== view.record.adapterSHA256 || report.trainingDatasetSHA256 !== view.record.datasetSHA256) return [];
    return [report];
  });
  return reports.length ? <div className="space-y-2">{reports.map((report) => <Report key={report.id} report={report} />)}</div>
    : <p className="text-ui-xs text-foreground-subtle">No artifact-verified report yet</p>;
}
