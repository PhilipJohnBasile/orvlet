import { useState, type FormEvent } from "react";
import {
  ADAPTER_SET_EVALUATION_METRIC,
  freshPlanEvaluation,
  planExternalRetrainingRun,
  type ExternalRetrainPlan,
  type TrainingStateView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { RegistryExperimentRow } from "./modelLabLifecycleModel.js";
import type { TrainCall } from "./trainCall.js";
import type { useAction } from "./trainShared.js";

const selectClass = "min-h-9 rounded-md border border-[var(--color-input-border)] bg-background px-2 focus-visible:ring-2 focus-visible:ring-ring";

export function TrainLocalRetrainPanel({ state, active, call, action }: {
  state: TrainingStateView;
  active: readonly RegistryExperimentRow[];
  call: TrainCall;
  action: Pick<ReturnType<typeof useAction>, "busy" | "run">;
}) {
  const platform = usePlatform();
  const confirm = useConfirmDialog();
  const [decisionId, setDecisionId] = useState("");
  const [incumbentId, setIncumbentId] = useState("");
  const [dataset, setDataset] = useState<{ path: string; sha256: string }>();
  const [budget, setBudget] = useState("");
  const [tolerance, setTolerance] = useState("0");
  const lifecycle = state.lifecycle;
  const proposals = lifecycle?.driftDecisions.filter((item) => item.assessment.status === "propose-retraining") ?? [];
  const plans = lifecycle?.retrainPlans?.filter((item) => item.trainer === "local-fine-tune") ?? [];
  const evaluations = lifecycle?.evaluationRecords ?? [];
  const latest = (artifactId: string) => evaluations.findLast((evaluation) =>
    evaluation.artifactId === artifactId && evaluation.provenance === "main-measured" &&
    evaluation.metricName === ADAPTER_SET_EVALUATION_METRIC && evaluation.metric.status === "measured",
  );
  const incumbent = active.find((row) => row.experiment.artifactId === incumbentId);
  const reference = incumbent && latest(incumbentId);
  const decision = proposals.find((item) => item.id === decisionId);
  const proposal = decision?.assessment.status === "propose-retraining" ? decision.assessment.proposal : undefined;
  const seconds = Number(budget);
  const maxRegression = Number(tolerance);
  const valid = Boolean(proposal && decision && incumbent && reference && dataset &&
    Number.isSafeInteger(seconds) && seconds > 0 && seconds <= proposal.maxComputeSeconds &&
    tolerance.trim() && Number.isFinite(maxRegression) && maxRegression >= 0);
  const busy = action.busy !== null;

  const chooseDataset = () => action.run("retrain-dataset", async () => {
    const path = await platform.selectFile();
    if (!path) return;
    setDataset(undefined);
    const result = await call({ op: "validateDataset", path });
    const info = result.validation;
    if (!result.ok || !info?.ok || !info.sha256 || !["chat", "completions"].includes(info.format ?? "")) {
      throw new Error(result.error ?? "Choose a valid supervised chat or completion dataset.");
    }
    setDataset({ path, sha256: info.sha256 });
  });

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!valid || busy || !decision || !incumbent || !reference || !dataset) return;
    void action.run("retrain-plan", async () => {
      const approved = await confirm({
        title: "Record this local retraining plan?",
        description: `Use ${dataset.path.split("/").at(-1)} and the held-out set ${reference.evaluationSetVersion} to compare a future candidate with ${incumbent.name}. The gate checks the ${seconds}-second budget after training and permits a loss increase of up to ${maxRegression}. Start the candidate separately in New fine-tune.`,
        confirmLabel: "Record plan",
      });
      if (!approved) return;
      const candidate = `retrain-${crypto.randomUUID()}`;
      const planned = planExternalRetrainingRun({
        approved,
        decision,
        experiments: active.map(({ experiment }) => experiment),
        records: lifecycle?.stageRecords ?? [],
        planId: crypto.randomUUID(),
        trainer: "local-fine-tune",
        incumbentArtifactId: incumbentId,
        candidateArtifactId: candidate,
        candidateJobId: candidate,
        datasetSHA256: dataset.sha256,
        evaluationSetSHA256: reference.evaluationSetSHA256,
        evaluationSetVersion: reference.evaluationSetVersion,
        metricName: reference.metricName,
        metricDirection: reference.metricDirection,
        maxComputeSeconds: seconds,
        tolerance: maxRegression,
        at: Date.now(),
      });
      if (planned.status === "refused") throw new Error(planned.reason);
      const result = await call({ op: "recordExternalRetrainPlan", plan: planned.plan });
      if (!result.ok || !result.state?.lifecycle?.retrainPlans?.some((item) => item.id === planned.plan.id)) {
        throw new Error(result.error ?? "Main did not confirm the retraining plan.");
      }
      setDataset(undefined);
      return "Plan recorded. Open New fine-tune and choose the matching model and dataset to bind it.";
    });
  };

  const complete = (plan: ExternalRetrainPlan) => action.run(`complete-${plan.id}`, async () => {
    const approved = await confirm({
      title: "Complete this retraining plan?",
      description: `Compare the candidate against ${plan.incumbentArtifactId} on ${plan.evaluationSetVersion}. If the candidate passes, it becomes active in the registry. Both adapters are kept.`,
      confirmLabel: "Evaluate promotion gate",
    });
    if (!approved) return;
    const result = await call({ op: "completeExternalRetrainPlan", planId: plan.id });
    const completion = result.retrainCompletion;
    if (!result.ok || !completion) throw new Error(result.error ?? "Main did not confirm the promotion outcome.");
    if (completion.status === "refused") throw new Error(completion.reason);
    return completion.status === "replaced" ? "The candidate is active in the registry." : completion.reason;
  });

  return (
    <section aria-label="Local retraining plans" className="space-y-3 border-t border-[var(--color-card-border)] pt-3">
      <h3 className="text-ui-base font-medium">Local retraining plans</h3>
      {!proposals.length || !active.some((row) => latest(row.experiment.artifactId)) ? (
        <p className="text-ui-sm text-foreground-subtle">Record a drift proposal and evaluate an active adapter on a held-out set to create a plan.</p>
      ) : (
        <form className="flex flex-wrap items-end gap-2" onSubmit={save}>
          <label className="flex flex-col gap-1 text-ui-sm">
            Drift proposal
            <Select value={toSelectValue(decisionId)} disabled={busy} onValueChange={(raw) => {
              setDecisionId(fromSelectValue(raw));
              setBudget("");
            }}>
              <SelectTrigger className={selectClass} aria-label="Drift proposal">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SELECT_EMPTY_VALUE}>Choose proposal</SelectItem>
                {proposals.map((item) => <SelectItem key={item.id} value={item.id}>{item.policy?.dataScope ?? "Drift proposal"} · {new Date(item.assessedAt).toLocaleString("en-US")}</SelectItem>)}
              </SelectContent>
            </Select>
          </label>
          <label className="flex flex-col gap-1 text-ui-sm">
            Active adapter
            <Select value={toSelectValue(incumbentId)} disabled={busy} onValueChange={(raw) => setIncumbentId(fromSelectValue(raw))}>
              <SelectTrigger className={selectClass} aria-label="Active adapter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SELECT_EMPTY_VALUE}>Choose adapter</SelectItem>
                {active.filter((row) => latest(row.experiment.artifactId)).map((row) => <SelectItem key={row.experiment.artifactId} value={row.experiment.artifactId}>{row.name} · {row.experiment.lineId}</SelectItem>)}
              </SelectContent>
            </Select>
          </label>
          {reference ? <p className="text-ui-sm text-foreground-subtle">Held-out set {reference.evaluationSetVersion} · {reference.evaluationSetSHA256.slice(0, 12)}</p> : null}
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void chooseDataset()}>Choose refreshed dataset…</Button>
          {dataset ? <p className="text-ui-sm text-foreground-subtle">{dataset.path.split("/").at(-1)}</p> : null}
          <label className="flex flex-col gap-1 text-ui-sm">
            Compute budget (seconds)
            <Input className="w-48" inputMode="numeric" placeholder={proposal ? `Up to ${proposal.maxComputeSeconds}` : ""} value={budget} disabled={busy} onChange={(event) => setBudget(event.currentTarget.value)} />
          </label>
          <label className="flex flex-col gap-1 text-ui-sm">
            Allowed increase in loss
            <Input className="w-44" inputMode="decimal" value={tolerance} disabled={busy} onChange={(event) => setTolerance(event.currentTarget.value)} />
          </label>
          <Button type="submit" size="sm" disabled={busy || !valid}>Record plan…</Button>
        </form>
      )}
      {plans.length ? (
        <ul className="space-y-2">
          {plans.map((plan) => {
            const candidate = state.adapters.find(({ record }) => record.id === plan.candidateArtifactId);
            const incumbentActive = active.some((row) => row.experiment.artifactId === plan.incumbentArtifactId);
            const candidateActive = active.some((row) => row.experiment.artifactId === plan.candidateArtifactId);
            const measured = freshPlanEvaluation(plan, evaluations, plan.incumbentArtifactId) && freshPlanEvaluation(plan, evaluations, plan.candidateArtifactId);
            const canComplete = Boolean(candidate && incumbentActive && measured);
            const status = candidateActive ? "Candidate active" : !incumbentActive ? "Incumbent is no longer active" :
              !candidate ? "Waiting for the bound candidate to finish" : !measured ? "Measure both adapters on this set after recording the plan" : "Ready for review";
            return (
              <li key={plan.id} className="space-y-1 rounded-md border border-[var(--color-card-border)] px-3 py-2">
                <p className="break-all text-ui-base">{candidate?.record.name ?? plan.candidateArtifactId}</p>
                <p className="break-all text-ui-sm text-foreground-subtle">{plan.lineId} · {plan.evaluationSetVersion} · {plan.maxComputeSeconds} s · {status}</p>
                <Button type="button" variant="outline" size="sm" disabled={busy || !canComplete} onClick={() => void complete(plan)}>Complete plan…</Button>
              </li>
            );
          })}
        </ul>
      ) : <p className="text-ui-sm text-foreground-subtle">No local retraining plans recorded.</p>}
    </section>
  );
}
