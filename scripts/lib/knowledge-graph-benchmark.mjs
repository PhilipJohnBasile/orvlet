// Row 2970 (specs/graph-memory.md): pure calibration/holdout judgement for the knowledge-graph benchmark.
// Calibration suites measure; this module freezes their numbers into thresholds. Holdout suites are then
// judged only against those frozen thresholds, so a later change cannot move the goalposts in the same run.
// No I/O here: `scripts/run-knowledge-graph-benchmark.mjs` owns files and process exit.

export const CALIBRATION_SCALE_COUNT = 1500;
export const HOLDOUT_SCALE_COUNT = 2000;
export const REDUCTION_MARGIN = 0.02;
export const BUNDLE_GROWTH = 1.25;
export const BUNDLE_CHARS_HARD_MAX = 12_001;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round4 = (value) => Number(value.toFixed(4));

function suiteByName(suites, name) {
  const found = suites.find((suite) => suite.suite === name);
  if (!found) throw new Error(`calibration needs the ${name} suite report`);
  return found;
}

/**
 * Freeze calibration thresholds from the calibration-phase suite reports
 * (regression, context_efficiency run without a floor, storage_scale at the calibration size).
 * Refuses to calibrate on a failing regression suite: thresholds from broken behavior prove nothing.
 */
export function deriveCalibration(calibrationSuites, { scaleCount = CALIBRATION_SCALE_COUNT, when } = {}) {
  const regression = suiteByName(calibrationSuites, "regression");
  const efficiency = suiteByName(calibrationSuites, "context_efficiency");
  const scale = suiteByName(calibrationSuites, "storage_scale");
  const failedCases = regression.cases.filter((entry) => !entry.passed).map((entry) => entry.name);
  if (failedCases.length > 0) {
    throw new Error(`refusing to calibrate on failing regression cases: ${failedCases.join(", ")}`);
  }
  const observedReduction = efficiency.numbers.reduction;
  const observedBundleChars = scale.numbers.bundleChars;
  if (typeof observedReduction !== "number" || !(observedReduction > 0 && observedReduction < 1)) {
    throw new Error(`calibration reduction must be in (0, 1), got ${String(observedReduction)}`);
  }
  if (typeof observedBundleChars !== "number" || !(observedBundleChars > 0)) {
    throw new Error(`calibration bundleChars must be positive, got ${String(observedBundleChars)}`);
  }
  return {
    kind: "knowledge-graph-benchmark-calibration",
    version: 1,
    when: when ?? null,
    inputs: {
      scaleCount,
      reductionMargin: REDUCTION_MARGIN,
      bundleGrowth: BUNDLE_GROWTH,
      bundleCharsHardMax: BUNDLE_CHARS_HARD_MAX,
      observed: {
        regressionCases: regression.cases.length,
        reduction: observedReduction,
        bundleChars: observedBundleChars,
        bundleNodes: scale.numbers.bundleNodes,
      },
    },
    thresholds: {
      regressionCasesRequired: regression.cases.length,
      minReduction: round4(clamp(observedReduction - REDUCTION_MARGIN, 0.5, 0.99)),
      maxBundleChars: Math.min(BUNDLE_CHARS_HARD_MAX, Math.ceil(observedBundleChars * BUNDLE_GROWTH)),
    },
  };
}

/** Validate a calibration artifact read from disk. Returns the thresholds or throws; never repairs. */
export function validateCalibration(artifact) {
  if (!artifact || typeof artifact !== "object") throw new Error("calibration artifact must be an object");
  if (artifact.kind !== "knowledge-graph-benchmark-calibration") throw new Error(`unknown calibration kind: ${String(artifact.kind)}`);
  if (artifact.version !== 1) throw new Error(`unsupported calibration version: ${String(artifact.version)}`);
  const t = artifact.thresholds ?? {};
  if (!Number.isInteger(t.regressionCasesRequired) || t.regressionCasesRequired <= 0) throw new Error("calibration regressionCasesRequired must be a positive integer");
  if (typeof t.minReduction !== "number" || !(t.minReduction >= 0.5 && t.minReduction <= 0.99)) throw new Error("calibration minReduction must be within 0.50..0.99");
  if (!Number.isInteger(t.maxBundleChars) || t.maxBundleChars <= 0 || t.maxBundleChars > BUNDLE_CHARS_HARD_MAX) throw new Error(`calibration maxBundleChars must be an integer within 1..${BUNDLE_CHARS_HARD_MAX}`);
  return t;
}

/**
 * Judge holdout suite reports (storage_scale at the holdout size, context_efficiency, soul_evaluation)
 * against frozen thresholds. Every metric is reported next to its threshold with a signed margin.
 */
export function judgeHoldout(thresholds, holdoutSuites) {
  const scale = suiteByName(holdoutSuites, "storage_scale");
  const efficiency = suiteByName(holdoutSuites, "context_efficiency");
  const soul = suiteByName(holdoutSuites, "soul_evaluation");
  const metrics = {
    storageScale: {
      suitePassed: scale.passed,
      nodesWritten: scale.numbers.nodesWritten,
      bundleChars: { value: scale.numbers.bundleChars, max: thresholds.maxBundleChars, margin: thresholds.maxBundleChars - scale.numbers.bundleChars, passed: scale.numbers.bundleChars <= thresholds.maxBundleChars },
    },
    contextEfficiency: {
      suitePassed: efficiency.passed,
      reduction: { value: efficiency.numbers.reduction, min: thresholds.minReduction, margin: round4(efficiency.numbers.reduction - thresholds.minReduction), passed: efficiency.numbers.reduction >= thresholds.minReduction },
      bundleChars: { value: efficiency.numbers.bundleChars, max: thresholds.maxBundleChars, margin: thresholds.maxBundleChars - efficiency.numbers.bundleChars, passed: efficiency.numbers.bundleChars <= thresholds.maxBundleChars },
    },
    soulEvaluation: {
      suitePassed: soul.passed,
      cases: soul.cases.length,
      failedCases: soul.cases.filter((entry) => !entry.passed).map((entry) => entry.name),
    },
  };
  const passed = metrics.storageScale.suitePassed && metrics.storageScale.bundleChars.passed
    && metrics.contextEfficiency.suitePassed && metrics.contextEfficiency.reduction.passed && metrics.contextEfficiency.bundleChars.passed
    && metrics.soulEvaluation.suitePassed;
  return { passed, metrics };
}
