import { useEffect, useRef, useState } from "react";
import { ChevronRight, Copy, Send, Sparkles, Square } from "lucide-react";
import {
  COUNCIL_PRESETS,
  MODEL_COMPARISON_PROMPT_MAX,
  buildPdrRefinePrompt,
  type ComparisonTurnView,
  type CouncilChairStrategy,
  type CouncilVerdictView,
  type CrossLabMotion,
  type ModelComparisonView,
} from "@orvlet/shared/model-comparisons";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { PageShell } from "@/components/ui/page-shell.js";
import { Textarea } from "@/components/ui/textarea.js";
import { cn } from "@/components/lib/utils.js";
import { CouncilScorecard, CouncilTrajectory } from "./CouncilScorecard.js";
import { MinoritySentinelIndicator, RtvBracketProvenance } from "./CouncilV2Indicators.js";
import { CrossLabCouncilView } from "./CrossLabCouncilView.js";
import { councilVerdictMarkdown } from "./councilVerdictMarkdown.js";

interface CouncilSessionViewProps {
  session: ModelComparisonView;
  busy: boolean;
  unsubmittedPrompt?: string;
  canRun: boolean;
  modelLabel: (model: string) => string;
  onStop: () => void;
  onNext: (prompt: string) => Promise<boolean>;
  onChair: (turnId: string, chairModel: string, chairStrategy?: CouncilChairStrategy) => void;
  onApproveBallot?: (turnId: string, motions: CrossLabMotion[]) => void;
  onRetrySeat?: (turnId: string, wave: 1 | 2, seatId: string, useFallback?: boolean) => void;
  onRatifyDecision?: (turnId: string) => void;
  onExportClaimCapsule?: (decisionId: string) => void;
  onOpenDecisionLedger?: () => void;
  onCopy: (markdown: string) => void;
  onSendToChat: (markdown: string) => void;
}

function Findings({ verdict }: { verdict: CouncilVerdictView }) {
  return (
    <div className="grid gap-4 text-ui-base @2xl:grid-cols-2">
      <section className="col-span-full border-b border-border pb-3">
        <h3 className="text-ui-base font-medium">Chair recommendation</h3>
        <p className="max-w-[70ch] whitespace-pre-wrap break-words">{verdict.recommendation || "No recommendation was returned."}</p>
      </section>
      <section>
        <h3 className="text-ui-base font-medium">Consensus</h3>
        <p className="max-w-[70ch] whitespace-pre-wrap break-words">{verdict.consensus || "No consensus was reported."}</p>
      </section>
      <section>
        <h3 className="text-ui-base font-medium">Disagreements</h3>
        {verdict.disagreements?.length ? (
          <ul className="list-disc space-y-1 pl-5">{verdict.disagreements.map((item, index) => <li key={index} className="break-words">{item}</li>)}</ul>
        ) : <p className="text-foreground-subtle">No disagreements were reported.</p>}
      </section>
      {verdict.dissenterHighlights?.length ? (
        <aside className="col-span-full border-l-2 border-border pl-3">
          <h3 className="text-ui-base font-medium">Dissenter highlights</h3>
          <ul className="list-disc space-y-1 pl-5">{verdict.dissenterHighlights.map((item, index) => <li key={index} className="break-words">{item}</li>)}</ul>
        </aside>
      ) : null}
    </div>
  );
}

function DelegateResponses({ turn, modelLabel }: { turn: ComparisonTurnView; modelLabel: CouncilSessionViewProps["modelLabel"] }) {
  const [index, setIndex] = useState<number | null>(null);
  const answer = index === null ? undefined : turn.answers[index];
  return (
    <section className="space-y-3 border-t border-border pt-4">
      <h2 className="text-ui-lg font-medium">Delegate responses</h2>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Delegate responses">
        {turn.answers.map(({ model }, seat) => (
          <Button key={model ?? seat} type="button" size="sm" variant={index === seat ? "selected" : "outline"}
            aria-expanded={index === seat} aria-controls="council-delegate-response" onClick={() => setIndex((current) => current === seat ? null : seat)}>
            {model ? modelLabel(model) : `Delegate ${seat + 1}`}
          </Button>
        ))}
      </div>
      <div id="council-delegate-response" hidden={!answer} className="max-h-[28rem] overflow-auto whitespace-pre-wrap break-words border-t border-border pt-3 text-ui-base">
        {answer?.text || answer?.error || "No response was saved."}
      </div>
    </section>
  );
}

function RevisionComposer({ latest, initialPrompt, seedPrompt, busy, onSubmit, onCancel }: {
  latest?: ComparisonTurnView;
  initialPrompt?: string;
  seedPrompt?: string;
  busy: boolean;
  onSubmit: (prompt: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [prompt, setPrompt] = useState(seedPrompt ?? latest?.prompt ?? initialPrompt ?? "");
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (latest) editor.current?.focus();
  }, [latest?.id, seedPrompt]);
  useEffect(() => {
    if (seedPrompt !== undefined) setPrompt(seedPrompt);
  }, [seedPrompt]);
  const verdict = latest?.council?.status === "done" ? latest.council : undefined;
  return (
    <form className="space-y-3 border-t border-border pt-4" onSubmit={(event) => {
      event.preventDefault();
      if (prompt.trim() && !busy) void onSubmit(prompt);
    }}>
      <h2 className="text-ui-lg font-medium">{latest ? "Revise the candidate" : "Start the first blind round"}</h2>
      {verdict ? (
        <details className="space-y-1 text-ui-sm">
          <summary className="cursor-pointer rounded-sm text-foreground-subtle focus-visible:outline-ring">Show revision checklist</summary>
          <ul className="ml-1 space-y-1">
            {[verdict.recommendation, ...(verdict.disagreements ?? []), ...(verdict.dissenterHighlights ?? [])].filter(Boolean).map((item, index) => (
              <li key={index}><label className="flex items-start gap-2">
                <input type="checkbox" className="mt-1 accent-primary focus-visible:outline-ring" />{item}
              </label></li>
            ))}
          </ul>
        </details>
      ) : null}
      <Textarea ref={editor} aria-label="Revised prompt or candidate" rows={6} value={prompt} maxLength={MODEL_COMPARISON_PROMPT_MAX}
        onChange={(event) => setPrompt(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || (!event.metaKey && !event.ctrlKey) || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }} />
      <div className="flex justify-end gap-2">
        {latest ? <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button> : null}
        <Button type="submit" disabled={busy || !prompt.trim()}>{latest ? "Start next blind round" : "Start blind round"}</Button>
      </div>
    </form>
  );
}

export function CouncilSessionView({
  session,
  busy,
  unsubmittedPrompt,
  canRun,
  modelLabel,
  onStop,
  onNext,
  onChair,
  onApproveBallot,
  onRetrySeat,
  onRatifyDecision,
  onExportClaimCapsule,
  onOpenDecisionLedger,
  onCopy,
  onSendToChat,
}: CouncilSessionViewProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [revising, setRevising] = useState(false);
  const [pdrSeedPrompt, setPdrSeedPrompt] = useState<string | undefined>(undefined);
  const latest = session.turns.at(-1);
  const turn = session.turns.find(({ id }) => id === selected) ?? latest;
  const sessionConfig = session.councilConfig;
  if (!sessionConfig) return null;
  const config = turn?.councilConfig ?? sessionConfig;
  if (config.protocol === "cross-lab-5x5" && turn?.crossLab5x5) {
    return (
      <CrossLabCouncilView
        session={session}
        turn={turn}
        config={config}
        busy={busy}
        canRun={canRun}
        modelLabel={modelLabel}
        onStop={onStop}
        onApproveBallot={(turnId, motions) => onApproveBallot?.(turnId, motions)}
        onRetrySeat={(turnId, wave, seatId, useFallback) => onRetrySeat?.(turnId, wave, seatId, useFallback)}
        onRatifyDecision={(turnId) => onRatifyDecision?.(turnId)}
        onExportClaimCapsule={(decisionId) => onExportClaimCapsule?.(decisionId)}
        onOpenDecisionLedger={onOpenDecisionLedger}
        onCopy={onCopy}
        onSendToChat={onSendToChat}
      />
    );
  }
  const active = session.running || Boolean(session.councilRunningTurnId);
  const working = turn?.id === latest?.id && session.running;
  const pending = turn?.answers.some((answer) => answer.status === "pending");
  const verdict = turn?.council;
  const done = verdict?.status === "done" ? verdict : undefined;
  const exportVerdict = () => turn ? councilVerdictMarkdown(session.title, turn, config) : "";
  const canSynthesize = (turn?.answers.filter(({ status }) => status === "done").length ?? 0) >= 2 && !pending;

  return (
    <PageShell width="wide" title={session.title || "Untitled council"} description={[
      COUNCIL_PRESETS[sessionConfig.preset].label, session.councilWorkspace?.workspacePath,
    ].filter(Boolean).join(" · ")}
      actions={<>
        {active ? <Button size="sm" variant="outline" disabled={busy} onClick={onStop}><Square className="size-3.5" aria-hidden /> Stop</Button> : null}
        {canRun && latest ? <Button size="sm" disabled={busy || active} onClick={() => { setSelected(null); setPdrSeedPrompt(undefined); setRevising(true); }}>
          Next blind round <ChevronRight className="size-4" aria-hidden />
        </Button> : null}
      </>}>
      {session.turns.length > 1 ? (
        <div className="flex flex-wrap gap-1 border-b border-border pb-2" role="group" aria-label="Council rounds">
          {session.turns.map((candidate, index) => (
            <Button key={candidate.id} size="sm" variant={turn?.id === candidate.id ? "selected" : "ghost"} aria-pressed={turn?.id === candidate.id}
              onClick={() => { setSelected(candidate.id === latest?.id ? null : candidate.id); setRevising(false); }}>Round {index + 1}</Button>
          ))}
        </div>
      ) : null}
      {turn ? (
        <>
          <section className="space-y-2" aria-labelledby="council-progress-title">
            <h2 id="council-progress-title" className="text-ui-lg font-medium">Round progress</h2>
            <ul className="divide-y divide-border border-y border-border text-ui-sm" aria-live="polite">
              {config.seats.map((seat, index) => {
                const answer = turn.answers[index];
                const status = answer?.status === "done" ? "Done" : answer?.status === "error" ? "Failed" : working ? "Running blind" : "Interrupted";
                return <li key={seat.model} className="flex items-start justify-between gap-3 py-2">
                  <span>{modelLabel(seat.model)}{seat.role ? ` · ${seat.role}` : ""}{seat.nonVoting ? " · Dissenter" : ""}</span>
                  <span className={cn("shrink-0", answer?.status === "error" ? "text-destructive" : "text-foreground-subtle")}>{status}</span>
                </li>;
              })}
              <li className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>Chair · {modelLabel(verdict?.chairModel ?? config.chairModel)}</span>
                <span className="text-foreground-subtle">
                  {verdict?.status === "pending" ? (session.councilRunningTurnId === turn.id ? "Synthesizing" : "Interrupted") :
                    verdict?.status === "error" ? "Failed" : done ? "Done" : working ? "Waiting for delegates" :
                    canSynthesize ? "Ready to run" : "Needs two completed answers"}
                </span>
              </li>
            </ul>
            {verdict?.error ? <p role="alert" className="text-ui-sm text-destructive">{verdict.error}</p> : null}
            <details className="text-ui-sm">
              <summary className="cursor-pointer rounded-sm text-foreground-subtle focus-visible:outline-ring">Show submitted prompt</summary>
              <p className="mt-2 max-w-[70ch] whitespace-pre-wrap break-words">{turn.prompt}</p>
            </details>
          </section>
          <section className="space-y-4 border-t border-border pt-4" aria-label="Chair verdict">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-ui-lg font-medium">Chair verdict</h2>
                {done?.chairStrategy === "rtv-bracket" ? (
                  <Badge variant="outline" data-testid="council-chair-strategy-badge">RTV bracket</Badge>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-2">
                {done ? <>
                  {canRun ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={Boolean(busy || active)}
                      data-testid="council-pdr-refine"
                      onClick={() => {
                        setPdrSeedPrompt(
                          buildPdrRefinePrompt({
                            prompt: turn.prompt,
                            recommendation: done.recommendation,
                            consensus: done.consensus,
                            disagreements: done.disagreements,
                            dissenterHighlights: done.dissenterHighlights,
                            trajectorySummaries: done.trajectorySummaries,
                            bracketRounds: done.bracketRounds,
                            minoritySentinel: done.minoritySentinel,
                            telemetry: done.telemetry,
                            chairStrategy: done.chairStrategy,
                          }),
                        );
                        setSelected(null);
                        setRevising(true);
                      }}
                    >
                      <Sparkles className="size-4" aria-hidden /> Refine from distilled findings (PDR)
                    </Button>
                  ) : null}
                  <Button size="sm" variant="outline" onClick={() => onCopy(exportVerdict())}><Copy className="size-4" aria-hidden /> Copy verdict</Button>
                  <Button size="sm" variant="outline" onClick={() => onSendToChat(exportVerdict())}><Send className="size-4" aria-hidden /> Send to chat</Button>
                </> : null}
                {canRun ? <Button size="sm" variant="outline" disabled={Boolean(busy || active || !canSynthesize)}
                  onClick={() => onChair(turn.id, verdict?.chairModel ?? config.chairModel, config.chairStrategy)}>{verdict ? "Re-run chair" : "Run chair"}</Button> : null}
              </div>
            </div>
            {done?.minoritySentinel ? <MinoritySentinelIndicator sentinel={done.minoritySentinel} /> : null}
            {done ? <>
              <Findings verdict={done} />
              {done.bracketRounds?.length ? <RtvBracketProvenance rounds={done.bracketRounds} config={config} modelLabel={modelLabel} /> : null}
              <CouncilScorecard turn={turn} config={config} verdict={done} modelLabel={modelLabel} />
            </> : null}
          </section>
          {!working || !pending ? <DelegateResponses key={turn.id} turn={turn} modelLabel={modelLabel} /> : null}
        </>
      ) : null}
      {canRun && (revising || !latest) ? (
        <RevisionComposer
          key={`${latest?.id ?? session.id}:${pdrSeedPrompt ? "pdr" : "base"}`}
          latest={latest}
          initialPrompt={unsubmittedPrompt}
          seedPrompt={pdrSeedPrompt}
          busy={Boolean(busy || active)}
          onCancel={() => { setPdrSeedPrompt(undefined); setRevising(false); }}
          onSubmit={async (prompt) => {
            if (await onNext(prompt)) {
              setSelected(null);
              setPdrSeedPrompt(undefined);
              setRevising(false);
            }
          }}
        />
      ) : null}
      <CouncilTrajectory turns={session.turns} config={sessionConfig} modelLabel={modelLabel} />
    </PageShell>
  );
}
