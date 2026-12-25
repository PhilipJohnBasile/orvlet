/**
 * One completed or rejected small-model pretraining experiment row with attestation badges,
 * frozen split digests, inline SVG loss curve + 4-bar held-out baseline chart, and verify/delete.
 */
import { useState } from "react";
import { describePretrainingReport, type PretrainingExperimentView } from "@orvlet/shared/train-and-export";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { BaselineComparisonChart, LossCurveChart } from "@/studio/StudioTelemetryCharts.js";
import type { TrainCall } from "./trainCall.js";
import { RunnerRouteSummary } from "./TrainPretrainingRunnerPlanRow1564.js";

export function TrainPretrainingExperimentRow({
  view,
  call,
  busy,
}: {
  view: PretrainingExperimentView;
  call: TrainCall;
  busy: boolean;
}) {
  const confirm = useConfirmDialog();
  const [error, setError] = useState<string | null>(null);
  const report = view.report;
  const held = report.heldOut;
  const domain = report.domain?.kind === "abc" ? report.domain : undefined;
  const trainCurve = report.training?.trainCurve ?? [];
  const validCurve = report.training?.validationCurve ?? [];

  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    }
  };
  const remove = async () => {
    const accepted = await confirm({
      title: `Delete the experiment ${report.name}?`,
      description: `This permanently deletes ${view.path}, including its splits, tokenizer, checkpoints and model.`,
      confirmLabel: "Delete experiment",
      cancelLabel: "Cancel",
      confirmVariant: "destructive",
    });
    if (accepted) await run(() => call({ op: "removePretraining", experimentId: view.id }));
  };

  return (
    <div
      className="space-y-3 border-t border-border px-4 py-3 first:border-t-0"
      data-testid="pretraining-experiment"
      data-experiment-id={view.id}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-ui-sm font-medium text-foreground">{report.name}</span>
            <Badge variant={report.status === "completed" ? "outline" : "destructive"}>
              {report.status === "completed" ? "Completed" : "Rejected"}
            </Badge>
            {report.license ? <Badge variant="outline">{report.license.spdxId}</Badge> : null}
            {view.attested ? <Badge variant="outline">Artifacts attested</Badge> : <Badge variant="outline">Not attested</Badge>}
            {report.architecture ? (
              <Badge variant="outline">{report.architecture.parameters.toLocaleString()} parameters</Badge>
            ) : null}
          </div>
          <p className="text-ui-xs text-foreground-subtle" data-testid="pretraining-summary">
            {describePretrainingReport(report)}
          </p>
          {report.splits ? (
            <p className="text-ui-xs text-foreground-subtle">
              Frozen splits:{" "}
              {Object.entries(report.splits)
                .map(([name, split]) => `${name} ${split.documents} documents (${split.sha256.slice(0, 10)}…)`)
                .join(" · ")}
            </p>
          ) : null}
          {held ? (
            <p className="text-ui-xs text-foreground-subtle">
              Held-out: validation loss {held.validationLoss.toFixed(3)} · perplexity {held.validationPerplexity.toFixed(2)} ·{" "}
              {held.validationBitsPerByte.toFixed(3)} bits per byte
              {held.testLoss !== null ? ` · test loss ${held.testLoss.toFixed(3)}` : ""}
            </p>
          ) : null}
          {report.reload ? (
            <p className="text-ui-xs text-foreground-subtle">
              Reload from disk:{" "}
              {report.reload.ok ? "reproduced the held-out loss and greedy output" : "did not reproduce the measurements"} (delta{" "}
              {report.reload.lossDelta.toExponential(1)}).
            </p>
          ) : null}
          {domain ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="pretraining-domain">
              ABC notation: {domain.trained.syntaxValid}/{domain.trained.samples} parse, {domain.trained.playable}/{domain.trained.samples} fill
              their bars (untrained model: {domain.untrained?.playable ?? "n/a"}/{domain.untrained?.samples ?? "n/a"}).{" "}
              {domain.trained.playback?.filter((item) => item.check.ok).length ?? 0} rendered to MIDI and a sine-wave file.
            </p>
          ) : null}
          {report.rejections.map((item) => (
            <p key={item.code} role="alert" className="text-ui-xs text-destructive" data-testid="pretraining-rejection">
              {item.code}: {item.message}
            </p>
          ))}
          {report.warnings.map((warning) => (
            <p key={warning} className="text-ui-xs text-foreground-subtle">
              Warning: {warning}
            </p>
          ))}
          {view.verification && !view.verification.ok ? (
            <p role="alert" className="text-ui-xs text-destructive" data-testid="pretraining-verification-findings">
              Verification: {view.verification.findings.map((finding) => `${finding.code}: ${finding.message}`).join(" ")}
            </p>
          ) : null}
          {view.route?.runner ? (
            <RunnerRouteSummary route={view.route} />
          ) : view.route ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="pretraining-route">
              Ran on external provider {view.route.providerId}: {view.route.uploaded.length} approved file
              {view.route.uploaded.length === 1 ? "" : "s"} uploaded, quoted {view.route.quotedCents} of {view.route.budgetMaxCents} approved
              cents.
            </p>
          ) : null}
          {view.verification?.ok ? (
            <p className="text-ui-xs text-foreground-subtle">
              Last verification passed: no leakage, no tokenizer drift, reload loss reproduced.
            </p>
          ) : null}
          {!view.attested && view.attestationProblem && report.status === "completed" ? (
            <p className="text-ui-xs text-destructive">{view.attestationProblem}</p>
          ) : null}
          {report.notEstablished.length > 0 ? (
            <p className="text-ui-xs text-foreground-subtle">Not established: {report.notEstablished.join(" ")}</p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {report.status === "completed" ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              data-testid="pretraining-verify"
              onClick={() => void run(() => call({ op: "verifyPretraining", experimentId: view.id }))}
            >
              Verify
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="pretraining-remove" onClick={() => void remove()}>
            Delete
          </Button>
        </div>
      </div>

      {trainCurve.length + validCurve.length >= 2 || held ? (
        <div className="grid gap-3 pt-1 lg:grid-cols-2">
          {trainCurve.length + validCurve.length >= 2 ? (
            <LossCurveChart
              trainPoints={trainCurve}
              validationPoints={validCurve}
              bestPoint={report.training?.bestValidationPoint}
              compact
            />
          ) : null}
          {held ? (
            <BaselineComparisonChart
              uniformLoss={held.baselines.uniformLoss}
              unigramLoss={held.baselines.unigramLoss}
              untrainedLoss={held.baselines.untrainedModelLoss}
              trainedLoss={held.validationLoss}
            />
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
