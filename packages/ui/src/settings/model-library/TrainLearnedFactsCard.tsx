/**
 * Train → Learned facts (row 1639, specs/learned-facts-row-1639.md): the user approves one fact's exact
 * text and three check questions; Orvlet trains a small adapter for it, keeps it only when the check
 * questions are answered and every neighbouring question keeps the base model's answer, and serves all
 * kept facts as one adapter. Each fact can be removed on its own. The base weights are never changed.
 */
import { useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import {
  isTrainingJobActive,
  learnedFactInputSchema,
  type LearnedFactsView,
  type OrvletEngineModel,
  type TrainingStateView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { mlxQuantizableModels } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";

const REASON_LABELS: Record<string, string> = {
  "not-recalled": "not recalled",
  "leak-probe-changed": "changed neighbouring answers",
  "leak-answer-spread": "answer spread to other questions",
  "interferes-with-learned-facts": "broke another fact",
  "removal-spill": "removal would not be exact",
  "removal-loses-recall": "removal would break another fact",
};

export function TrainLearnedFactsCard({ models, state, call }: { models: readonly OrvletEngineModel[]; state: TrainingStateView; call: TrainCall }) {
  const candidates = mlxQuantizableModels(models);
  const [model, setModel] = useState("");
  const [view, setView] = useState<LearnedFactsView | null>(null);
  const [statement, setStatement] = useState("");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [checks, setChecks] = useState(["", "", ""]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = state.jobs.some(isTrainingJobActive);

  useEffect(() => {
    if (!model) return;
    let cancelled = false;
    void call({ op: "learnedFactsState", model }).then(
      (result) => {
        if (!cancelled) setView(result.learnedFacts ?? null);
      },
      (loadError: unknown) => {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : String(loadError));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [model, call]);

  const fact = learnedFactInputSchema.safeParse({ statement, question, answer, checkQuestions: checks });
  const canLearn = Boolean(model && fact.success && !busy && !running);

  const run = async (request: Parameters<TrainCall>[0]) => {
    setBusy(true);
    setError(null);
    try {
      const result = await call(request);
      if (result.learnedFacts) setView(result.learnedFacts);
      return result;
    } catch (runError) {
      setError(runError instanceof Error ? runError.message : String(runError));
      return null;
    } finally {
      setBusy(false);
    }
  };
  const learn = async () => {
    if (!fact.success) return;
    const result = await run({ op: "learnFact", model, fact: fact.data });
    if (result?.learnedFacts?.facts.some((item) => item.statement === fact.data.statement)) {
      setStatement("");
      setQuestion("");
      setAnswer("");
      setChecks(["", "", ""]);
    }
  };

  return (
    <SettingsGroupCard>
      <div className="space-y-3 px-4 py-3" data-testid="train-facts">
        <div className="text-ui-sm font-medium text-foreground">Learned facts</div>
        <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
          Teach a local MLX model one fact you approve. Orvlet trains a small adapter for that fact only and keeps it when the model answers your three
          check questions with the answer and every neighbouring question keeps the answer the base model gave. Otherwise the fact is rejected and nothing
          changes. Kept facts are served together as one adapter (load it from Adapters); the model's own weights are never changed, and any fact can be
          removed on its own.
        </p>
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Model
          <Select value={model} onValueChange={(value) => { setModel(value); setView(null); }}>
            <SelectTrigger aria-label="Learned facts model" className="w-full max-w-lg" data-testid="train-facts-model">
              <SelectValue placeholder={candidates.length === 0 ? "No MLX model in the Library" : "Choose an MLX model"} />
            </SelectTrigger>
            <SelectContent>
              {candidates.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        {view ? (
          <div className="space-y-2" data-testid="train-facts-list">
            {view.facts.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No learned facts for this model.</p> : null}
            {view.facts.map((item) => (
              <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2" data-testid="train-fact" data-fact-id={item.id}>
                <div className="min-w-0 text-ui-sm">
                  <div className="text-foreground">{item.statement}</div>
                  <div className="text-ui-xs text-foreground-subtle">
                    {item.question} → {item.answer}
                  </div>
                  {item.probeResults ? (
                    <div className="text-ui-xs text-foreground-subtle" data-testid="train-fact-probes">
                      Neighbouring questions kept: {item.probeResults.keptProbes} of {item.probeResults.probes}
                      {item.probeResults.changedProbes.length > 0 ? ` (changed: ${item.probeResults.changedProbes.join(", ")})` : ""} · Check questions recalled:{" "}
                      {item.probeResults.recalledChecks} of {item.probeResults.checkQuestions}
                    </div>
                  ) : null}
                </div>
                <Button type="button" size="sm" variant="outline" disabled={busy || running} data-testid="train-fact-remove" onClick={() => void run({ op: "removeLearnedFact", model, factId: item.id })}>
                  Remove
                </Button>
              </div>
            ))}
            {view.rejected.length > 0 ? (
              <p className="text-ui-xs text-foreground-subtle" data-testid="train-facts-rejected">
                Rejected: {view.rejected.length} ({view.rejected.map((item) => item.reasons.map((reason) => REASON_LABELS[reason] ?? reason).join(", ")).join("; ")})
              </p>
            ) : null}
            {view.servedAdapterId ? <p className="text-ui-xs text-foreground-subtle">Served as adapter {view.servedAdapterId}.</p> : null}
            {view.lastOutcome ? (
              <p className="text-ui-sm text-foreground" data-testid="train-facts-outcome">
                {view.lastOutcome}
              </p>
            ) : null}
          </div>
        ) : null}
        <div className="grid max-w-2xl gap-2">
          <Input value={statement} aria-label="Fact statement" placeholder="Statement, e.g. Your sister Maren lives in Tromso." onChange={(event) => setStatement(event.target.value)} />
          <Input value={question} aria-label="Fact question" placeholder="Question it answers, e.g. Where does my sister Maren live?" onChange={(event) => setQuestion(event.target.value)} />
          <Input value={answer} aria-label="Fact answer" placeholder="Short answer, e.g. Tromso" className="max-w-xs" onChange={(event) => setAnswer(event.target.value)} />
          {checks.map((value, index) => (
            <Input
              key={index}
              value={value}
              aria-label={`Check question ${index + 1}`}
              placeholder={`Check question ${index + 1}, phrased differently`}
              onChange={(event) => setChecks((current) => current.map((item, position) => (position === index ? event.target.value : item)))}
            />
          ))}
        </div>
        <Button type="button" size="sm" disabled={!canLearn} data-testid="train-facts-learn" onClick={() => void learn()}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
          Learn this fact
        </Button>
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="train-facts-error">
            {error}
          </p>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
