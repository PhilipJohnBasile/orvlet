// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Kish Effective Sample Size (n_eff) and model family diversity for Council 2.0 (arXiv:2605.29800).
import {
  councilTelemetrySchema,
  type CouncilChairStrategy,
  type CouncilTelemetry,
} from "@orvlet/shared/model-comparisons";

const STOP_WORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had",
  "are", "was", "were", "will", "would", "should", "could", "can", "not",
  "but", "into", "onto", "over", "under", "about", "after", "before", "their",
  "there", "these", "those", "them", "they", "your", "ours", "its", "all",
  "any", "each", "more", "most", "some", "such", "than", "then", "very",
  "also", "just", "only", "when", "where", "which", "while", "what", "who",
  "how", "why", "use", "using", "used", "make", "made", "been", "being",
]);

const KNOWN_FAMILY_PATTERNS: ReadonlyArray<{ family: string; pattern: RegExp }> = [
  { family: "claude", pattern: /(?:^|[-_/.:])claude(?:[-_/.:]|\d|$)/iu },
  { family: "gpt", pattern: /(?:^|[-_/.:])(?:gpt|chatgpt)(?:[-_/.:]|\d|$)/iu },
  { family: "openai-o", pattern: /(?:^|[-_/.:])o[134](?:[-_/.:]|$)/iu },
  { family: "gemini", pattern: /(?:^|[-_/.:])gemini(?:[-_/.:]|\d|$)/iu },
  { family: "gemma", pattern: /(?:^|[-_/.:])gemma(?:[-_/.:]|\d|$)/iu },
  { family: "llama", pattern: /(?:^|[-_/.:])llama(?:[-_/.:]|\d|$)/iu },
  { family: "qwen", pattern: /(?:^|[-_/.:])qwen(?:[-_/.:]|\d|$)/iu },
  { family: "deepseek", pattern: /(?:^|[-_/.:])deepseek(?:[-_/.:]|\d|$)/iu },
  { family: "mistral", pattern: /(?:^|[-_/.:])(?:mistral|mixtral|codestral|ministral|devstral)(?:[-_/.:]|\d|$)/iu },
  { family: "phi", pattern: /(?:^|[-_/.:])phi(?:[-_/.:]|\d|$)/iu },
  { family: "glm", pattern: /(?:^|[-_/.:])glm(?:[-_/.:]|\d|$)/iu },
  { family: "minimax", pattern: /(?:^|[-_/.:])minimax(?:[-_/.:]|\d|$)/iu },
  { family: "kimi", pattern: /(?:^|[-_/.:])kimi(?:[-_/.:]|\d|$)/iu },
  { family: "nemotron", pattern: /(?:^|[-_/.:])nemotron(?:[-_/.:]|\d|$)/iu },
  { family: "command", pattern: /(?:^|[-_/.:])command(?:[-_/.:]|\d|$)/iu },
  { family: "granite", pattern: /(?:^|[-_/.:])granite(?:[-_/.:]|\d|$)/iu },
  { family: "olmo", pattern: /(?:^|[-_/.:])olmo(?:[-_/.:]|\d|$)/iu },
  { family: "grok", pattern: /(?:^|[-_/.:])grok(?:[-_/.:]|\d|$)/iu },
];

/** Extracts the canonical provider/model family identifier for diversity accounting. */
export function modelFamilyOf(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  const slash = trimmed.indexOf("/");
  const provider = slash >= 0 ? trimmed.slice(0, slash) : "";
  const modelPart = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  for (const { family, pattern } of KNOWN_FAMILY_PATTERNS) {
    if (pattern.test(modelPart)) return family;
  }
  const stem = modelPart.split(/[-_.:@]/u).find(Boolean) ?? modelPart;
  return provider ? `${provider}/${stem}` : stem;
}

/** Tokenizes text into normalized content tokens (excluding stop words and 1-char noise). */
export function tokenizeCouncilText(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9_]+/gu) ?? [];
  return matches.filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

function jaccardSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 && right.size === 0) return 1;
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function bigramSet(tokens: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    set.add(`${tokens[index]!}\0${tokens[index + 1]!}`);
  }
  return set;
}

function pearsonCorrelation(left: readonly number[], right: readonly number[]): number | undefined {
  if (left.length < 2 || left.length !== right.length) return undefined;
  const n = left.length;
  const meanL = left.reduce((acc, value) => acc + value, 0) / n;
  const meanR = right.reduce((acc, value) => acc + value, 0) / n;
  let num = 0;
  let denL = 0;
  let denR = 0;
  for (let index = 0; index < n; index += 1) {
    const dl = left[index]! - meanL;
    const dr = right[index]! - meanR;
    num += dl * dr;
    denL += dl * dl;
    denR += dr * dr;
  }
  const denom = Math.sqrt(denL * denR);
  if (denom <= 1e-9) return undefined;
  return Math.max(-1, Math.min(1, num / denom));
}

export interface KishSeatInput {
  seatId: string;
  modelId: string;
  text: string;
  overallScore?: number;
  rubricScores?: ReadonlyArray<{ criterionId: string; score: number }>;
}

export interface ComputeCouncilTelemetryInput {
  seats: readonly KishSeatInput[];
  chairStrategy: CouncilChairStrategy;
  suggestedRtvBracket?: boolean;
}

/**
 * Computes the symmetric pairwise correlation matrix, mean off-diagonal correlation `rhoBar`,
 * Kish effective sample size `n_eff = clamp(N / (1 + (N - 1) * max(0, rhoBar)), 1, N)`,
 * and distinct model family count (arXiv:2605.29800).
 */
export function computeCouncilTelemetry(input: ComputeCouncilTelemetryInput): CouncilTelemetry {
  const { seats, chairStrategy, suggestedRtvBracket } = input;
  const n = seats.length;
  if (n === 0) {
    throw new Error("computeCouncilTelemetry requires at least one seat.");
  }

  const familyDiversityCount = Math.max(1, new Set(seats.map((seat) => modelFamilyOf(seat.modelId))).size);

  if (n === 1) {
    return councilTelemetrySchema.parse({
      seatCount: 1,
      meanPairwiseCorrelation: 0,
      effectiveVotes: 1,
      familyDiversityCount,
      pairwiseCorrelationMatrix: [[1]],
      chairStrategy,
      ...(suggestedRtvBracket !== undefined ? { suggestedRtvBracket } : {}),
    });
  }

  const tokenLists = seats.map((seat) => tokenizeCouncilText(seat.text));
  const unigrams = tokenLists.map((tokens) => new Set(tokens));
  const bigrams = tokenLists.map((tokens) => bigramSet(tokens));
  const rubricMaps = seats.map(
    (seat) => new Map((seat.rubricScores ?? []).map((entry) => [entry.criterionId, entry.score])),
  );

  // Panel-wide overall score spread (only used when seats have distinct scores).
  const validOverallScores = seats
    .map((seat) => seat.overallScore)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const overallMean =
    validOverallScores.length === n
      ? validOverallScores.reduce((acc, value) => acc + value, 0) / n
      : undefined;
  const overallVariance =
    overallMean !== undefined
      ? validOverallScores.reduce((acc, value) => acc + (value - overallMean) ** 2, 0) / n
      : 0;

  const matrix: number[][] = Array.from({ length: n }, () => Array.from({ length: n }, () => 0));
  let offDiagonalSum = 0;
  let offDiagonalCount = 0;

  for (let i = 0; i < n; i += 1) {
    matrix[i]![i] = 1;
    for (let j = i + 1; j < n; j += 1) {
      const uni = jaccardSimilarity(unigrams[i]!, unigrams[j]!);
      const bi =
        bigrams[i]!.size > 0 || bigrams[j]!.size > 0
          ? jaccardSimilarity(bigrams[i]!, bigrams[j]!)
          : uni;
      const lexical = 0.75 * uni + 0.25 * bi;

      // Optional verdict/rubric correlation (never fabricates correlation when text is disjoint or scores are constant).
      let verdictCorr: number | undefined;
      const mapI = rubricMaps[i]!;
      const mapJ = rubricMaps[j]!;
      if (mapI.size >= 2 && mapJ.size >= 2) {
        const sharedKeys = [...mapI.keys()].filter((key) => mapJ.has(key));
        if (sharedKeys.length >= 2) {
          verdictCorr = pearsonCorrelation(
            sharedKeys.map((key) => mapI.get(key)!),
            sharedKeys.map((key) => mapJ.get(key)!),
          );
        }
      }
      if (
        verdictCorr === undefined &&
        overallMean !== undefined &&
        overallVariance > 1e-6 &&
        seats[i]!.overallScore !== undefined &&
        seats[j]!.overallScore !== undefined
      ) {
        const di = seats[i]!.overallScore! - overallMean;
        const dj = seats[j]!.overallScore! - overallMean;
        const diff = Math.abs(seats[i]!.overallScore! - seats[j]!.overallScore!);
        if (di * dj > 0) {
          verdictCorr = Math.max(0, 1 - diff / 9);
        } else if (di * dj < 0) {
          verdictCorr = -Math.min(1, diff / 9);
        } else {
          verdictCorr = 0;
        }
      }

      let pairCorr: number;
      if (lexical >= 0.999) {
        pairCorr = 1;
      } else if (verdictCorr === undefined) {
        pairCorr = lexical;
      } else if (lexical === 0) {
        pairCorr = Math.min(0, 0.25 * verdictCorr);
      } else {
        pairCorr = Math.max(-1, Math.min(1, 0.75 * lexical + 0.25 * verdictCorr));
      }

      const rounded = Number(pairCorr.toFixed(4));
      matrix[i]![j] = rounded;
      matrix[j]![i] = rounded;
      offDiagonalSum += pairCorr;
      offDiagonalCount += 1;
    }
  }

  const meanPairwiseCorrelation = offDiagonalCount > 0 ? offDiagonalSum / offDiagonalCount : 0;
  const rawEffectiveVotes = n / (1 + (n - 1) * Math.max(0, meanPairwiseCorrelation));
  const clampedEffectiveVotes = Math.max(1, Math.min(n, rawEffectiveVotes));

  return councilTelemetrySchema.parse({
    seatCount: n,
    meanPairwiseCorrelation: Number(meanPairwiseCorrelation.toFixed(4)),
    effectiveVotes: Number(clampedEffectiveVotes.toFixed(2)),
    familyDiversityCount,
    pairwiseCorrelationMatrix: matrix,
    chairStrategy,
    ...(suggestedRtvBracket !== undefined ? { suggestedRtvBracket } : {}),
  });
}
