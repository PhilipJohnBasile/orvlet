// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Deterministic structured TrajectorySummary extractor for Council 2.0 (arXiv:2604.16529).
import {
  COUNCIL_TRAJECTORY_HYPOTHESIS_MAX,
  COUNCIL_TRAJECTORY_ITEM_MAX,
  COUNCIL_TRAJECTORY_REF_MAX,
  councilTrajectorySummarySchema,
  type ComparisonAnswer,
  type CouncilTrajectorySummary,
} from "@orvlet/shared/model-comparisons";

const MAX_KEY_CLAIMS = 8;
const MAX_EVIDENCE_REFS = 16;
const MAX_UNRESOLVED_RISKS = 8;

const HYPOTHESIS_PREFIX = /^(?:recommendation|conclusion|summary|verdict|thesis|proposal)\s*:\s*/iu;
const RISK_SIGNAL =
  /\b(?:risk|caveat|unknown|uncertain|assumption|edge\s+case|regression|bottleneck|trade-?off|missing\s+evidence|counterexample|fails?\s+when|vulnerability|race\s+condition|deadlock|overflow|warning|limitation|concern|unresolved|blocker|fragile)\b/iu;
const HEDGING_SIGNAL =
  /\b(?:maybe|perhaps|possibly|might|could\s+be|unclear|not\s+sure|seems?|probably|arguably|roughly|approximately|guess|speculat(?:e|ive)|presumably|hopefully)\b/giu;
const DECISIVE_SIGNAL =
  /\b(?:verified|measured|confirmed|observed|proven|demonstrated|explicitly|guarantees?|fails\s+at|benchmark|profiled|reproduced|deterministic|invariant)\b/giu;

const CODE_REF_REGEX = /`([^`\n]{2,120})`/gu;
const FILE_LINE_REF_REGEX =
  /\b(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?)?\b/gu;
const URL_REF_REGEX = /\bhttps?:\/\/[^\s)>"']{6,200}/gu;
const STANDARD_REF_REGEX = /\b(?:arXiv:\d{4}\.\d{4,5}|RFC\s*\d{3,5}|CVE-\d{4}-\d{4,7}|#\d{1,7}|line\s+\d+)\b/giu;
const METRIC_REF_REGEX =
  /\b\d+(?:\.\d+)?\s*(?:%|ms|s|sec|us|µs|ns|KB|MB|GB|MiB|GiB|tok\/s|req\/s|rps|x|×)\b/gu;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function truncate(text: string, maxLength: number): string {
  const cleaned = text.replace(/\s+/gu, " ").trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

function splitSentencesAndBullets(text: string): string[] {
  const segments: string[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("```") || /^---+$|^===$/u.test(line)) continue;
    const strippedHeading = line.replace(/^#{1,6}\s+/u, "").trim();
    if (!strippedHeading) continue;
    if (/^(?:[-*•]|\d+[.)])\s+/u.test(strippedHeading)) {
      segments.push(strippedHeading.replace(/^(?:[-*•]|\d+[.)])\s+/u, "").trim());
      continue;
    }
    const sentences = strippedHeading
      .split(/(?<=[.!?])\s+(?=[A-Z0-9`"'([])/u)
      .map((item) => item.trim())
      .filter(Boolean);
    segments.push(...sentences);
  }
  return segments;
}

function countMatches(text: string, regex: RegExp): number {
  regex.lastIndex = 0;
  let count = 0;
  for (const _match of text.matchAll(regex)) {
    count += 1;
  }
  return count;
}

function extractEvidenceRefs(text: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const normalized = truncate(candidate, COUNCIL_TRAJECTORY_REF_MAX);
    if (!normalized) return;
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(normalized);
  };
  const patterns: Array<{ regex: RegExp; group: number }> = [
    { regex: FILE_LINE_REF_REGEX, group: 0 },
    { regex: CODE_REF_REGEX, group: 1 },
    { regex: URL_REF_REGEX, group: 0 },
    { regex: STANDARD_REF_REGEX, group: 0 },
    { regex: METRIC_REF_REGEX, group: 0 },
  ];
  for (const { regex, group } of patterns) {
    regex.lastIndex = 0;
    for (const match of text.matchAll(regex)) {
      const value = match[group];
      if (value) add(value);
      if (refs.length >= MAX_EVIDENCE_REFS) return refs;
    }
  }
  return refs;
}

function extractCoreHypothesis(segments: readonly string[], rawText: string): string {
  const explicit = segments.find((segment) => HYPOTHESIS_PREFIX.test(segment));
  if (explicit) {
    return truncate(explicit.replace(HYPOTHESIS_PREFIX, ""), COUNCIL_TRAJECTORY_HYPOTHESIS_MAX);
  }
  const substantive = segments.find((segment) => segment.length >= 24) ?? segments[0] ?? rawText.trim();
  return truncate(substantive || "No core hypothesis extracted.", COUNCIL_TRAJECTORY_HYPOTHESIS_MAX);
}

function extractKeyClaims(segments: readonly string[], coreHypothesis: string): string[] {
  const claims: string[] = [];
  const seen = new Set<string>([coreHypothesis.toLowerCase()]);
  for (const segment of segments) {
    if (segment.length < 12) continue;
    if (RISK_SIGNAL.test(segment)) continue;
    const cleaned = truncate(segment.replace(HYPOTHESIS_PREFIX, ""), COUNCIL_TRAJECTORY_ITEM_MAX);
    const key = cleaned.toLowerCase();
    if (!cleaned || seen.has(key)) continue;
    seen.add(key);
    claims.push(cleaned);
    if (claims.length >= MAX_KEY_CLAIMS) break;
  }
  if (claims.length === 0 && coreHypothesis) {
    claims.push(truncate(coreHypothesis, COUNCIL_TRAJECTORY_ITEM_MAX));
  }
  return claims;
}

function extractUnresolvedRisks(segments: readonly string[]): string[] {
  const risks: string[] = [];
  const seen = new Set<string>();
  for (const segment of segments) {
    if (!RISK_SIGNAL.test(segment)) continue;
    const cleaned = truncate(segment, COUNCIL_TRAJECTORY_ITEM_MAX);
    const key = cleaned.toLowerCase();
    if (!cleaned || seen.has(key)) continue;
    seen.add(key);
    risks.push(cleaned);
    if (risks.length >= MAX_UNRESOLVED_RISKS) break;
  }
  return risks;
}

/**
 * Deterministically distills one delegate response into a Zod-validated `CouncilTrajectorySummary`.
 */
export function extractTrajectorySummary(input: {
  seatId: string;
  modelId: string;
  text: string;
}): CouncilTrajectorySummary {
  const trimmed = input.text.trim();
  const wordCount = trimmed ? trimmed.split(/\s+/u).length : 0;
  const segments = splitSentencesAndBullets(trimmed);
  const coreHypothesis = extractCoreHypothesis(segments, trimmed);
  const keyClaims = extractKeyClaims(segments, coreHypothesis);
  const evidenceRefs = extractEvidenceRefs(trimmed);
  const unresolvedRisks = extractUnresolvedRisks(segments);

  const hedges = countMatches(trimmed, HEDGING_SIGNAL);
  const decisive = countMatches(trimmed, DECISIVE_SIGNAL);
  const perHundredWords = Math.max(1, wordCount / 100);
  const hedgeRate = hedges / perHundredWords;
  const evidenceBoost = Math.min(0.25, evidenceRefs.length * 0.045);
  const decisiveBoost = Math.min(0.15, (decisive / perHundredWords) * 0.06);
  const hedgePenalty = Math.min(0.35, hedgeRate * 0.08);
  const confidence = Number(clamp(0.55 + evidenceBoost + decisiveBoost - hedgePenalty, 0.1, 0.95).toFixed(3));

  return councilTrajectorySummarySchema.parse({
    seatId: input.seatId,
    modelId: input.modelId,
    coreHypothesis,
    keyClaims,
    evidenceRefs,
    unresolvedRisks,
    confidence,
    wordCount,
  });
}

/** Extracts TrajectorySummaries for all completed answers in model-index order. */
export function extractCouncilTrajectorySummaries(
  answers: readonly Pick<ComparisonAnswer, "modelIndex" | "status" | "text">[],
  models: readonly string[],
): CouncilTrajectorySummary[] {
  const summaries: CouncilTrajectorySummary[] = [];
  for (const answer of answers) {
    if (answer.status !== "done") continue;
    const modelId = models[answer.modelIndex];
    if (!modelId) continue;
    summaries.push(
      extractTrajectorySummary({
        seatId: `seat-${answer.modelIndex}`,
        modelId,
        text: answer.text,
      }),
    );
  }
  return summaries;
}
