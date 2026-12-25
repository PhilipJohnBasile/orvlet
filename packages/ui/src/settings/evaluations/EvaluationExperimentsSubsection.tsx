// Settings → Evaluations → Prompt experiments (specs/trace-evaluation-experiments.md): the
// project's experiment files, a Run/Cancel control backed by `orvlet eval --experiment --json` on
// the Local Host, and the latest reports. Verified success is shown apart from cost and claims.
import { useCallback, useEffect, useState } from "react";
import { FileText, FlaskConical, Square } from "lucide-react";
import type { IEvaluationService } from "@orvlet/services";
import type {
  EvaluationExperimentConditionCounts,
  EvaluationExperimentListing,
  EvaluationExperimentRunState,
} from "@orvlet/shared/evaluation-experiment-protocol";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

type ExperimentService = Pick<IEvaluationService, "listExperiments" | "startExperiment" | "getExperimentRun" | "cancelExperiment">;

const POLL_MS = 2_000;
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

function conditionText(label: string, counts: EvaluationExperimentConditionCounts): string {
  const cost = counts.pricedCostUsd === null ? "cost unknown" : `$${counts.pricedCostUsd.toFixed(4)}`;
  return `${label} ${counts.successesWithinBudget}/${counts.trajectories} verified within budget, ${counts.falseCompletionClaims} false claims, ${counts.invalid} invalid, ${cost}`;
}

export function EvaluationExperimentsSubsection({
  service,
  workspacePath,
  onOpenFile,
}: {
  service: ExperimentService;
  workspacePath: string;
  onOpenFile: (path: string) => void;
}) {
  const [listing, setListing] = useState<EvaluationExperimentListing | null>(null);
  const [run, setRun] = useState<EvaluationExperimentRunState | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void service.listExperiments({ workspacePath }).then(
      (next) => {
        setListing(next);
        if (next.running) setRun(next.running);
      },
      (error: unknown) => toast(describe(error), { variant: "warning" }),
    );
  }, [service, workspacePath]);
  useEffect(load, [load]);

  const runId = run?.status === "running" ? run.runId : null;
  useEffect(() => {
    if (!runId) return;
    const timer = setInterval(() => {
      void service.getExperimentRun({ runId }).then((next) => {
        if (!next) return;
        setRun(next);
        if (next.status !== "running") {
          if (next.error) toast(next.error, { variant: "warning" });
          load();
        }
      });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [service, runId, load]);

  const start = (file: string) => {
    setBusy(true);
    void service
      .startExperiment({ workspacePath, file })
      .then(setRun, (error: unknown) => toast(describe(error), { variant: "warning" }))
      .finally(() => setBusy(false));
  };

  const running = run?.status === "running";
  return (
    <SettingsSubsection
      title="Prompt experiments"
      description={
        <>
          Compares a baseline and a candidate prompt on held-out cases from experiment files in{" "}
          <code className="rounded-sm bg-surface px-1 py-0.5 font-mono text-ui-sm text-foreground-subtle">evals/experiments/</code>. Verified
          success comes from the case checks; no model grades a run. Reports are written to{" "}
          <code className="rounded-sm bg-surface px-1 py-0.5 font-mono text-ui-sm text-foreground-subtle">.orvlet/evals/experiment-reports/</code>.
        </>
      }
    >
      <div data-evaluation-experiments="">
        {listing && listing.files.length === 0 ? (
          <p className="py-2.5 text-ui-sm text-foreground-subtle">
            No experiment files yet. Add a JSON experiment file to{" "}
            <code className="rounded-sm bg-surface px-1 py-0.5 font-mono text-ui-sm text-foreground-subtle">evals/experiments/</code> in this project.
          </p>
        ) : null}
        {listing?.files.map((entry) => (
          <SettingsRow
            key={entry.file}
            label={entry.name ?? entry.file}
            description={
              entry.problem
                ? `${entry.file}: ${entry.problem}`
                : `${entry.file} · ${entry.heldOut} held-out cases · ${entry.conditions?.baseline} vs ${entry.conditions?.candidate} · ${entry.models.join(", ")}`
            }
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={busy || running || entry.problem !== null}
                data-evaluation-experiment-run={entry.file}
                onClick={() => start(entry.file)}
              >
                <FlaskConical className="size-3.5" />
                Run
              </Button>
            }
          />
        ))}
        {run ? (
          <SettingsRow
            label={running ? "Experiment running" : `Experiment ${run.status}`}
            description={`${run.file} · ${run.finishedTrajectories}${run.plannedTrajectories === null ? "" : `/${run.plannedTrajectories}`} trajectories, ${run.verifiedTrajectories} verified${run.error ? ` · ${run.error}` : ""}`}
            control={
              running ? (
                <Button size="sm" variant="outline" data-evaluation-experiment-cancel="" onClick={() => void service.cancelExperiment({ runId: run.runId }).then((next) => next && setRun(next))}>
                  <Square className="size-3.5" />
                  Cancel
                </Button>
              ) : run.report ? (
                <Button size="sm" variant="ghost" onClick={() => onOpenFile(run.report!)}>
                  <FileText className="size-3.5" />
                  Open report
                </Button>
              ) : null
            }
          />
        ) : null}
        {listing?.reports.slice(0, 5).map((report) => (
          <SettingsRow
            key={report.file}
            label={`${report.name}${report.cancelled ? " (cancelled)" : ""}`}
            description={[
              `${report.createdAt.replace("T", " ").slice(0, 16)} · candidate wins ${report.paired.candidateWins}, baseline wins ${report.paired.baselineWins}, ties ${report.paired.ties}${report.excluded > 0 ? ` · ${report.excluded} excluded` : ""}`,
              ...report.models.map((model) => `${model.model}: ${conditionText("baseline", model.baseline)}; ${conditionText("candidate", model.candidate)}`),
              ...report.verdicts.map((entry) => `Verdict ${entry.text}`),
            ].map((line) => (
              <div key={line}>{line}</div>
            ))}
            control={
              <Button size="sm" variant="ghost" data-evaluation-experiment-report={report.reportSha256} onClick={() => onOpenFile(report.file)}>
                <FileText className="size-3.5" />
                Open
              </Button>
            }
          />
        ))}
      </div>
    </SettingsSubsection>
  );
}
