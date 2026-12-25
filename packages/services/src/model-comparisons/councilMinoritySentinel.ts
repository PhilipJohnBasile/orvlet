// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Calibrated Minority Sentinel Debate-Fingerprint Advisory Scorer (arXiv:2606.29270).
// Pure, offline, <1ms deterministic TypeScript GBDT + calibrated logistic scoring.
// Strictly advisory (`advisoryOnly: true`) — never overrides the Chair verdict or user.
import {
  councilMinoritySentinelSchema,
  type CouncilDebateFingerprint,
  type CouncilMinoritySentinel,
  type CouncilTrajectorySummary,
} from "@orvlet/shared/model-comparisons";
import { modelFamilyOf } from "./councilKish.js";

const CONCRETE_EVIDENCE_PATTERNS: readonly RegExp[] = [
  /`[^`\n]{2,120}`/gu,
  /\b(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?)?\b/gu,
  /\bhttps?:\/\/[^\s)>"']{6,200}/gu,
  /\b(?:arXiv:\d{4}\.\d{4,5}|RFC\s*\d{3,5}|CVE-\d{4}-\d{4,7}|#\d{1,7}|line\s+\d+)\b/giu,
  /\b\d+(?:\.\d+)?\s*(?:%|ms|s|sec|us|µs|ns|KB|MB|GB|MiB|GiB|tok\/s|req\/s|rps|x|×)\b/gu,
];

const HEDGING_REGEX =
  /\b(?:maybe|perhaps|possibly|might|could\s+be|unclear|not\s+sure|seems?|probably|arguably|roughly|approximately|guess|speculat(?:e|ive)|presumably|hopefully|generally|overall\s+looks\s+fine|probably\s+fine)\b/giu;

const SELF_CORRECTION_REGEX =
  /\b(?:however|counterexample|fails?\s+when|edge\s+case|assumption\s+fails|contradicts?|off-by-one|race\s+condition|deadlock|instead\s+of|repro(?:duce|duced)?|verified\s+by|disproves?|on\s+closer\s+inspection|actually\s+breaks|regression|violates?|falsif(?:y|ies|ied))\b/giu;

const POSITIVE_STANCE_REGEX =
  /\b(?:approve|proceed|ship|accept|safe\s+to\s+deploy|looks\s+good|ready\s+to\s+merge|recommend\s+adopting|sound)\b/giu;
const NEGATIVE_STANCE_REGEX =
  /\b(?:reject|block|do\s+not\s+ship|unsafe|broken|bug|vulnerability|regression|fails?|cannot\s+pass|hold\s+off|must\s+fix)\b/giu;

function countMatches(text: string, regex: RegExp): number {
  regex.lastIndex = 0;
  let count = 0;
  for (const _match of text.matchAll(regex)) {
    count += 1;
  }
  return count;
}

function wordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/u).length : 0;
}

function concreteAnchorCount(text: string, summary?: CouncilTrajectorySummary): number {
  let hits = 0;
  for (const pattern of CONCRETE_EVIDENCE_PATTERNS) {
    hits += countMatches(text, pattern);
  }
  return Math.max(hits, summary?.evidenceRefs.length ?? 0);
}

function specificityScore(text: string, summary?: CouncilTrajectorySummary): number {
  const words = Math.max(15, wordCount(text));
  const anchors = concreteAnchorCount(text, summary);
  const hedges = countMatches(text, HEDGING_REGEX);
  const anchorRate = (anchors / words) * 100;
  const hedgeRate = (hedges / words) * 100;
  return (anchorRate + 0.25) / (1 + 0.65 * hedgeRate);
}

function evidenceDensity(text: string, summary?: CouncilTrajectorySummary): number {
  const words = Math.max(15, wordCount(text));
  const anchors = concreteAnchorCount(text, summary);
  const ratePer100 = (anchors / words) * 100;
  return 1 - Math.exp(-ratePer100 / 4);
}

function selfCorrectionDensity(text: string): number {
  const words = Math.max(15, wordCount(text));
  const hits = countMatches(text, SELF_CORRECTION_REGEX);
  const ratePer100 = (hits / words) * 100;
  return 1 - Math.exp(-ratePer100 / 2.2);
}

function stanceBucket(text: string, overallScore?: number): "positive" | "neutral" | "negative" {
  const pos = countMatches(text, POSITIVE_STANCE_REGEX);
  const neg = countMatches(text, NEGATIVE_STANCE_REGEX);
  if (neg > pos) return "negative";
  if (pos > neg) return "positive";
  if (typeof overallScore === "number") {
    if (overallScore >= 7.5) return "positive";
    if (overallScore <= 5.5) return "negative";
  }
  return "neutral";
}

function normalizedEntropy(labels: readonly string[]): number {
  if (labels.length <= 1) return 0;
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  if (counts.size <= 1) return 0;
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / labels.length;
    entropy -= p * Math.log2(p);
  }
  return Math.max(0, Math.min(1, entropy / Math.log2(Math.min(3, labels.length))));
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

/**
 * Compact, transparent 4-tree Gradient Boosted Decision Tree (GBDT) over the 5-feature
 * debate fingerprint (arXiv:2606.29270), returning calibrated log-odds before logistic mapping.
 */
function evaluateFingerprintGbdtLogOdds(fp: CouncilDebateFingerprint): number {
  // Base prior slightly favors majority unless concrete minority evidence + majority homogeneity outweigh it.
  let score = -0.55;

  // Tree 1: Specificity advantage paired with majority homogeneity (correlated low-detail majority).
  if (fp.minoritySpecificityRatio >= 1.65) {
    score += fp.majorityHomogeneity >= 0.55 ? 1.35 : 0.65;
  } else if (fp.minoritySpecificityRatio >= 1.15) {
    score += fp.majorityHomogeneity >= 0.65 ? 0.55 : 0.05;
  } else {
    score += fp.minoritySpecificityRatio < 0.75 ? -0.95 : -0.35;
  }

  // Tree 2: Concrete dissenter evidence anchors + self-correction/falsification signals.
  if (fp.dissenterEvidenceDensity >= 0.45) {
    score += fp.selfCorrectionSignals >= 0.3 ? 1.15 : 0.65;
  } else if (fp.dissenterEvidenceDensity >= 0.25) {
    score += fp.selfCorrectionSignals >= 0.4 ? 0.45 : -0.15;
  } else {
    score += -0.85;
  }

  // Tree 3: Majority homogeneity discount (near-duplicate or single-family majority echo chamber).
  if (fp.majorityHomogeneity >= 0.72) {
    score += fp.dissenterEvidenceDensity >= 0.35 ? 0.85 : 0.2;
  } else if (fp.majorityHomogeneity <= 0.35) {
    score += -0.55;
  }

  // Tree 4: Verdict entropy interaction (genuine split with concrete minority vs diffuse noise).
  if (fp.verdictEntropy >= 0.4) {
    score += fp.minoritySpecificityRatio >= 1.4 && fp.dissenterEvidenceDensity >= 0.4 ? 0.4 : -0.1;
  } else {
    score += -0.25;
  }

  return score;
}

export interface MinoritySentinelSeatInput {
  seatId: string;
  modelId: string;
  text: string;
  nonVoting?: boolean;
  overallScore?: number;
  summary?: CouncilTrajectorySummary;
}

export interface ScoreMinoritySentinelInput {
  seats: readonly MinoritySentinelSeatInput[];
  pairwiseCorrelationMatrix: readonly (readonly number[])[];
  disagreements?: readonly string[];
  dissenterHighlights?: readonly string[];
}

/**
 * Extracts a deterministic debate fingerprint and computes a calibrated advisory Minority Sentinel
 * assessment (status, bounded overrideConfidence, rationaleFactors, advisoryOnly: true).
 */
export function scoreMinoritySentinel(input: ScoreMinoritySentinelInput): CouncilMinoritySentinel {
  const { seats, pairwiseCorrelationMatrix, disagreements, dissenterHighlights } = input;
  const n = seats.length;

  const zeroFingerprint: CouncilDebateFingerprint = {
    verdictEntropy: 0,
    minoritySpecificityRatio: 1,
    majorityHomogeneity: 0,
    dissenterEvidenceDensity: 0,
    selfCorrectionSignals: 0,
  };

  if (n < 2) {
    return councilMinoritySentinelSchema.parse({
      status: "aligned",
      overrideConfidence: 0.05,
      rationaleFactors: ["Fewer than two completed seats; no minority divergence detected."],
      advisoryOnly: true,
      fingerprint: zeroFingerprint,
    });
  }

  // Compute each seat's mean correlation to peers and stance bucket.
  const meanSimToPeers = seats.map((_, i) => {
    let sum = 0;
    for (let j = 0; j < n; j += 1) {
      if (i === j) continue;
      sum += pairwiseCorrelationMatrix[i]?.[j] ?? 0;
    }
    return sum / (n - 1);
  });
  const stances = seats.map((seat) => stanceBucket(seat.text, seat.overallScore));
  const verdictEntropy = Number(normalizedEntropy(stances).toFixed(4));

  // Identify candidate minority seat(s):
  // 1) Explicit non-voting dissenter seat(s), or
  // 2) Seat with minority stance or lowest similarity to peers when N >= 3.
  const explicitDissenterIndexes = seats
    .map((seat, index) => (seat.nonVoting ? index : -1))
    .filter((index) => index >= 0);

  let minorityIndexes: number[] = [];
  if (explicitDissenterIndexes.length > 0 && explicitDissenterIndexes.length < n) {
    minorityIndexes = explicitDissenterIndexes;
  } else {
    const stanceCounts = new Map<string, number>();
    for (const stance of stances) stanceCounts.set(stance, (stanceCounts.get(stance) ?? 0) + 1);
    const minorityStance = [...stanceCounts.entries()]
      .filter(([, count]) => count < n / 2)
      .sort((a, b) => a[1] - b[1])[0]?.[0];
    if (minorityStance) {
      minorityIndexes = stances
        .map((stance, index) => (stance === minorityStance ? index : -1))
        .filter((index) => index >= 0);
    } else {
      // Pick the most outlier seat by peer correlation.
      let outlier = 0;
      for (let index = 1; index < n; index += 1) {
        if (meanSimToPeers[index]! < meanSimToPeers[outlier]!) outlier = index;
      }
      minorityIndexes = [outlier];
    }
  }

  const minoritySet = new Set(minorityIndexes);
  const majorityIndexes = seats.map((_, index) => index).filter((index) => !minoritySet.has(index));
  if (majorityIndexes.length === 0) {
    return councilMinoritySentinelSchema.parse({
      status: "aligned",
      overrideConfidence: 0.05,
      rationaleFactors: ["Panel seats are broadly aligned with no distinct minority partition."],
      advisoryOnly: true,
      fingerprint: zeroFingerprint,
    });
  }

  // Measure whether genuine divergence exists between minority and majority.
  let crossSimSum = 0;
  let crossSimCount = 0;
  for (const m of minorityIndexes) {
    for (const maj of majorityIndexes) {
      crossSimSum += pairwiseCorrelationMatrix[m]?.[maj] ?? 0;
      crossSimCount += 1;
    }
  }
  const crossSim = crossSimCount > 0 ? crossSimSum / crossSimCount : 1;

  const majScores = majorityIndexes
    .map((index) => seats[index]!.overallScore)
    .filter((value): value is number => typeof value === "number");
  const minScores = minorityIndexes
    .map((index) => seats[index]!.overallScore)
    .filter((value): value is number => typeof value === "number");
  const scoreGap =
    majScores.length > 0 && minScores.length > 0
      ? Math.abs(
          majScores.reduce((a, b) => a + b, 0) / majScores.length -
            minScores.reduce((a, b) => a + b, 0) / minScores.length,
        )
      : 0;

  const stanceOpposed = minorityIndexes.some((m) =>
    majorityIndexes.some((maj) => stances[m] !== stances[maj]),
  );
  const hasReportedDisagreement =
    (disagreements?.length ?? 0) > 0 || (dissenterHighlights?.length ?? 0) > 0;

  // Majority internal homogeneity: pairwise correlation + model-family concentration.
  let majPairSum = 0;
  let majPairCount = 0;
  for (let a = 0; a < majorityIndexes.length; a += 1) {
    for (let b = a + 1; b < majorityIndexes.length; b += 1) {
      majPairSum += Math.max(0, pairwiseCorrelationMatrix[majorityIndexes[a]!]?.[majorityIndexes[b]!] ?? 0);
      majPairCount += 1;
    }
  }
  const majMeanCorr = majPairCount > 0 ? majPairSum / majPairCount : crossSim;
  const majFamilies = new Set(majorityIndexes.map((index) => modelFamilyOf(seats[index]!.modelId)));
  const familyConcentration =
    majorityIndexes.length > 1
      ? 1 - (majFamilies.size - 1) / (majorityIndexes.length - 1)
      : 0;
  const majorityHomogeneity = Number(
    Math.max(0, Math.min(1, 0.65 * Math.max(0, majMeanCorr) + 0.35 * familyConcentration)).toFixed(4),
  );

  const minSpecificity =
    minorityIndexes.reduce(
      (sum, index) => sum + specificityScore(seats[index]!.text, seats[index]!.summary),
      0,
    ) / minorityIndexes.length;
  const majSpecificity =
    majorityIndexes.reduce(
      (sum, index) => sum + specificityScore(seats[index]!.text, seats[index]!.summary),
      0,
    ) / majorityIndexes.length;
  const minoritySpecificityRatio = Number(
    Math.min(8, minSpecificity / Math.max(0.15, majSpecificity)).toFixed(3),
  );

  const dissenterEvidenceDensity = Number(
    (
      minorityIndexes.reduce(
        (sum, index) => sum + evidenceDensity(seats[index]!.text, seats[index]!.summary),
        0,
      ) / minorityIndexes.length
    ).toFixed(4),
  );
  const selfCorrectionSignals = Number(
    (
      minorityIndexes.reduce((sum, index) => sum + selfCorrectionDensity(seats[index]!.text), 0) /
      minorityIndexes.length
    ).toFixed(4),
  );

  const fingerprint: CouncilDebateFingerprint = {
    verdictEntropy,
    minoritySpecificityRatio,
    majorityHomogeneity,
    dissenterEvidenceDensity,
    selfCorrectionSignals,
  };

  const materialDissent =
    stanceOpposed ||
    scoreGap >= 1.5 ||
    crossSim < 0.45 ||
    (explicitDissenterIndexes.length > 0 && hasReportedDisagreement);

  if (!materialDissent) {
    return councilMinoritySentinelSchema.parse({
      status: "aligned",
      overrideConfidence: Number(Math.min(0.15, sigmoid(evaluateFingerprintGbdtLogOdds(fingerprint)) * 0.25).toFixed(3)),
      rationaleFactors: ["Panel seats are broadly aligned with no material minority dissent."],
      advisoryOnly: true,
      fingerprint,
    });
  }

  const rawProbability = sigmoid(evaluateFingerprintGbdtLogOdds(fingerprint));
  // Strictly bounded below 1.0 to avoid fabricated certainty.
  const overrideConfidence = Number(Math.max(0.03, Math.min(0.95, rawProbability)).toFixed(3));
  const status: CouncilMinoritySentinel["status"] =
    overrideConfidence >= 0.58 ? "inspect-minority" : "majority-supported";

  const rationaleFactors: string[] = [];
  if (majorityHomogeneity >= 0.6) {
    rationaleFactors.push(
      `Majority seats show high homogeneity (${majorityHomogeneity.toFixed(2)}), reducing independent confirmation.`,
    );
  } else {
    rationaleFactors.push(
      `Majority seats show diverse reasoning (homogeneity ${majorityHomogeneity.toFixed(2)}).`,
    );
  }
  if (minoritySpecificityRatio >= 1.4) {
    rationaleFactors.push(
      `Minority response carries ${minoritySpecificityRatio.toFixed(2)}x higher concrete evidence specificity than the majority.`,
    );
  } else if (minoritySpecificityRatio < 0.85) {
    rationaleFactors.push(
      `Minority response is less specific (${minoritySpecificityRatio.toFixed(2)}x) than the majority.`,
    );
  }
  if (dissenterEvidenceDensity >= 0.4) {
    rationaleFactors.push(
      `Minority cites concrete code, path, or numeric evidence anchors (density ${dissenterEvidenceDensity.toFixed(2)}).`,
    );
  } else {
    rationaleFactors.push(
      `Minority provides limited concrete evidence anchors (density ${dissenterEvidenceDensity.toFixed(2)}).`,
    );
  }
  if (selfCorrectionSignals >= 0.3) {
    rationaleFactors.push(
      `Minority includes explicit counterexample or edge-case verification cues (${selfCorrectionSignals.toFixed(2)}).`,
    );
  }

  return councilMinoritySentinelSchema.parse({
    status,
    overrideConfidence,
    rationaleFactors: rationaleFactors.slice(0, 6),
    advisoryOnly: true,
    minoritySeatIds: minorityIndexes.map((index) => seats[index]!.seatId),
    fingerprint,
  });
}
