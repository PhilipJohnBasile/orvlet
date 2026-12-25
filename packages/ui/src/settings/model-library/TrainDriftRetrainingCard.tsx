/**
 * Train → Drift and retraining (specs/model-lab-lifecycle-rows-1614-1616.md,
 * row 1614): drift measured only from samples and metrics the user pastes,
 * assessed only under an explicit policy. The result is a visible,
 * exportable decision record, stored by Main across restarts (the pasted
 * samples themselves are not). Nothing is collected, scheduled or trained;
 * an approved run is created through the new-fine-tune card and must pass
 * the registry held-out gate before promotion.
 */
import { useState } from "react";
import {
  assessRetraining,
  dataRefreshDue,
  retrainingPolicySchema,
  type DriftDecisionRecord,
  type RetrainingAssessment,
  type RetrainingPolicy,
  type TrainingStateView,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { parseNumericSamples } from "./modelLabLifecycleModel.js";
import { useAction } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";

function assessmentLines(assessment: RetrainingAssessment): string[] {
  switch (assessment.status) {
    case "no-policy":
    case "insufficient-data":
      return [assessment.reason];
    case "within-policy":
      return [`PSI ${assessment.psi.toFixed(4)} · metric regression ${assessment.metricRegression.toFixed(4)} — within policy, no retraining proposed.`];
    case "propose-retraining":
      return [
        `PSI ${assessment.psi.toFixed(4)} · metric regression ${assessment.metricRegression.toFixed(4)} — triggers: ${assessment.triggers.join(", ")}.`,
        `Proposal (decision record only): data scope "${assessment.proposal.dataScope}", compute budget ${assessment.proposal.maxComputeSeconds} s` +
          `${assessment.proposal.dataRefreshCadenceDays !== null ? `, refresh every ${assessment.proposal.dataRefreshCadenceDays} days` : ""}` +
          `${assessment.proposal.seasonLength !== null ? `, season length ${assessment.proposal.seasonLength}` : ""}. Explicit approval is required; no job was started.`,
      ];
  }
}

export function TrainDriftRetrainingCard({ state, call }: { state: TrainingStateView; call: TrainCall }) {
  const platform = usePlatform();
  const { busy, error, note, run } = useAction();
  const savedDecisions = state.lifecycle?.driftDecisions ?? [];
  const [maxPsi, setMaxPsi] = useState("0.1");
  const [maxMetricRegression, setMaxMetricRegression] = useState("0.05");
  const [dataScope, setDataScope] = useState("");
  const [maxComputeSeconds, setMaxComputeSeconds] = useState("600");
  const [cadenceDays, setCadenceDays] = useState("");
  const [seasonLength, setSeasonLength] = useState("");
  const [lastRefresh, setLastRefresh] = useState("");
  const [baselineSamples, setBaselineSamples] = useState("");
  const [currentSamples, setCurrentSamples] = useState("");
  const [baselineMetric, setBaselineMetric] = useState("");
  const [currentMetric, setCurrentMetric] = useState("");
  const [direction, setDirection] = useState<"lower" | "higher">("lower");
  const [decision, setDecision] = useState<{ at: number; policy: RetrainingPolicy; assessment: RetrainingAssessment } | null>(null);

  const assess = () =>
    run("assess", async () => {
      const policyCandidate: Record<string, unknown> = {
        maxPsi: Number(maxPsi),
        maxMetricRegression: Number(maxMetricRegression),
        dataScope: dataScope.trim(),
        maxComputeSeconds: Number(maxComputeSeconds),
      };
      if (cadenceDays.trim()) policyCandidate.dataRefreshCadenceDays = Number(cadenceDays);
      if (seasonLength.trim()) policyCandidate.seasonLength = Number(seasonLength);
      const policy = retrainingPolicySchema.safeParse(policyCandidate);
      if (!policy.success) throw new Error(`Policy: ${policy.error.issues[0]?.message ?? "invalid value"}. Every threshold needs an explicit value.`);
      const baseline = parseNumericSamples(baselineSamples);
      if (baseline.status === "refused") throw new Error(`Baseline samples: ${baseline.reason}`);
      const current = parseNumericSamples(currentSamples);
      if (current.status === "refused") throw new Error(`Fresh samples: ${current.reason}`);
      const assessment = assessRetraining({
        policy: policy.data,
        baselineSamples: baseline.values,
        currentSamples: current.values,
        baselineMetric: Number(baselineMetric),
        currentMetric: Number(currentMetric),
        metricDirection: direction,
      });
      const at = Date.now();
      const record: DriftDecisionRecord = {
        format: "orvlet.drift-decision",
        version: 1,
        id: crypto.randomUUID(),
        assessedAt: at,
        policy: policy.data,
        assessment,
        dataRefresh: dataRefreshDue({
          policy: policy.data,
          lastRefreshAt: lastRefresh.trim() ? Date.parse(lastRefresh) : null,
          now: at,
        }),
      };
      await call({ op: "recordDriftDecision", decision: record });
      setDecision({ at, policy: policy.data, assessment });
      return "Decision record stored by Main. No job was started.";
    });

  const refreshStatus = decision
    ? dataRefreshDue({
        policy: decision.policy,
        lastRefreshAt: lastRefresh.trim() ? Date.parse(lastRefresh) : null,
        now: decision.at,
      })
    : null;

  const exportDecision = () =>
    run("export-decision", async () => {
      if (!decision) return;
      if (!platform.saveFile) throw new Error("Saving files is unavailable on this platform.");
      const record = {
        format: "orvlet.drift-decision",
        version: 1,
        assessedAt: new Date(decision.at).toISOString(),
        policy: decision.policy,
        assessment: decision.assessment,
        dataRefresh: refreshStatus,
        note: "Decision record only. No data was collected and no training job was started; an approved run is created through the new-fine-tune card and must pass the registry held-out gate.",
      };
      const data = new TextEncoder().encode(`${JSON.stringify(record, null, 2)}\n`);
      const result = await platform.saveFile({ data: data.buffer as ArrayBuffer, suggestedName: "drift-retraining-decision.json" });
      if (!result.success && !result.canceled) throw new Error(result.error || "The decision record could not be saved.");
    });

  const numberField = (label: string, value: string, setValue: (next: string) => void, testId: string) => (
    <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
      {label}
      <Input value={value} aria-label={label} className="w-36" data-testid={testId} onChange={(event) => setValue(event.target.value)} />
    </label>
  );

  return (
    <div className="space-y-2" data-testid="train-drift">
      <div className="text-ui-sm font-medium text-foreground">Drift and retraining</div>
      <SettingsGroupCard>
        <div className="space-y-3 px-4 py-3">
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            Drift is measured (population stability index) only from samples and held-out metrics you paste from your
            versioned evaluation sets, and a retraining proposal is produced only under the explicit policy below.
            Nothing is collected in the background, uploaded, scheduled or replaced automatically. A proposal is a
            decision record: create an approved run in the new-fine-tune card above; its candidate stays unpromoted
            until it passes the registry held-out gate, and rollback stays available there.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            {numberField("Maximum PSI", maxPsi, setMaxPsi, "train-drift-max-psi")}
            {numberField("Maximum metric regression", maxMetricRegression, setMaxMetricRegression, "train-drift-max-regression")}
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Data scope (required)
              <Input value={dataScope} aria-label="Data scope" placeholder="Approved evaluation set v2" className="w-56" data-testid="train-drift-data-scope" onChange={(event) => setDataScope(event.target.value)} />
            </label>
            {numberField("Compute budget (seconds)", maxComputeSeconds, setMaxComputeSeconds, "train-drift-budget")}
            {numberField("Data-refresh cadence (days, optional)", cadenceDays, setCadenceDays, "train-drift-cadence")}
            {numberField("Season length (samples, optional)", seasonLength, setSeasonLength, "train-drift-season")}
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Last data refresh (optional)
              <Input type="date" value={lastRefresh} aria-label="Last data refresh" className="w-40" data-testid="train-drift-last-refresh" onChange={(event) => setLastRefresh(event.target.value)} />
            </label>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Baseline samples (numbers, comma or space separated; at least 20)
              <Textarea value={baselineSamples} aria-label="Baseline samples" rows={4} data-testid="train-drift-baseline-samples" onChange={(event) => setBaselineSamples(event.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Fresh user-approved samples (at least 20)
              <Textarea value={currentSamples} aria-label="Fresh samples" rows={4} data-testid="train-drift-current-samples" onChange={(event) => setCurrentSamples(event.target.value)} />
            </label>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            {numberField("Baseline held-out metric", baselineMetric, setBaselineMetric, "train-drift-baseline-metric")}
            {numberField("Fresh held-out metric (same evaluation set)", currentMetric, setCurrentMetric, "train-drift-current-metric")}
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Metric direction
              <Select value={direction} onValueChange={(value) => setDirection(value as "lower" | "higher")}>
                <SelectTrigger aria-label="Metric direction" className="w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="lower">Lower is better</SelectItem>
                  <SelectItem value="higher">Higher is better</SelectItem>
                </SelectContent>
              </Select>
            </label>
            <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-drift-assess" onClick={() => void assess()}>
              Assess drift
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy !== null || !decision || !platform.saveFile} data-testid="train-drift-export" onClick={() => void exportDecision()}>
              Export decision record
            </Button>
          </div>
          {decision ? (
            <div className="space-y-1 rounded-lg border border-border p-3" data-testid="train-drift-decision" data-status={decision.assessment.status}>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={decision.assessment.status === "propose-retraining" ? "secondary" : "outline"}>{decision.assessment.status}</Badge>
                <span className="text-ui-xs text-foreground-subtle">Assessed {new Date(decision.at).toLocaleString("en-US")} · decision record only, no job started</span>
              </div>
              {assessmentLines(decision.assessment).map((line) => (
                <p key={line} className="text-ui-sm text-foreground-subtle">{line}</p>
              ))}
              {refreshStatus ? (
                <p className="text-ui-xs text-foreground-subtle" data-testid="train-drift-refresh">
                  Data refresh:{" "}
                  {refreshStatus.status === "no-cadence"
                    ? refreshStatus.reason
                    : refreshStatus.status === "due"
                      ? `due since ${new Date(refreshStatus.dueAt).toLocaleDateString("en-US")}`
                      : `not due until ${new Date(refreshStatus.dueAt).toLocaleDateString("en-US")}`}
                </p>
              ) : null}
            </div>
          ) : null}
          {savedDecisions.length > 0 ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="train-drift-saved">
              {savedDecisions.length} decision record{savedDecisions.length === 1 ? "" : "s"} stored by Main; latest{" "}
              {new Date(savedDecisions[savedDecisions.length - 1]!.assessedAt).toLocaleString("en-US")} —{" "}
              {savedDecisions[savedDecisions.length - 1]!.assessment.status}.
            </p>
          ) : null}
          {note ? <p className="text-ui-sm text-foreground-subtle">{note}</p> : null}
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
      </SettingsGroupCard>
    </div>
  );
}
