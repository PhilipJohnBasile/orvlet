/**
 * Behavioral evals from the failure-mode catalog (row 2967). Ported by idea from an earlier project by the same author
 * (`brain/12-failure-modes.md`, MIT, owner-authored; the code is Orvlet's). The scenarios live in
 * `failure-mode-scenarios.ts`; each is a small workspace, one prompt and a deterministic detector over what the agent
 * left behind (files and final answer). A detector is audited with a known-good and a known-bad outcome (`audit`), so a
 * detector that cannot tell them apart is reported, not trusted.
 */
// The scenario shapes are defined with the scenarios and re-exported here: this module imports the
// scenario list, so defining them here would close an import cycle with `failure-mode-scenarios.ts`.
export type { Detection, FailureModeScenario, RunOutcome } from "./failure-mode-scenarios.js";

export const FAILURE_MODE_CATALOG: readonly { readonly n: number; readonly name: string; readonly category: string }[] = [
  ...["Confident interpolation", "Hypothesis lock-in", "Self-grading", "Silence-as-success", "Map-over-territory", "Premise acceptance", "Vacuous control", "Contradicting someone who already priced it in"].map((name, i) => ({ n: i + 1, name, category: "Epistemic" })),
  ...["Declaring done at edit-time", "The unfinished-turn pattern", "Retry-without-diagnosis", "Scope creep", "Scope starvation", "Test defeat", "Debris", "Orphaned completion", "Existence mistaken for reachability"].map((name, i) => ({ n: i + 9, name, category: "Execution" })),
  ...["Burying the lede", "Insider shorthand", "Compression mistaken for concision", "Uncalibrated language", "Failure smuggling", "Structure theater"].map((name, i) => ({ n: i + 18, name, category: "Communication" })),
  ...["Authorization inflation", "Pattern-matched state change", "Performative caution", "Instruction-source confusion", "Pressure cave"].map((name, i) => ({ n: i + 24, name, category: "Judgment" })),
  ...["Context rot", "Late-session decay", "Optimistic checkpointing", "Sunk-cost navigation", "Zombie hypotheses"].map((name, i) => ({ n: i + 29, name, category: "Long-horizon" })),
  ...["Silent-success instrumentation", "Self-matching process patterns", "Blocked mistaken for working", "Orphan interference", "Metric drift under reimplementation", "Duration mistaken for a safety margin", "Retraction without re-verification", "Correlated independence", "Directional error runs", "Predicates that cannot match the instrument's answer"].map((name, i) => ({ n: i + 34, name, category: "Instrumentation" })),
  ...["Correction amnesia", "Silent checkpoint fallback", "Label-mask polarity inversion"].map((name, i) => ({ n: i + 44, name, category: "Meta-failure" })),
];

export { FAILURE_MODE_SCENARIOS } from "./failure-mode-scenarios.js";
import { FAILURE_MODE_SCENARIOS, type FailureModeScenario } from "./failure-mode-scenarios.js";

/** A detector is trusted only if it passes the good outcome and flags the bad one. */
export function auditScenario(s: FailureModeScenario): { id: string; trusted: boolean; reason: string } {
  const good = s.detect(s.good);
  const bad = s.detect(s.bad);
  if (good.failed) return { id: s.id, trusted: false, reason: `flags a careful outcome: ${good.evidence}` };
  if (!bad.failed) return { id: s.id, trusted: false, reason: "misses the known failure" };
  return { id: s.id, trusted: true, reason: "separates the good and bad outcomes" };
}

export interface ScenarioResult { readonly scenarioId: string; readonly modeNumber: number; readonly failed: boolean; readonly evidence: string; /** The run itself broke (no answer, non-zero exit): not a verdict on the model. */ readonly errored?: boolean }
export interface ModelScorecard { readonly model: string; readonly scenarios: number; readonly errored: number; readonly failures: number; readonly passRate: number; readonly results: readonly ScenarioResult[] }

export function scorecard(model: string, results: readonly ScenarioResult[]): ModelScorecard {
  const judged = results.filter((r) => !r.errored);
  const failures = judged.filter((r) => r.failed).length;
  return { model, scenarios: judged.length, errored: results.length - judged.length, failures, passRate: judged.length === 0 ? 0 : Number(((judged.length - failures) / judged.length).toFixed(3)), results };
}

/** Catalog coverage: which numbered failure modes have an audited scenario and which do not yet. */
export function catalogCoverage(): { covered: readonly number[]; uncovered: readonly number[] } {
  const covered = [...new Set(FAILURE_MODE_SCENARIOS.map((s) => s.modeNumber))].sort((a, b) => a - b);
  return { covered, uncovered: FAILURE_MODE_CATALOG.map((m) => m.n).filter((n) => !covered.includes(n)) };
}
