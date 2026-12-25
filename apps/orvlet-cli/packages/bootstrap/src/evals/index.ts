// Evaluations engine (specs/evaluations.md).
export { discoverEvaluationCases, parseEvaluationCaseFile } from "./case-discovery.js";
export type { EvaluationCaseDiscovery } from "./case-discovery.js";
export { planEvaluationLanes, runEvaluation } from "./runner.js";
export type { EvaluationModel, EvaluationRunOutcome, RunEvaluationOptions } from "./runner.js";
export { isGitRepository, runGit } from "./git.js";
export { resolveEvaluationModels } from "./models.js";
export { probeCasesOnUnchangedFixture } from "./coverage-probe.js";
