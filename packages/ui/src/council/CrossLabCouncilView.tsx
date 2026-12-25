// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Two-wave 5x5 Cross-Lab Council session workbench (specs/cross-lab-5x5-council.md).
import { useState } from "react";
import { AlertTriangle, BookCheck, CheckCircle2, Copy, FileCode2, FileText, RotateCcw, Send, Square } from "lucide-react";
import {
  CROSS_LAB_5X5_PRESETS,
  renderCrossLabVerdictMarkdown,
  type ComparisonTurnView,
  type CouncilSessionConfig,
  type CrossLabMotion,
  type CrossLabMotionTally,
  type CrossLabStage,
  type ModelComparisonView,
} from "@orvlet/shared/model-comparisons";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { PageShell } from "@/components/ui/page-shell.js";
import { cn } from "@/components/lib/utils.js";
import { CrossLabBallotEditor } from "./CrossLabBallotEditor.js";
import { CrossLabMatrix } from "./CrossLabMatrix.js";

const STAGES: ReadonlyArray<{ id: string; label: string; activeStages: readonly CrossLabStage[] }> = [
  { id: "wave1", label: "1. Wave 1 Blind Audit", activeStages: ["wave1_running"] },
  { id: "ballot", label: "2. Fault Lines & Ballot", activeStages: ["fault_line_synthesis", "awaiting_ballot_approval"] },
  { id: "wave2", label: "3. Wave 2 Cross-Exam", activeStages: ["wave2_running", "tallying"] },
  { id: "verdict", label: "4. Ratified Verdict", activeStages: ["ratified", "deadlocked"] },
];

function stageRank(stage: CrossLabStage): number {
  if (stage === "wave1_running") return 0;
  if (stage === "fault_line_synthesis" || stage === "awaiting_ballot_approval") return 1;
  if (stage === "wave2_running" || stage === "tallying") return 2;
  if (stage === "ratified" || stage === "deadlocked") return 3;
  return -1;
}

function outcomeLabel(outcome: CrossLabMotionTally["outcome"]): string {
  if (outcome === "ratified") return "Ratified";
  if (outcome === "ratified_with_amendments") return "Ratified w/ amendments";
  if (outcome === "rejected") return "Rejected";
  return "Deadlocked";
}

interface CrossLabCouncilViewProps {
  session: ModelComparisonView;
  turn: ComparisonTurnView;
  config: CouncilSessionConfig;
  busy: boolean;
  canRun: boolean;
  modelLabel: (model: string) => string;
  onStop: () => void;
  onApproveBallot: (turnId: string, motions: CrossLabMotion[]) => void;
  onRetrySeat: (turnId: string, wave: 1 | 2, seatId: string, useFallback?: boolean) => void;
  onRatifyDecision: (turnId: string) => void;
  onExportClaimCapsule: (decisionId: string) => void;
  onOpenDecisionLedger?: () => void;
  onCopy: (markdown: string) => void;
  onSendToChat: (markdown: string) => void;
}

export function CrossLabCouncilView({
  session,
  turn,
  config,
  busy,
  canRun,
  modelLabel,
  onStop,
  onApproveBallot,
  onRetrySeat,
  onRatifyDecision,
  onExportClaimCapsule,
  onOpenDecisionLedger,
  onCopy,
  onSendToChat,
}: CrossLabCouncilViewProps) {
  const [inspectSeatId, setInspectSeatId] = useState<string | null>(null);
  const state = turn.crossLab5x5;
  if (!state) return null;

  const rank = stageRank(state.stage);
  const presetLabel = config.rosterPresetId ? CROSS_LAB_5X5_PRESETS[config.rosterPresetId]?.label : "5×5 Cross-Lab Council";
  const rat = state.ratification;
  const inspectedWave1 = inspectSeatId ? state.wave1.find((s) => s.seatId === inspectSeatId) : undefined;
  const inspectedWave2 = inspectSeatId ? state.wave2?.find((s) => s.seatId === inspectSeatId) : undefined;
  const exportMarkdown = () => renderCrossLabVerdictMarkdown(session.title, state, config);

  return (
    <PageShell
      width="wide"
      title={session.title || "Untitled 5×5 council"}
      description={[
        presetLabel,
        state.executionMode === "read-only-agent" ? "Read-only workspace agents" : "Text-only",
        session.councilWorkspace?.workspacePath,
      ].filter(Boolean).join(" · ")}
      actions={
        <>
          {rat?.decisionId ? (
            <Badge variant="outline" data-testid="cross-lab-decision-badge" className="font-mono tabular-nums">
              {rat.decisionId}
            </Badge>
          ) : null}
          {session.running ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={onStop}>
              <Square className="size-3.5" aria-hidden /> Stop
            </Button>
          ) : null}
        </>
      }
    >
      <ol className="grid gap-2 @xl:grid-cols-4" aria-label="Council progress stages" data-testid="cross-lab-stepper">
        {STAGES.map((step, idx) => {
          const isCurrent = step.activeStages.includes(state.stage);
          const isComplete = rank > idx || (idx === 3 && (state.stage === "ratified" || state.stage === "deadlocked"));
          return (
            <li
              key={step.id}
              aria-current={isCurrent ? "step" : undefined}
              className={cn(
                "flex items-center gap-2 rounded-lg border px-3 py-2 text-ui-xs",
                isCurrent
                  ? "border-brand bg-accent font-medium text-foreground"
                  : isComplete
                    ? "border-border bg-card text-foreground"
                    : "border-border bg-surface text-foreground-subtle",
              )}
            >
              {isComplete ? <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden /> : null}
              <span className="truncate">{step.label}</span>
            </li>
          );
        })}
      </ol>

      {state.error ? (
        <p role="alert" className="rounded-lg border border-destructive/50 bg-destructive/8 px-3 py-2 text-ui-sm text-destructive">
          {state.error}
        </p>
      ) : null}

      <section className="space-y-2" aria-labelledby="cross-lab-seats-status-heading">
        <h2 id="cross-lab-seats-status-heading" className="text-ui-lg font-medium text-foreground">
          Seat roster &amp; transcripts
        </h2>
        <div className="grid gap-2 @xl:grid-cols-2 @3xl:grid-cols-5">
          {state.wave1.map((seat) => {
            const w2 = state.wave2?.find((b) => b.seatId === seat.seatId);
            const hasFailure = seat.status === "error" || w2?.status === "error" || w2?.status === "invalid_ballot";
            const isOpen = inspectSeatId === seat.seatId;
            return (
              <div
                key={seat.seatId}
                data-testid={`cross-lab-seat-card-${seat.seatId}`}
                className={cn(
                  "flex flex-col justify-between gap-2 rounded-xl border bg-card p-3 text-ui-xs",
                  hasFailure ? "border-destructive/50" : "border-border",
                )}
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-mono text-foreground-subtle">{seat.seatId}</span>
                    <Badge variant="outline">
                      {w2 ? `W2: ${w2.status}` : `W1: ${seat.status}`}
                    </Badge>
                  </div>
                  <p className="font-medium text-foreground">{seat.title}</p>
                  <p className="truncate text-foreground-subtle" title={seat.resolvedModel}>
                    {modelLabel(seat.resolvedModel)}
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {seat.usedFallback ? <Badge variant="outline">Fallback used</Badge> : null}
                    {seat.filesInspected?.length ? (
                      <Badge variant="outline" className="font-mono tabular-nums">
                        {seat.filesInspected.length} files
                      </Badge>
                    ) : null}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1 pt-1">
                  <Button
                    type="button"
                    size="xs"
                    variant={isOpen ? "selected" : "outline"}
                    data-testid={`cross-lab-transcript-btn-${seat.seatId}`}
                    onClick={() => setInspectSeatId(isOpen ? null : seat.seatId)}
                  >
                    <FileText className="size-3" aria-hidden /> Transcript
                  </Button>
                  {canRun && !session.running && hasFailure ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      data-testid={`cross-lab-retry-${seat.seatId}`}
                      onClick={() => onRetrySeat(turn.id, w2 ? 2 : 1, seat.seatId)}
                    >
                      <RotateCcw className="size-3" aria-hidden /> Retry
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>

        {inspectedWave1 ? (
          <div data-testid="cross-lab-transcript-panel" className="space-y-3 rounded-xl border border-border bg-surface p-4 text-ui-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
              <div>
                <span className="font-medium text-foreground">
                  {inspectedWave1.seatId} · {inspectedWave1.title}
                </span>
                <span className="ml-2 text-ui-xs text-foreground-subtle">
                  {modelLabel(inspectedWave1.resolvedModel)}
                  {inspectedWave1.taskId ? ` · Task ${inspectedWave1.taskId}` : ""}
                </span>
              </div>
              <Button type="button" size="xs" variant="ghost" onClick={() => setInspectSeatId(null)}>
                Close
              </Button>
            </div>
            <div>
              <h4 className="text-ui-xs font-medium text-foreground-subtle">Wave 1 — Independent blind audit</h4>
              <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words font-sans text-ui-sm text-foreground">
                {inspectedWave1.text || inspectedWave1.error || "No Wave-1 output saved."}
              </pre>
            </div>
            {inspectedWave2 ? (
              <div className="border-t border-border pt-2">
                <h4 className="text-ui-xs font-medium text-foreground-subtle">
                  Wave 2 — Cross-examination &amp; binding ballot ({inspectedWave2.status})
                </h4>
                <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-ui-xs text-foreground">
                  {inspectedWave2.rawText || inspectedWave2.error || "No Wave-2 output saved."}
                </pre>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {state.faultLineSynthesis?.status === "done" ? (
        <CrossLabBallotEditor
          key={`${turn.id}:${state.faultLineSynthesis.createdAt}:${state.stage}`}
          synthesis={state.faultLineSynthesis}
          editable={state.stage === "awaiting_ballot_approval" && canRun && !session.running}
          busy={busy}
          onApproveWave2={(motions) => onApproveBallot(turn.id, motions)}
        />
      ) : null}

      {rat ? (
        <section className="space-y-4 border-t border-border pt-4" aria-labelledby="cross-lab-verdict-heading" data-testid="cross-lab-ratification">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="cross-lab-verdict-heading" className="text-ui-lg font-medium text-foreground">
                {rat.status === "ratified" ? "Ratified verdict" : "Deadlocked verdict"}
              </h2>
              {rat.telemetry ? (
                <Badge variant="outline" data-testid="cross-lab-effective-votes" className="font-mono tabular-nums">
                  Effective votes: {rat.telemetry.effectiveVotes.toFixed(1)} / {rat.telemetry.seatCount} · {rat.telemetry.familyDiversityCount} {rat.telemetry.familyDiversityCount === 1 ? "family" : "families"}
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {!rat.decisionId ? (
                <Button type="button" size="sm" disabled={busy} data-testid="cross-lab-ratify-ledger" onClick={() => onRatifyDecision(turn.id)}>
                  <BookCheck className="size-4" aria-hidden /> Record to Decision Ledger
                </Button>
              ) : (
                <>
                  {onOpenDecisionLedger ? (
                    <Button type="button" size="sm" variant="outline" onClick={onOpenDecisionLedger}>
                      <BookCheck className="size-4" aria-hidden /> Open {rat.decisionId}
                    </Button>
                  ) : null}
                  <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="cross-lab-export-capsule" onClick={() => onExportClaimCapsule(rat.decisionId!)}>
                    <FileCode2 className="size-4" aria-hidden /> Export Claim Capsule
                  </Button>
                </>
              )}
              <Button type="button" size="sm" variant="outline" onClick={() => onCopy(exportMarkdown())}>
                <Copy className="size-4" aria-hidden /> Copy verdict
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => onSendToChat(exportMarkdown())}>
                <Send className="size-4" aria-hidden /> Send action plan to chat
              </Button>
            </div>
          </div>

          {rat.minoritySentinel?.status === "inspect-minority" ? (
            <aside role="status" className="flex flex-wrap items-start gap-2 rounded-xl border border-warning/75 bg-warning/8 px-3.5 py-2.5 text-ui-sm">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
              <div className="space-y-1">
                <p className="font-medium text-foreground">
                  Advisory · Inspect minority ({Math.round(rat.minoritySentinel.overrideConfidence * 100)}%) — does not override binding votes
                </p>
                <ul className="list-disc pl-5 text-ui-xs text-foreground">
                  {rat.minoritySentinel.rationaleFactors.map((factor, idx) => <li key={idx}>{factor}</li>)}
                </ul>
              </div>
            </aside>
          ) : null}

          <div className="rounded-xl border border-border bg-card p-4">
            <h3 className="text-ui-base font-medium text-foreground">Action plan</h3>
            <p className="mt-1.5 max-w-[75ch] whitespace-pre-wrap break-words text-ui-sm text-foreground">
              {rat.actionPlan}
            </p>
          </div>

          <div className="grid gap-3 @2xl:grid-cols-2" data-testid="cross-lab-motion-tallies">
            {rat.motionTallies.map((tally) => (
              <article key={tally.motionId} className="space-y-2 rounded-xl border border-border bg-card p-3.5 text-ui-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-medium text-foreground">
                    <Badge variant="outline" className="font-mono tabular-nums">{tally.motionId}</Badge>
                    <span>{tally.title}</span>
                  </div>
                  <Badge variant="outline">{outcomeLabel(tally.outcome)}</Badge>
                </div>
                <p className="text-ui-xs text-foreground-subtle">{tally.proposal}</p>
                <div className="flex flex-wrap items-center gap-2 font-mono text-ui-xs tabular-nums text-foreground">
                  <span>YES {tally.yesCount}</span>
                  <span>AMEND {tally.amendCount}</span>
                  <span>NO {tally.noCount}</span>
                  <span className="text-foreground-subtle">· {tally.votingRule}</span>
                </div>
                {tally.acceptedAmendments.length > 0 ? (
                  <div className="space-y-0.5 text-ui-xs">
                    <p className="font-medium text-foreground">Accepted amendments</p>
                    <ul className="list-disc pl-4 text-foreground-subtle">
                      {tally.acceptedAmendments.map((item, idx) => <li key={idx}>{item}</li>)}
                    </ul>
                  </div>
                ) : null}
                {tally.mergedAcceptanceGates.length > 0 ? (
                  <div className="space-y-0.5 text-ui-xs">
                    <p className="font-medium text-foreground">Acceptance gates</p>
                    <ul className="list-disc pl-4 text-foreground-subtle">
                      {tally.mergedAcceptanceGates.map((item, idx) => <li key={idx}>{item}</li>)}
                    </ul>
                  </div>
                ) : null}
                {tally.mergedKillSwitches.length > 0 ? (
                  <div className="space-y-0.5 text-ui-xs">
                    <p className="font-medium text-foreground">Kill-switches</p>
                    <ul className="list-disc pl-4 text-foreground-subtle">
                      {tally.mergedKillSwitches.map((item, idx) => <li key={idx}>{item}</li>)}
                    </ul>
                  </div>
                ) : null}
              </article>
            ))}
          </div>

          {state.wave2?.length ? <CrossLabMatrix seats={state.wave1} ballots={state.wave2} /> : null}
        </section>
      ) : null}
    </PageShell>
  );
}
