// Automatic model routing by task difficulty (specs/auto-model-routing-row2565.md, row 2565): a
// per-task routing mode that picks one of the user's configured models for each request and an
// effort tier (Standard, High, Max) that sets the reasoning level when the model declares levels.
// Pure: no file system, network, clock or randomness.
import { z } from "zod";
import { hybridRoutingEvidenceSchema } from "./hybrid-routing.js";

export const AUTO_ROUTING_TIERS = ["standard", "high", "max"] as const;
export type AutoRoutingTier = (typeof AUTO_ROUTING_TIERS)[number];

export const AUTO_ROUTING_DIFFICULTIES = ["simple", "moderate", "hard"] as const;
export type AutoRoutingDifficulty = (typeof AUTO_ROUTING_DIFFICULTIES)[number];

export const autoRoutingSchema = z
  .object({
    /** How much of the model's capacity the tier is willing to spend. */
    tier: z.enum(AUTO_ROUTING_TIERS),
  })
  .strict();
export type AutoRouting = z.infer<typeof autoRoutingSchema>;

/** Reasoning levels from least to most effort; a model may declare a subset. */
const REASONING_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface AutoRoutingCandidate {
  providerId: string;
  modelId: string;
  /** Billions of parameters read from the model id; candidates without it are not routed. */
  parametersB: number | null;
  contextWindow?: number;
  /** The reasoning levels this model declares, in any order. */
  reasoningLevels?: readonly string[];
}

export interface AutoRoutingModelRef {
  providerId: string;
  modelId: string;
}

export const autoRoutingDecisionSchema = z
  .object({
    hybrid: hybridRoutingEvidenceSchema.optional(),
    tier: z.enum(AUTO_ROUTING_TIERS),
    difficulty: z.enum(AUTO_ROUTING_DIFFICULTIES),
    model: z.object({ providerId: z.string().min(1).max(200), modelId: z.string().min(1).max(400) }).strict(),
    /** The reasoning level sent with the request; absent when the model declares none. */
    reasoningLevel: z.string().min(1).max(40).optional(),
    /** One sentence for the Request inspector. */
    reason: z.string().min(1).max(500),
    /** The signals that set the difficulty, at most four. */
    signals: z.array(z.string().min(1).max(120)).max(4),
    /** How many configured models the router ranked. */
    candidates: z.number().int().min(2),
  })
  .strict();
export type AutoRoutingDecision = z.infer<typeof autoRoutingDecisionSchema>;

/** Billions of parameters a model id states (`Qwen3-8B`, `Qwen3-1.7B`, `Llama-3.1-70B-Instruct`). */
export function modelParameterCount(modelId: string): number | null {
  const match = /(?:^|[^A-Za-z0-9.])(\d+(?:\.\d+)?)\s*[bB](?![A-Za-z0-9])/u.exec(modelId);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 && value <= 1_000 ? value : null;
}

export interface AutoRoutingDifficultyInput {
  prompt: string;
  planMode?: boolean;
  attachmentCount?: number;
  /** Tool names the turn offers; many tools is a sign of a broad task. */
  toolCount?: number;
}

export interface AutoRoutingDifficultyResult {
  difficulty: AutoRoutingDifficulty;
  signals: string[];
}

const HARD_WORDS =
  /\b(refactor|architect|architecture|migrat|concurren|race condition|deadlock|performance|optimi[sz]|security|vulnerab|prove|formal|redesign|rewrite|distributed|scheduler|compiler|ledger|reconcil)/iu;
const MODERATE_WORDS = /\b(test|fix|debug|implement|feature|api|database|schema|review|explain why|investigate)\b/iu;

/** Reads the request itself; deterministic for the same text and mode. */
export function classifyAutoRoutingDifficulty(input: AutoRoutingDifficultyInput): AutoRoutingDifficultyResult {
  const prompt = input.prompt;
  const signals: string[] = [];
  let score = 0;
  const lines = prompt.split("\n").length;
  const fences = (prompt.match(/```/gu) ?? []).length;
  if (prompt.length >= 600 || lines >= 12) {
    score += 1;
    signals.push(prompt.length >= 600 ? `${prompt.length} characters` : `${lines} lines`);
  }
  if (fences >= 2) {
    score += 1;
    signals.push(`${Math.floor(fences / 2)} code blocks`);
  }
  if (HARD_WORDS.test(prompt)) {
    score += 1;
    signals.push("needs design or deep analysis");
  } else if (MODERATE_WORDS.test(prompt)) {
    score += 1;
    signals.push("a focused change");
  }
  if (input.planMode === true) {
    score += 1;
    signals.push("plan mode");
  }
  if ((input.attachmentCount ?? 0) >= 3) {
    score += 1;
    signals.push(`${input.attachmentCount} attachments`);
  }
  if ((input.toolCount ?? 0) >= 20) {
    score += 1;
    signals.push("many tools offered");
  }
  const difficulty: AutoRoutingDifficulty = score >= 3 ? "hard" : score >= 1 ? "moderate" : "simple";
  return { difficulty, signals: signals.slice(0, 4) };
}

function reasoningRank(level: string): number {
  const index = REASONING_ORDER.indexOf(level as (typeof REASONING_ORDER)[number]);
  return index === -1 ? REASONING_ORDER.length : index;
}

/** The level the tier asks for from the levels this model declares. */
export function autoRoutingReasoningLevel(levels: readonly string[] | undefined, tier: AutoRoutingTier): string | undefined {
  if (!levels || levels.length === 0) return undefined;
  const ordered = [...new Set(levels)].sort((left, right) => reasoningRank(left) - reasoningRank(right));
  if (ordered.length === 1) return ordered[0];
  // Standard spends the least, Max the most; High takes the second-highest level, which is the
  // middle when the model declares three.
  const index =
    tier === "standard" ? 0 : tier === "max" ? ordered.length - 1 : ordered.length >= 3 ? ordered.length - 2 : ordered.length - 1;
  return ordered[index];
}

/** Which ranked position a difficulty and tier ask for, given how many models can be ranked. */
export function autoRoutingPosition(difficulty: AutoRoutingDifficulty, tier: AutoRoutingTier, count: number): number {
  const last = count - 1;
  const middle = Math.floor(last / 2);
  if (tier === "max") return last;
  if (tier === "high") return difficulty === "simple" ? middle : last;
  return difficulty === "simple" ? 0 : difficulty === "moderate" ? middle : last;
}

export const AUTO_ROUTING_MIN_CANDIDATES = 2;

/**
 * Picks the model for this request among the configured ones: candidates are ranked by the size
 * their id states, ties go to the larger context window. Never returns a model that was not in the
 * list; a problem means the caller keeps the session's model.
 */
export function routeAutoModel(input: {
  candidates: readonly AutoRoutingCandidate[];
  tier: AutoRoutingTier;
  difficulty: AutoRoutingDifficulty;
  signals?: readonly string[];
  current?: AutoRoutingModelRef;
}): AutoRoutingDecision | { problem: string } {
  const seen = new Set<string>();
  const ranked = input.candidates
    .filter((candidate) => candidate.parametersB !== null && candidate.parametersB > 0)
    .filter((candidate) => {
      const key = `${candidate.providerId}\u0000${candidate.modelId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (left, right) =>
        (left.parametersB ?? 0) - (right.parametersB ?? 0) ||
        (left.contextWindow ?? 0) - (right.contextWindow ?? 0) ||
        left.modelId.localeCompare(right.modelId),
    );
  if (ranked.length < AUTO_ROUTING_MIN_CANDIDATES) {
    return { problem: "Automatic routing needs at least two configured models whose ids state their size (for example Qwen3-8B and Qwen3-1.7B)." };
  }
  const position = autoRoutingPosition(input.difficulty, input.tier, ranked.length);
  const chosen = ranked[position] ?? ranked[ranked.length - 1]!;
  const reasoningLevel = autoRoutingReasoningLevel(chosen.reasoningLevels, input.tier);
  const signals = [...(input.signals ?? [])];
  const effort = reasoningLevel
    ? `${input.tier} effort, reasoning ${reasoningLevel}`
    : `${input.tier} effort (the model declares no reasoning levels)`;
  return {
    tier: input.tier,
    difficulty: input.difficulty,
    model: { providerId: chosen.providerId, modelId: chosen.modelId },
    ...(reasoningLevel ? { reasoningLevel } : {}),
    reason: `${input.difficulty[0]!.toUpperCase()}${input.difficulty.slice(1)} request${signals.length ? ` (${signals.join(", ")})` : ""}: ${chosen.modelId} of ${ranked.length} sized models; ${effort}.`,
    signals: signals.slice(0, 4),
    candidates: ranked.length,
  };
}

/** Whether a decision names the same model and reasoning level as the current selection. */
export function sameAutoRoutedModel(
  decision: Pick<AutoRoutingDecision, "model" | "reasoningLevel">,
  current: { providerId: string; modelId: string; reasoningLevel?: string } | undefined,
): boolean {
  return (
    current !== undefined &&
    current.providerId === decision.model.providerId &&
    current.modelId === decision.model.modelId &&
    (current.reasoningLevel ?? undefined) === (decision.reasoningLevel ?? undefined)
  );
}

/** One line for the task timeline and the Request inspector. */
export function describeAutoRoutingDecision(decision: AutoRoutingDecision): string {
  return `Auto route: ${decision.model.providerId}/${decision.model.modelId} · ${decision.tier} · ${decision.difficulty}. ${decision.reason}`;
}
