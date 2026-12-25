// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useMemo, useState, type FormEvent } from "react";
import {
  diffTrajectoryBranches,
  forkTrajectoryAtTurn,
  getBranchLineage,
  scrubTrajectoryToTurn,
  type ForkTrajectoryInput,
  type TrajectoryBranch,
  type TrajectoryForkDiffReport,
  type TrajectoryOutcome,
  type TrajectoryOverrideSpec,
  type TrajectoryStoreState,
  type TrajectoryToolPolicy,
} from "@orvlet/shared/workbench/trajectory-time-travel";
import { cn } from "../components/lib/utils.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.js";
import { Empty } from "../components/ui/empty.js";
import { Input } from "../components/ui/input.js";
import { SegmentedControl, type SegmentedControlOption } from "../components/ui/segmented-control.js";

export interface TrajectoryTimeTravelPanelProps {
  readonly store: TrajectoryStoreState;
  readonly activeBranchId?: string;
  readonly compareBranchId?: string | null;
  readonly activeTurnId?: string;
  readonly onSelectBranch?: (branchId: string) => void;
  readonly onSelectCompareBranch?: (branchId: string | null) => void;
  readonly onScrubTurn?: (turnId: string, branchId: string) => void;
  readonly onForkFromTurn?: (input: ForkTrajectoryInput, nextStore: TrajectoryStoreState) => void;
  readonly nowMs?: () => number;
  readonly className?: string;
}

const TOOL_POLICY_OPTIONS: readonly SegmentedControlOption<TrajectoryToolPolicy>[] = [
  { value: "default", label: "Default", testId: "trajectory-policy-default" },
  { value: "read_only", label: "Read only", testId: "trajectory-policy-read_only" },
  { value: "strict_approval", label: "Strict", testId: "trajectory-policy-strict_approval" },
  { value: "offline_only", label: "Offline", testId: "trajectory-policy-offline_only" },
];

const outcomeBadgeClass = (outcome: TrajectoryOutcome | null): string =>
  outcome === "pass"
    ? "border-success/30 bg-success/10 text-success"
    : outcome === "fail"
      ? "border-destructive/30 bg-destructive/10 text-destructive"
      : "border-warning/30 bg-warning/10 text-warning";

const formatSigned = (value: number, suffix = ""): string => `${value > 0 ? "+" : ""}${value}${suffix}`;

function formatOverrideSummary(spec: TrajectoryOverrideSpec): string {
  const parts = [
    spec.modelId,
    spec.temperature !== undefined ? `temp=${spec.temperature}` : undefined,
    spec.toolPolicy && spec.toolPolicy !== "default" ? spec.toolPolicy : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" · ") : "Default config";
}

function ForkDiffSummaryCard({ report }: { readonly report: TrajectoryForkDiffReport }) {
  const { metricsDelta, filePatchDiff, toolCallDiff } = report;
  const changedTools = toolCallDiff.filter((entry) => entry.kind !== "matched");
  const metricTiles = [
    { id: "trajectory-diff-prompt-delta", label: "Prompt delta", value: formatSigned(metricsDelta.promptTokensDelta, " tok") },
    { id: "trajectory-diff-completion-delta", label: "Completion delta", value: formatSigned(metricsDelta.completionTokensDelta, " tok") },
    { id: "trajectory-diff-latency-delta", label: "Latency delta", value: formatSigned(metricsDelta.latencyMsDelta, " ms") },
    { id: "trajectory-diff-outcome", label: "Outcome", value: `${metricsDelta.leftOutcome ?? "none"} → ${metricsDelta.rightOutcome ?? "none"}` },
  ] as const;
  return (
    <section
      aria-label="Sibling fork diff summary"
      data-testid="trajectory-fork-diff"
      className="flex flex-col gap-2.5 rounded-lg border border-border bg-surface p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-ui-sm font-medium text-foreground">
          Fork diff: <span className="font-mono">{report.leftBranchId}</span> vs{" "}
          <span className="font-mono">{report.rightBranchId}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-ui-xs text-foreground-subtlest">
          <span data-testid="trajectory-diff-lca" className="font-mono">LCA {report.lcaTurnId ?? "none"}</span>
          <span>·</span>
          <span data-testid="trajectory-diff-divergence" className="font-mono tabular-nums">
            Divergence turn #{report.divergenceTurnIndex}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 text-ui-sm sm:grid-cols-4">
        {metricTiles.map((tile) => (
          <div key={tile.id} className="rounded-md border border-border bg-card px-2 py-1.5">
            <div className="text-ui-xs text-foreground-subtlest">{tile.label}</div>
            <div data-testid={tile.id} className="font-mono text-ui-xs tabular-nums text-foreground">
              {tile.value}
            </div>
          </div>
        ))}
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <div className="flex flex-col gap-1 rounded-md border border-border bg-card p-2">
          <div className="text-ui-sm font-medium text-foreground-subtle">
            Tool-call diff ({changedTools.length} changed / {toolCallDiff.length} total)
          </div>
          {toolCallDiff.length === 0 ? (
            <div className="text-ui-xs text-foreground-subtlest">No post-divergence tool calls.</div>
          ) : (
            <ul data-testid="trajectory-diff-tool-list" className="flex flex-col gap-1 text-ui-xs">
              {toolCallDiff.map((entry) => (
                <li key={entry.index} className="flex items-center justify-between gap-2 font-mono">
                  <span className="truncate text-foreground">
                    #{entry.index}: {entry.left?.name ?? "—"} → {entry.right?.name ?? "—"}
                  </span>
                  <Badge variant="outline" className="shrink-0">{entry.kind}</Badge>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex flex-col gap-1 rounded-md border border-border bg-card p-2">
          <div className="text-ui-sm font-medium text-foreground-subtle">File-patch diff</div>
          <div data-testid="trajectory-diff-file-summary" className="flex flex-wrap gap-2 text-ui-xs text-foreground-subtle">
            <span>Left only: {filePatchDiff.onlyLeft.length}</span>
            <span>Right only: {filePatchDiff.onlyRight.length}</span>
            <span>Different: {filePatchDiff.bothDifferent.length}</span>
            <span>Identical: {filePatchDiff.bothIdentical.length}</span>
          </div>
          <div className="flex flex-wrap gap-2 font-mono text-ui-xs tabular-nums">
            <span className="rounded-sm bg-diff-added px-1 text-diff-added-foreground">
              L +{filePatchDiff.leftLinesAdded} / R +{filePatchDiff.rightLinesAdded}
            </span>
            <span className="rounded-sm bg-diff-removed px-1 text-diff-removed-foreground">
              L -{filePatchDiff.leftLinesRemoved} / R -{filePatchDiff.rightLinesRemoved}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}

export function TrajectoryTimeTravelPanel({
  store,
  activeBranchId: controlledBranchId,
  compareBranchId: controlledCompareId,
  activeTurnId: controlledTurnId,
  onSelectBranch,
  onSelectCompareBranch,
  onScrubTurn,
  onForkFromTurn,
  nowMs = () => Date.now(),
  className,
}: TrajectoryTimeTravelPanelProps) {
  const branches = useMemo<readonly TrajectoryBranch[]>(() => Object.values(store.branches), [store.branches]);
  const [uncontrolledBranchId, setUncontrolledBranchId] = useState(store.rootBranchId);
  const effectiveBranchId =
    controlledBranchId && store.branches[controlledBranchId]
      ? controlledBranchId
      : store.branches[uncontrolledBranchId]
        ? uncontrolledBranchId
        : store.rootBranchId;

  const lineage = useMemo(
    () => (store.branches[effectiveBranchId] ? getBranchLineage(store, effectiveBranchId) : []),
    [store, effectiveBranchId],
  );
  const [uncontrolledTurnId, setUncontrolledTurnId] = useState<string | null>(null);
  const fallbackTurnId = lineage.at(-1)?.turnId ?? null;
  const candidateTurnId = controlledTurnId ?? uncontrolledTurnId ?? fallbackTurnId;
  const effectiveTurnId =
    candidateTurnId && lineage.some((turn) => turn.turnId === candidateTurnId) ? candidateTurnId : fallbackTurnId;

  const siblingBranches = useMemo(
    () => branches.filter((branch) => branch.branchId !== effectiveBranchId),
    [branches, effectiveBranchId],
  );
  const [uncontrolledCompareId, setUncontrolledCompareId] = useState<string | null>(null);
  const rawCompareId =
    controlledCompareId !== undefined ? controlledCompareId : (uncontrolledCompareId ?? siblingBranches[0]?.branchId ?? null);
  const effectiveCompareId =
    rawCompareId && rawCompareId !== effectiveBranchId && store.branches[rawCompareId] ? rawCompareId : null;

  const [forkLabel, setForkLabel] = useState("");
  const [modelOverride, setModelOverride] = useState("");
  const [tempOverride, setTempOverride] = useState("");
  const [toolPolicy, setToolPolicy] = useState<TrajectoryToolPolicy>("default");
  const [forkError, setForkError] = useState<string | null>(null);

  const scrub = useMemo(
    () => (effectiveTurnId ? scrubTrajectoryToTurn(store, effectiveBranchId, effectiveTurnId) : null),
    [store, effectiveBranchId, effectiveTurnId],
  );
  const diffReport = useMemo(
    () => (effectiveCompareId ? diffTrajectoryBranches(store, effectiveBranchId, effectiveCompareId) : null),
    [store, effectiveBranchId, effectiveCompareId],
  );

  const selectBranch = (branchId: string) => {
    if (controlledBranchId === undefined) setUncontrolledBranchId(branchId);
    if (controlledTurnId === undefined) setUncontrolledTurnId(store.branches[branchId]?.headTurnId ?? null);
    onSelectBranch?.(branchId);
  };

  const selectTurn = (turnId: string) => {
    if (controlledTurnId === undefined) setUncontrolledTurnId(turnId);
    onScrubTurn?.(turnId, effectiveBranchId);
  };

  const handleForkSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!scrub) return;
    setForkError(null);
    let parsedTemp: number | undefined;
    if (tempOverride.trim() !== "") {
      const value = Number(tempOverride.trim());
      if (!Number.isFinite(value) || value < 0 || value > 2) {
        setForkError("Temperature override must be a number between 0 and 2.");
        return;
      }
      parsedTemp = value;
    }
    const existingIds = new Set(Object.keys(store.branches));
    let seq = existingIds.size + 1;
    let newBranchId = `fork-${scrub.checkpoint.turnId}-${seq}`;
    while (existingIds.has(newBranchId)) newBranchId = `fork-${scrub.checkpoint.turnId}-${++seq}`;

    const input: ForkTrajectoryInput = {
      sourceTurnId: scrub.checkpoint.turnId,
      newBranchId,
      label: forkLabel.trim() || `Fork from ${scrub.checkpoint.turnId}`,
      overrideSpec: {
        ...(modelOverride.trim() ? { modelId: modelOverride.trim() } : {}),
        ...(parsedTemp !== undefined ? { temperature: parsedTemp } : {}),
        ...(toolPolicy !== "default" ? { toolPolicy } : {}),
      },
      createdAtMs: nowMs(),
    };
    onForkFromTurn?.(input, forkTrajectoryAtTurn(store, input));
    setForkLabel("");
  };

  return (
    <Card size="sm" role="region" aria-label="Trajectory time-travel and fork-diff replay" data-testid="trajectory-time-travel-panel" className={cn("min-w-0", className)}>
      <CardHeader className="border-b border-border">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>Trajectory time-travel and fork replay</CardTitle>
            <CardDescription className="text-ui-sm">
              {branches.length} branch{branches.length === 1 ? "" : "es"} · {Object.keys(store.checkpoints).length} checkpoint{Object.keys(store.checkpoints).length === 1 ? "" : "s"}
            </CardDescription>
          </div>
          {scrub ? <Badge variant="outline" className={outcomeBadgeClass(scrub.checkpoint.outcome)}>{scrub.checkpoint.outcome}</Badge> : null}
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <div className="text-ui-sm font-medium text-foreground-subtle">Branch switcher</div>
          <div role="group" aria-label="Trajectory branches" className="flex flex-wrap gap-1.5">
            {branches.map((branch) => {
              const active = branch.branchId === effectiveBranchId;
              return (
                <Button key={branch.branchId} type="button" size="sm" variant={active ? "selected" : "outline"} aria-pressed={active} data-testid={`trajectory-branch-${branch.branchId}`} onClick={() => selectBranch(branch.branchId)}>
                  <span>{branch.label}</span>
                  <span className="font-mono text-ui-xs text-foreground-subtlest">({formatOverrideSummary(branch.overrideSpec)})</span>
                </Button>
              );
            })}
          </div>
        </div>

        {!scrub ? (
          <Empty
            title="No checkpoints recorded on this branch"
            description="Append at least one turn checkpoint to scrub history, fork with overrides, and diff sibling trajectories."
          />
        ) : (
          <>
            <section aria-label="Turn scrubber controls" className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button" size="sm" variant="outline" disabled={!scrub.canStepBack}
                    data-testid="trajectory-scrub-prev"
                    onClick={() => { const prev = lineage[scrub.stepIndex - 1]; if (prev) selectTurn(prev.turnId); }}
                  >
                    Previous
                  </Button>
                  <Button
                    type="button" size="sm" variant="outline" disabled={!scrub.canStepForward}
                    data-testid="trajectory-scrub-next"
                    onClick={() => { const next = lineage[scrub.stepIndex + 1]; if (next) selectTurn(next.turnId); }}
                  >
                    Next
                  </Button>
                  <span data-testid="trajectory-scrub-position" className="font-mono text-ui-sm tabular-nums text-foreground">
                    Turn {scrub.stepIndex + 1} of {scrub.totalSteps} ({scrub.checkpoint.turnId})
                  </span>
                </div>
                <div className="font-mono text-ui-xs tabular-nums text-foreground-subtlest">
                  {scrub.checkpoint.promptTokens}p / {scrub.checkpoint.completionTokens}c · {scrub.checkpoint.latencyMs} ms
                </div>
              </div>

              <div role="group" aria-label="Jump to turn" className="flex flex-wrap gap-1">
                {lineage.map((turn, index) => {
                  const isCurrent = turn.turnId === scrub.checkpoint.turnId;
                  return (
                    <Button
                      key={turn.turnId} type="button" size="xs" variant={isCurrent ? "selected" : "outline"}
                      aria-label={`Jump to turn ${turn.turnId}`} aria-current={isCurrent ? "step" : undefined}
                      data-testid={`trajectory-jump-${turn.turnId}`} onClick={() => selectTurn(turn.turnId)}
                    >
                      T{index + 1}: {turn.turnId}
                    </Button>
                  );
                })}
              </div>

              <div data-testid="trajectory-active-checkpoint" className="flex flex-col gap-1 text-ui-sm">
                <div className="text-foreground"><span className="font-medium text-foreground-subtle">Prompt: </span>{scrub.checkpoint.promptSummary}</div>
                <div className="text-foreground-subtle"><span className="font-medium">Assistant: </span>{scrub.checkpoint.assistantSummary}</div>
                <div className="text-ui-xs text-foreground-subtlest">
                  Cumulative patched files: <span className="font-mono tabular-nums">{Object.keys(scrub.cumulativeFilePatches).length}</span>
                </div>
              </div>
            </section>

            <form
              onSubmit={handleForkSubmit}
              aria-label="Fork trajectory from selected turn"
              data-testid="trajectory-fork-form"
              className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3"
            >
              <div className="text-ui-sm font-medium text-foreground">
                Fork from <span className="font-mono">{scrub.checkpoint.turnId}</span>
              </div>
              <div className="grid gap-2 sm:grid-cols-3">
                <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                  <span>Fork label</span>
                  <Input size="sm" value={forkLabel} placeholder={`Fork from ${scrub.checkpoint.turnId}`} data-testid="trajectory-fork-label-input" onChange={(e) => setForkLabel(e.target.value)} />
                </label>
                <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                  <span>Model override</span>
                  <Input size="sm" value={modelOverride} placeholder="e.g. qwen3-32b-q4" data-testid="trajectory-fork-model-input" onChange={(e) => setModelOverride(e.target.value)} />
                </label>
                <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                  <span>Temperature override</span>
                  <Input size="sm" inputMode="decimal" value={tempOverride} placeholder="0.0 - 2.0" data-testid="trajectory-fork-temp-input" onChange={(e) => setTempOverride(e.target.value)} />
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SegmentedControl label="Fork tool policy override" value={toolPolicy} onValueChange={setToolPolicy} options={TOOL_POLICY_OPTIONS} />
                <Button type="submit" size="sm" data-testid="trajectory-fork-submit">Fork from turn</Button>
              </div>
              {forkError ? <div role="alert" data-testid="trajectory-fork-error" className="text-ui-sm text-destructive">{forkError}</div> : null}
            </form>
          </>
        )}

        {siblingBranches.length > 0 ? (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-ui-sm font-medium text-foreground-subtle">Compare sibling:</span>
              {siblingBranches.map((branch) => {
                const selected = branch.branchId === effectiveCompareId;
                return (
                  <Button
                    key={branch.branchId} type="button" size="xs" variant={selected ? "selected" : "outline"}
                    aria-pressed={selected} data-testid={`trajectory-compare-${branch.branchId}`}
                    onClick={() => { if (controlledCompareId === undefined) setUncontrolledCompareId(branch.branchId); onSelectCompareBranch?.(branch.branchId); }}
                  >
                    {branch.label}
                  </Button>
                );
              })}
            </div>
            {diffReport ? <ForkDiffSummaryCard report={diffReport} /> : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
