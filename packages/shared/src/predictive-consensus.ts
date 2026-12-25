/**
 * Multi-model consensus for predictive routing (row 1595,
 * specs/predictive-router-and-harness-rows1594-1596.md): several admitted qualified models
 * answer through an injected generator; the winner is chosen by exact-agreement majority with
 * a named evaluator breaking ties. Every candidate's verbatim text and model are kept; a
 * synthesized answer is never presented as one model's output.
 */
import { sameAdaptiveModel, type AdaptiveModelRef } from "./adaptive-routing.js";

function round(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

// ── Consensus (majority, evaluator tie-break; attribution preserved) ──

export interface PredictiveConsensusAnswer {
  model: AdaptiveModelRef;
  text: string;
}

export interface PredictiveConsensusResult {
  winner: AdaptiveModelRef;
  /** The winner's own verbatim text; never a synthesis presented as one model's output. */
  text: string;
  rule: "majority" | "evaluator" | "single";
  evaluator?: AdaptiveModelRef;
  answers: PredictiveConsensusAnswer[];
  agreement: number;
}

/** Normalizes for agreement counting only; the stored texts stay verbatim. */
function agreementKey(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/gu, " ");
}

/**
 * Asks every admitted qualified model through the injected generator, then picks a winner by
 * exact-agreement majority. Without a majority the injected evaluator picks one of the
 * candidates; an evaluator answer naming no candidate falls back to the first answer and the
 * rule still says `evaluator`, with agreement recorded honestly.
 */
export async function runPredictiveConsensus(input: {
  prompt: string;
  models: readonly AdaptiveModelRef[];
  generate: (model: AdaptiveModelRef, prompt: string) => Promise<string>;
  evaluator?: {
    model: AdaptiveModelRef;
    pick: (answers: readonly PredictiveConsensusAnswer[]) => Promise<AdaptiveModelRef>;
  };
}): Promise<PredictiveConsensusResult> {
  if (input.models.length === 0) throw new Error("Consensus needs at least one admitted model.");
  const answers: PredictiveConsensusAnswer[] = [];
  for (const model of input.models) {
    answers.push({ model, text: await input.generate(model, input.prompt) });
  }
  if (answers.length === 1) {
    return {
      winner: answers[0]!.model,
      text: answers[0]!.text,
      rule: "single",
      answers,
      agreement: 1,
    };
  }
  const groups = new Map<string, PredictiveConsensusAnswer[]>();
  for (const answer of answers) {
    const key = agreementKey(answer.text);
    groups.set(key, [...(groups.get(key) ?? []), answer]);
  }
  const largest = [...groups.values()].sort((left, right) => right.length - left.length)[0]!;
  const agreement = largest.length / answers.length;
  if (largest.length > answers.length / 2) {
    return {
      winner: largest[0]!.model,
      text: largest[0]!.text,
      rule: "majority",
      answers,
      agreement: round(agreement),
    };
  }
  if (input.evaluator) {
    const picked = await input.evaluator.pick(answers);
    const winner = answers.find((answer) => sameAdaptiveModel(answer.model, picked)) ?? answers[0]!;
    return {
      winner: winner.model,
      text: winner.text,
      rule: "evaluator",
      evaluator: input.evaluator.model,
      answers,
      agreement: round(agreement),
    };
  }
  return {
    winner: largest[0]!.model,
    text: largest[0]!.text,
    rule: "majority",
    answers,
    agreement: round(agreement),
  };
}
