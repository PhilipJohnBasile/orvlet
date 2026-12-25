/** Verifier-gated rejection-sampling SFT with grounding pairs and flywheel anti-collapse guards (row 2742). */
export interface Verdict {
  score: number;
  passesGate: boolean;
}
export interface SftRecord {
  brief: string;
  target: string;
  score: number;
  source?: "fresh_verified" | "real_anchor" | "seed_replay";
  candidates: { output: string; score: number; passesGate: boolean }[];
}
export interface GroundingPair {
  question: string;
  gold: string;
  distractors: [string, string];
}
export interface FlywheelAnchorRecord {
  brief: string;
  target: string;
  score?: number;
  source?: "real_anchor" | "seed_replay";
}
export interface FlywheelRoundMetrics {
  round?: number;
  passAt1: number;
  passAtK: number;
  k?: number;
}
export interface DiversityCollapseVerdict {
  collapsed: boolean;
  signal: "stop_flywheel_diversity_collapse" | "continue_flywheel";
  k: number;
  deltaPassAt1: number;
  deltaPassAtK: number;
  triggeredAtRound: number | null;
}
export interface FlywheelMixValidation {
  valid: boolean;
  anchorShare: number;
  syntheticShare: number;
  minAnchorShare: number;
  reason: null | "pure_synthetic_recursion" | "anchor_share_below_floor";
}
export interface FlywheelMixResult<TFresh, TAnchor> {
  items: (TFresh | TAnchor)[];
  freshKept: TFresh[];
  anchorKept: TAnchor[];
  freshDroppedCount: number;
  anchorShare: number;
  syntheticShare: number;
  minAnchorShare: number;
}
export interface SftDataset {
  sft: SftRecord[];
  grounding: GroundingPair[];
  dropped: { brief: string; reason: string }[];
  flywheelMix?: {
    freshKeptCount: number;
    anchorKeptCount: number;
    freshDroppedCount: number;
    anchorShare: number;
    syntheticShare: number;
    minAnchorShare: number;
  };
  diversityCollapse?: DiversityCollapseVerdict;
}

export const DEFAULT_FLYWHEEL_MIN_ANCHOR_SHARE = 0.3;

function assertValidAnchorShare(minAnchorShare: number): void {
  if (!Number.isFinite(minAnchorShare) || minAnchorShare <= 0 || minAnchorShare >= 1) {
    throw new RangeError(`minAnchorShare must be a finite fraction in (0, 1); got ${String(minAnchorShare)}.`);
  }
}

/** Validates whether `(freshCount, anchorCount)` meets the anti-collapse real-anchor + replay floor (default 30%). */
export function validateFlywheelAnchorMix(
  counts: { freshCount: number; anchorCount: number },
  minAnchorShare: number = DEFAULT_FLYWHEEL_MIN_ANCHOR_SHARE,
): FlywheelMixValidation {
  assertValidAnchorShare(minAnchorShare);
  const { freshCount, anchorCount } = counts;
  if (!Number.isInteger(freshCount) || freshCount < 0 || !Number.isInteger(anchorCount) || anchorCount < 0) {
    throw new RangeError("freshCount and anchorCount must be non-negative integers.");
  }
  const total = freshCount + anchorCount;
  if (total === 0) {
    return { valid: true, anchorShare: 0, syntheticShare: 0, minAnchorShare, reason: null };
  }
  if (freshCount > 0 && anchorCount === 0) {
    return {
      valid: false,
      anchorShare: 0,
      syntheticShare: 1,
      minAnchorShare,
      reason: "pure_synthetic_recursion",
    };
  }
  const anchorShare = anchorCount / total;
  const syntheticShare = freshCount / total;
  const valid = anchorShare + 1e-12 >= minAnchorShare;
  return {
    valid,
    anchorShare,
    syntheticShare,
    minAnchorShare,
    reason: valid ? null : "anchor_share_below_floor",
  };
}

/**
 * Assembles a flywheel SFT dataset enforcing the anti-collapse `70/30` mix
 * (configurable `minAnchorShare`, default `0.30` real-anchor/replay floor).
 */
export function assembleFlywheelSftMix<TFresh extends { score?: number }, TAnchor>(input: {
  freshVerified: readonly TFresh[];
  realAnchorAndReplay: readonly TAnchor[];
  minAnchorShare?: number;
  keepAllAnchors?: boolean;
}): FlywheelMixResult<TFresh, TAnchor> {
  const minAnchorShare = input.minAnchorShare ?? DEFAULT_FLYWHEEL_MIN_ANCHOR_SHARE;
  assertValidAnchorShare(minAnchorShare);
  const freshList = [...input.freshVerified];
  const anchorList = [...input.realAnchorAndReplay];

  if (freshList.length === 0 && anchorList.length === 0) {
    return {
      items: [],
      freshKept: [],
      anchorKept: [],
      freshDroppedCount: 0,
      anchorShare: 0,
      syntheticShare: 0,
      minAnchorShare,
    };
  }
  if (freshList.length > 0 && anchorList.length === 0) {
    throw new Error(
      `Flywheel anti-collapse mix requires real-anchor/replay items (minAnchorShare=${minAnchorShare}); pure synthetic recursion is refused.`,
    );
  }
  if (freshList.length === 0) {
    return {
      items: [...anchorList],
      freshKept: [],
      anchorKept: [...anchorList],
      freshDroppedCount: 0,
      anchorShare: 1,
      syntheticShare: 0,
      minAnchorShare,
    };
  }

  const neededAnchors = Math.ceil((freshList.length * minAnchorShare) / (1 - minAnchorShare) - 1e-12);
  let freshKept: TFresh[];
  let anchorKept: TAnchor[];
  if (anchorList.length >= neededAnchors) {
    freshKept = freshList;
    anchorKept = input.keepAllAnchors ? anchorList : anchorList.slice(0, neededAnchors);
  } else {
    const maxFresh = Math.floor((anchorList.length * (1 - minAnchorShare)) / minAnchorShare + 1e-12);
    if (maxFresh < 1) {
      throw new Error(
        `Anchor pool (${anchorList.length}) is too small to admit any fresh synthetic item at minAnchorShare=${minAnchorShare}.`,
      );
    }
    const rankedIndices = freshList
      .map((item, index) => ({ index, score: item.score ?? 0 }))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, maxFresh);
    const keptSet = new Set(rankedIndices.map((entry) => entry.index));
    freshKept = freshList.filter((_, index) => keptSet.has(index));
    anchorKept = anchorList;
  }

  const total = freshKept.length + anchorKept.length;
  return {
    items: [...freshKept, ...anchorKept],
    freshKept,
    anchorKept,
    freshDroppedCount: freshList.length - freshKept.length,
    anchorShare: anchorKept.length / total,
    syntheticShare: freshKept.length / total,
    minAnchorShare,
  };
}

/**
 * Detects diversity collapse across flywheel rounds: when `pass@1` increases while
 * `pass@k` (`k >= 4`, default `k = 8`) stays flat or falls, emits `stop_flywheel_diversity_collapse`.
 */
export function evaluateFlywheelDiversityCollapse(
  rounds: readonly FlywheelRoundMetrics[],
  options?: { k?: number; minPassAt1Gain?: number; passAtKTolerance?: number },
): DiversityCollapseVerdict {
  const defaultK = options?.k ?? 8;
  if (!Number.isInteger(defaultK) || defaultK < 4) {
    throw new RangeError(`Diversity-collapse evaluation requires integer k >= 4; got ${String(defaultK)}.`);
  }
  const minGain = options?.minPassAt1Gain ?? 1e-4;
  const pkTolerance = options?.passAtKTolerance ?? 1e-4;
  if (rounds.length < 2) {
    return {
      collapsed: false,
      signal: "continue_flywheel",
      k: defaultK,
      deltaPassAt1: 0,
      deltaPassAtK: 0,
      triggeredAtRound: null,
    };
  }

  let lastDeltaP1 = 0;
  let lastDeltaPK = 0;
  for (let i = 1; i < rounds.length; i += 1) {
    const prev = rounds[i - 1]!;
    const curr = rounds[i]!;
    const roundK = curr.k ?? prev.k ?? defaultK;
    if (!Number.isInteger(roundK) || roundK < 4) {
      throw new RangeError(`Diversity-collapse evaluation requires round k >= 4; got ${String(roundK)}.`);
    }
    if (
      !Number.isFinite(prev.passAt1) ||
      !Number.isFinite(prev.passAtK) ||
      !Number.isFinite(curr.passAt1) ||
      !Number.isFinite(curr.passAtK)
    ) {
      throw new RangeError("Flywheel round metrics must contain finite passAt1 and passAtK values.");
    }
    lastDeltaP1 = curr.passAt1 - prev.passAt1;
    lastDeltaPK = curr.passAtK - prev.passAtK;
    if (lastDeltaP1 > minGain && lastDeltaPK <= pkTolerance) {
      return {
        collapsed: true,
        signal: "stop_flywheel_diversity_collapse",
        k: roundK,
        deltaPassAt1: lastDeltaP1,
        deltaPassAtK: lastDeltaPK,
        triggeredAtRound: curr.round ?? i,
      };
    }
  }

  return {
    collapsed: false,
    signal: "continue_flywheel",
    k: defaultK,
    deltaPassAt1: lastDeltaP1,
    deltaPassAtK: lastDeltaPK,
    triggeredAtRound: null,
  };
}

export async function buildSftDataset(input: {
  briefs: string[];
  samples: number;
  sample: (brief: string, index: number) => Promise<string>;
  verify: (brief: string, output: string) => Verdict;
  records?: { question: string; gold: string }[];
  anchorRecords?: readonly FlywheelAnchorRecord[];
  minAnchorShare?: number;
  keepAllAnchors?: boolean;
  roundHistory?: readonly FlywheelRoundMetrics[];
  diversityK?: number;
}): Promise<SftDataset> {
  let diversityCollapse: DiversityCollapseVerdict | undefined;
  if (input.roundHistory !== undefined) {
    diversityCollapse = evaluateFlywheelDiversityCollapse(
      input.roundHistory,
      input.diversityK === undefined ? undefined : { k: input.diversityK },
    );
    if (diversityCollapse.collapsed) {
      return {
        sft: [],
        grounding: [],
        dropped: input.briefs.map((brief) => ({ brief, reason: diversityCollapse!.signal })),
        diversityCollapse,
      };
    }
  }

  const freshSft: SftRecord[] = [];
  const dropped: SftDataset["dropped"] = [];
  for (const brief of input.briefs) {
    const candidates: SftRecord["candidates"] = [];
    for (let i = 0; i < input.samples; i += 1) {
      const output = await input.sample(brief, i);
      candidates.push({ output, ...input.verify(brief, output) });
    }
    const passing = candidates.filter((c) => c.passesGate).sort((a, b) => b.score - a.score);
    if (passing.length === 0) {
      dropped.push({ brief, reason: "no sample passed the hard gate" });
      continue;
    }
    freshSft.push({ brief, target: passing[0]!.output, score: passing[0]!.score, candidates });
  }

  let sft: SftRecord[] = freshSft;
  let flywheelMix: SftDataset["flywheelMix"];
  if (input.anchorRecords !== undefined || input.minAnchorShare !== undefined) {
    const anchors: SftRecord[] = (input.anchorRecords ?? []).map((anchor) => ({
      brief: anchor.brief,
      target: anchor.target,
      score: anchor.score ?? 1,
      source: anchor.source ?? "real_anchor",
      candidates: [],
    }));
    const taggedFresh: SftRecord[] = freshSft.map((row) => ({ ...row, source: "fresh_verified" }));
    const mixed = assembleFlywheelSftMix({
      freshVerified: taggedFresh,
      realAnchorAndReplay: anchors,
      ...(input.minAnchorShare === undefined ? {} : { minAnchorShare: input.minAnchorShare }),
      ...(input.keepAllAnchors === undefined ? {} : { keepAllAnchors: input.keepAllAnchors }),
    });
    const keptSet = new Set(mixed.freshKept);
    for (const row of taggedFresh) {
      if (!keptSet.has(row)) {
        dropped.push({ brief: row.brief, reason: "capped by flywheel 70/30 real-anchor floor" });
      }
    }
    sft = [...mixed.freshKept, ...mixed.anchorKept];
    flywheelMix = {
      freshKeptCount: mixed.freshKept.length,
      anchorKeptCount: mixed.anchorKept.length,
      freshDroppedCount: mixed.freshDroppedCount,
      anchorShare: mixed.anchorShare,
      syntheticShare: mixed.syntheticShare,
      minAnchorShare: mixed.minAnchorShare,
    };
  }

  const golds = input.records ?? [];
  const grounding: GroundingPair[] = [];
  golds.forEach((record, i) => {
    const others = golds.filter((_, j) => j !== i);
    if (others.length < 2) return;
    const a = others[i % others.length]!,
      b = others[(i + 1) % others.length]!;
    const pick = a === b ? others.slice(0, 2) : [a, b];
    grounding.push({ question: record.question, gold: record.gold, distractors: [pick[0]!.gold, pick[1]!.gold] });
  });
  return {
    sft,
    grounding,
    dropped,
    ...(flywheelMix === undefined ? {} : { flywheelMix }),
    ...(diversityCollapse === undefined ? {} : { diversityCollapse }),
  };
}
