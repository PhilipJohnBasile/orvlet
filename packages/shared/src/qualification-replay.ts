// Quality modes and receipt replay for the row-1594 qualification receipts
// (specs/qualification-quality-mode-and-replay.md, rows 2367 and 2368).
// Pure: no filesystem, no network, no model run. A replay re-derives verdicts from probe results
// already recorded in a receipt; it never measures anything and never alters its input.
import {
  QUALITY_PROBE_CLASSES,
  type QualityProbeClass,
} from "./qualification-quality-suite.js";
import {
  canonicalJson,
  qualificationDerivationContext,
  qualifyCandidate,
  deriveRegistryEntries,
  type QualificationCandidate,
  type QualificationReceipt,
} from "./qualification-receipt.js";

/** `preserve`: quality relative to a reference run of the same model at full precision.
 *  `as_quantized`: quality of the checkpoint exactly as it is served, no reference. */
export const QUALITY_MODES = ["preserve", "as_quantized"] as const;
export type QualityMode = (typeof QUALITY_MODES)[number];

export interface QualityClassScore {
  passed: number;
  total: number;
  /** passed / total of the scored checkpoint. */
  fraction: number;
  /** Reference fraction for the class; present only in `preserve` mode. */
  referenceFraction?: number;
  /** fraction / referenceFraction, capped at 1; present only in `preserve` mode. */
  retained?: number;
}

export interface QualityModeScore {
  mode: QualityMode;
  suite: string;
  candidateId: string;
  referenceCandidateId?: string;
  byClass: Partial<Record<QualityProbeClass, QualityClassScore>>;
  /** Pooled passed/total over every class the checkpoint was scored on. */
  overall: { passed: number; total: number; fraction: number; retained?: number };
}

export class QualityModeError extends Error {}

function passedQuality(candidate: QualificationCandidate): NonNullable<QualificationCandidate["probes"]["quality"]["byClass"]> & object {
  const probe = candidate.probes.quality;
  if (probe.status !== "pass" || !probe.byClass || !probe.suite) {
    throw new QualityModeError(`${candidate.candidateId} has no passing quality probe, so it has no quality number to score.`);
  }
  return probe.byClass;
}

/**
 * Scores one candidate's recorded quality probe under a mode. `preserve` refuses to run without a
 * reference candidate that was scored with the same suite, so a "preserved" number is never
 * produced from the quantized checkpoint alone.
 */
export function scoreQualityUnderMode(
  mode: QualityMode,
  candidate: QualificationCandidate,
  reference?: QualificationCandidate,
): QualityModeScore {
  const own = passedQuality(candidate);
  const suite = candidate.probes.quality.suite as string;
  if (mode === "preserve") {
    if (!reference) throw new QualityModeError("preserve mode needs a reference run of the same model at full precision.");
    if (reference.candidateId === candidate.candidateId && reference.revision === candidate.revision) {
      throw new QualityModeError("The reference must be a different checkpoint from the one being scored.");
    }
    if (reference.probes.quality.suite !== suite) {
      throw new QualityModeError("The reference was scored with a different quality suite.");
    }
  } else if (reference) {
    throw new QualityModeError("as_quantized mode takes no reference; a reference would be silently ignored.");
  }
  const ref = mode === "preserve" && reference ? passedQuality(reference) : undefined;
  const byClass: QualityModeScore["byClass"] = {};
  let passed = 0;
  let total = 0;
  let refPassed = 0;
  let refTotal = 0;
  for (const taskClass of QUALITY_PROBE_CLASSES) {
    const result = own[taskClass];
    if (!result) continue;
    const entry: QualityClassScore = { passed: result.passed, total: result.total, fraction: result.passed / result.total };
    const refResult = ref?.[taskClass];
    if (mode === "preserve") {
      if (!refResult) throw new QualityModeError(`The reference has no ${taskClass} result.`);
      entry.referenceFraction = refResult.passed / refResult.total;
      entry.retained = entry.referenceFraction === 0 ? 1 : Math.min(1, entry.fraction / entry.referenceFraction);
      refPassed += refResult.passed;
      refTotal += refResult.total;
    }
    byClass[taskClass] = entry;
    passed += result.passed;
    total += result.total;
  }
  const overall: QualityModeScore["overall"] = { passed, total, fraction: total === 0 ? 0 : passed / total };
  if (mode === "preserve") {
    const refFraction = refTotal === 0 ? 0 : refPassed / refTotal;
    overall.retained = refFraction === 0 ? 1 : Math.min(1, overall.fraction / refFraction);
  }
  return {
    mode,
    suite,
    candidateId: candidate.candidateId,
    ...(reference && mode === "preserve" ? { referenceCandidateId: reference.candidateId } : {}),
    byClass,
    overall,
  };
}

/**
 * The quality probe with the mode that produced its numbers stamped on it (row 2367), so a receipt
 * says whether a score was measured against a full-precision reference or as the checkpoint is served.
 * Refuses a probe that has no passing quality number: there is nothing to label.
 */
export function withQualityMode(
  mode: QualityMode,
  candidate: QualificationCandidate,
  reference?: QualificationCandidate,
): QualificationCandidate["probes"]["quality"] {
  const score = scoreQualityUnderMode(mode, candidate, reference);
  return {
    ...candidate.probes.quality,
    mode,
    ...(score.referenceCandidateId ? { referenceCandidateId: score.referenceCandidateId } : {}),
    ...(score.overall.retained !== undefined ? { retained: score.overall.retained } : {}),
  };
}

export interface ReplayCandidateRow {
  candidateId: string;
  recordedStatus: QualificationCandidate["status"];
  recordedReasons: string[];
  replayedStatus: "qualified" | "not-qualified";
  replayedReasons: string[];
  changed: boolean;
}

export interface QualificationReplay {
  kind: "qualification-replay";
  schemaVersion: 1;
  /** The replayed receipt, by hash only: a replay never embeds or edits it. */
  original: { contentHash: string; runDate: string };
  /** Names the rule set the replay applied (the gate source of the code that ran it). */
  rulesId: string;
  candidates: ReplayCandidateRow[];
  registryEntriesChanged: boolean;
  changedCount: number;
  /** Always true: nothing was measured. */
  noModelRun: true;
}

/** Re-applies today's gate to a receipt's recorded probe results. */
export function replayQualificationReceipt(receipt: QualificationReceipt, rulesId: string): QualificationReplay {
  if (!rulesId.trim()) throw new QualityModeError("A replay must name the rule set it applied.");
  const candidates: ReplayCandidateRow[] = receipt.candidates.map((candidate) => {
    const verdict = candidate.status === "not-run" ? { qualified: false, reasons: ["candidate was not run"] } : qualifyCandidate(candidate);
    const replayedStatus = verdict.qualified ? "qualified" : "not-qualified";
    // A qualified candidate records a descriptive sentence, not gate reasons, so reasons are only
    // compared when both the recorded and the replayed verdict are "not qualified".
    const changed =
      candidate.status !== "not-run" &&
      (candidate.status !== replayedStatus ||
        (replayedStatus === "not-qualified" &&
          canonicalJson([...candidate.reasons].sort()) !== canonicalJson([...verdict.reasons].sort())));
    return {
      candidateId: candidate.candidateId,
      recordedStatus: candidate.status,
      recordedReasons: candidate.reasons,
      replayedStatus,
      replayedReasons: verdict.reasons,
      changed,
    };
  });
  const derived = deriveRegistryEntries(receipt.candidates, receipt.runDate, qualificationDerivationContext(receipt));
  return {
    kind: "qualification-replay",
    schemaVersion: 1,
    original: { contentHash: receipt.contentHash, runDate: receipt.runDate },
    rulesId,
    candidates,
    registryEntriesChanged: canonicalJson(derived) !== canonicalJson(receipt.registryEntries),
    changedCount: candidates.filter((row) => row.changed).length,
    noModelRun: true,
  };
}
