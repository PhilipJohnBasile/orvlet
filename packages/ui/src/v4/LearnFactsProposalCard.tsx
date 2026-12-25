/**
 * Learn facts from a chat (row 1639, specs/learned-facts-row-1639.md, "Learning from a document, a
 * selected page or a chat"): a model's `orvlet-learn-facts` block renders as this card. Each fact is
 * learned only when the user clicks Learn this fact for that exact text; the request is the Train card's
 * own `learnFact`, so Main's checks and single-writer bank apply unchanged.
 */
import { useEffect, useMemo, useState } from "react";
import { Loader2Icon } from "lucide-react";
import {
  describeLearnedFactRejection,
  type LearnedFactInput,
  type LearnedFactsProposal,
  type OrvletEngineModel,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";

type FactState =
  | { kind: "idle" }
  | { kind: "learning" }
  | { kind: "dismissed" }
  | { kind: "done"; learned: boolean; message: string }
  | { kind: "error"; message: string };

function sameFact(left: { statement: string; question: string; answer: string }, right: LearnedFactInput): boolean {
  return left.statement === right.statement && left.question === right.question && left.answer === right.answer;
}

export function LearnFactsProposalCard({ proposal }: { proposal: LearnedFactsProposal }) {
  const platform = useOptionalPlatform();
  const services = useOptionalServices();
  const trainAndExport = platform?.trainAndExport;
  const [models, setModels] = useState<readonly OrvletEngineModel[] | null>(null);
  const [model, setModel] = useState(proposal.model ?? "");
  const [states, setStates] = useState<FactState[]>(() => proposal.facts.map(() => ({ kind: "idle" })));
  const learningAny = states.some((state) => state.kind === "learning");

  useEffect(() => {
    const list = services?.providerSettingsService?.listOrvletEngineModels;
    if (!trainAndExport || !list) return;
    let cancelled = false;
    void list(false).then(
      (listed) => {
        if (cancelled) return;
        setModels(listed);
      },
      () => {
        if (!cancelled) setModels([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [services, trainAndExport]);

  const candidates = useMemo(
    () => (models ?? []).filter((item) => item.kind === "chat" && item.format === "mlx").sort((a, b) => a.id.localeCompare(b.id)),
    [models],
  );
  // A proposed model that is not an MLX chat model in the Library is not preselected.
  useEffect(() => {
    if (models && model && !candidates.some((item) => item.id === model)) setModel("");
  }, [candidates, model, models]);

  const setState = (index: number, next: FactState) =>
    setStates((current) => current.map((state, position) => (position === index ? next : state)));

  const learn = async (index: number, fact: LearnedFactInput) => {
    if (!trainAndExport || !model) return;
    setState(index, { kind: "learning" });
    try {
      const result = await trainAndExport({ op: "learnFact", model, fact });
      if (!result.ok) throw new Error(result.error ?? "The request failed.");
      const view = result.learnedFacts;
      const learned = Boolean(view?.facts.some((item) => sameFact(item, fact)));
      const rejected = view?.rejected.at(-1);
      const message =
        view?.lastOutcome ??
        (learned
          ? "Learned. The model now serves this fact."
          : rejected
            ? describeLearnedFactRejection(rejected.reasons, rejected.probesChanged)
            : "The fact was not learned.");
      setState(index, { kind: "done", learned, message });
    } catch (error) {
      setState(index, { kind: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <div className="my-4 space-y-3 rounded-lg border border-border bg-card px-4 py-3" data-testid="learn-facts-proposal">
      <div className="space-y-1">
        <div className="text-ui-sm font-medium text-foreground">Learn facts{proposal.source ? ` from ${proposal.source}` : ""}</div>
        <p className="text-ui-xs leading-5 text-foreground-subtle">
          Nothing is learned until you choose Learn this fact. Each fact trains a small adapter that is kept only when its three check questions are
          answered and neighbouring questions keep the model&apos;s original answers. You can remove it later in Train → Learned facts.
        </p>
      </div>
      {!trainAndExport ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="learn-facts-unavailable">
          Learning facts runs only in the Orvlet desktop app on a Mac.
        </p>
      ) : (
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Model
          <Select value={model} onValueChange={setModel} disabled={learningAny}>
            <SelectTrigger aria-label="Model to learn the facts into" className="w-full max-w-lg" data-testid="learn-facts-model">
              <SelectValue placeholder={models === null ? "Reading the Library…" : candidates.length === 0 ? "No MLX model in the Library" : "Choose an MLX model"} />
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
      )}
      <ol className="space-y-2">
        {proposal.facts.map((fact, index) => {
          const state = states[index] ?? { kind: "idle" };
          if (state.kind === "dismissed") return null;
          return (
            <li key={`${fact.statement}\u0000${fact.question}`} className="space-y-1 rounded-md border border-border px-3 py-2" data-testid="learn-facts-item">
              <div className="text-ui-sm text-foreground">{fact.statement}</div>
              <div className="text-ui-xs text-foreground-subtle">
                {fact.question} → {fact.answer}
              </div>
              <ul className="list-disc pl-5 text-ui-xs text-foreground-subtle">
                {fact.checkQuestions.map((question) => (
                  <li key={question}>Check: {question}</li>
                ))}
              </ul>
              {state.kind === "done" || state.kind === "error" ? (
                <p
                  role={state.kind === "error" ? "alert" : "status"}
                  className={state.kind === "error" ? "text-ui-sm text-destructive" : "text-ui-sm text-foreground"}
                  data-testid="learn-facts-outcome"
                  data-learned={state.kind === "done" && state.learned ? "true" : "false"}
                >
                  {state.message}
                </p>
              ) : null}
              {trainAndExport && state.kind !== "done" ? (
                <div className="flex gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    disabled={!model || learningAny}
                    data-testid="learn-facts-learn"
                    onClick={() => void learn(index, fact)}
                  >
                    {state.kind === "learning" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
                    {state.kind === "learning" ? "Learning…" : "Learn this fact"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={state.kind === "learning"}
                    data-testid="learn-facts-dismiss"
                    onClick={() => setState(index, { kind: "dismissed" })}
                  >
                    Dismiss
                  </Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
