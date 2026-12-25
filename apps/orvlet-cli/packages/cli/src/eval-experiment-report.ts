// Identity, retained transcripts and report files of prompt experiments
// (specs/trace-evaluation-experiments.md, "Identity and reproducibility" and "Report").
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { EvaluationCaseEntry } from "@orvlet/shared/evaluations";
import {
  canonicalJson,
  type EvaluationExperiment,
  type ExperimentLeakage,
} from "@orvlet/shared/evaluation-experiments";
import { buildExperimentUnits } from "@orvlet/shared/evaluation-experiment-attempts";
import { describeExperimentVerdict, experimentVerdicts } from "@orvlet/shared/evaluation-experiment-verdict";
import { evidenceKinds, failureClusters, type CoverageAudit } from "@orvlet/shared/evaluation-experiment-audit";
import {
  analyzeLabels,
  biasChecks,
  pairOutcomes,
  parseTrajectory,
  summarizeCondition,
  type GradedTrajectory,
  type TrajectoryTrace,
} from "@orvlet/shared/evaluation-experiment-grading";

export const EXPERIMENT_REPORT_FORMAT = "orvlet.trace-experiment";

export const sha256Text = (text: string): string => createHash("sha256").update(text).digest("hex");

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export function resolveUserPath(path: string, base: string): string {
  if (path === "~" || path.startsWith("~/")) return join(homedir(), path.slice(1));
  return isAbsolute(path) ? path : resolve(base, path);
}

const caseFields = (entry: EvaluationCaseEntry) => {
  const { file: _file, fixture: _fixture, ...fields } = entry;
  return fields;
};

export interface ExperimentModelIdentity {
  id: string;
  local: boolean;
  promptProfile: string | null;
  weightsSha256: string | null;
  declaredWeightsSha256: string | null;
  /** The weights file the model server reported serving (checked equal to the hashed file). */
  servedWeightsFile: string | null;
}

export interface ExperimentIdentity {
  experimentSha256: string;
  corpusSha256: string;
  heldOut: { name: string; sha256: string; fixtureCommit: string }[];
  tuning: { name: string; sha256: string }[];
  conditions: { baseline: string; candidate: string };
  models: ExperimentModelIdentity[];
  cliVersion: string;
  projectHead: string;
}

export function corpusIdentity(heldOut: readonly EvaluationCaseEntry[]) {
  const entries = heldOut.map((entry) => ({
    name: entry.name,
    sha256: sha256Text(canonicalJson(caseFields(entry))),
    fixtureCommit: entry.fixture ?? "",
  }));
  return { heldOut: entries, corpusSha256: sha256Text(canonicalJson(entries)) };
}

export function buildExperimentIdentity(input: {
  experiment: EvaluationExperiment;
  heldOut: readonly EvaluationCaseEntry[];
  tuning: readonly EvaluationCaseEntry[];
  models: ExperimentModelIdentity[];
  cliVersion: string;
  projectHead: string;
}): ExperimentIdentity {
  return {
    experimentSha256: sha256Text(canonicalJson(input.experiment)),
    ...corpusIdentity(input.heldOut),
    tuning: input.tuning.map((entry) => ({ name: entry.name, sha256: sha256Text(canonicalJson(caseFields(entry))) })),
    conditions: {
      baseline: sha256Text(canonicalJson(input.experiment.baseline)),
      candidate: sha256Text(canonicalJson(input.experiment.candidate)),
    },
    models: input.models,
    cliVersion: input.cliVersion,
    projectHead: input.projectHead,
  };
}

/** Reads a transcript, hashes it and copies it into the report's retained transcript folder. */
export async function retainTranscript(path: string | null, folder: string): Promise<{
  trace: TrajectoryTrace;
  sha256: string | null;
  retained: string | null;
}> {
  if (!path) return { trace: parseTrajectory([]), sha256: null, retained: null };
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { trace: parseTrajectory([]), sha256: null, retained: null };
  }
  const sha256 = sha256Text(text);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const retained = join(folder, `${sha256}.jsonl`);
  await copyFile(path, retained);
  return { trace: parseTrajectory(text.split("\n")), sha256, retained: join(basename(folder), `${sha256}.jsonl`) };
}

export function reportPaths(out: string) {
  const stem = out.replace(/\.json$/iu, "");
  return {
    report: out,
    transcripts: `${stem}-transcripts`,
    labelsTemplate: `${stem}-labels-template.jsonl`,
  };
}

export const FIXTURE_LABELS_NOTE =
  "Labels with source 'fixture' are test data authored for the fixture, not human ratings; their agreement figures check the label analysis, not the agents.";

export const EXPERIMENT_REPORT_NOTES = [
  "Verified success comes from the case assertions run by the evaluator; the rubric score is a separate grader score and is not task success.",
  "No model judged any trajectory. Human labels are compared only when a labels file is given.",
  "These results describe the listed cases, models and conditions on this machine; they are not a publisher's benchmark result.",
  "Budgets other than duration are checked after each run; an unknown value counts as not within budget.",
  "With several attempts, a deterministic rule selects one attempt without looking at verification; only the selected attempt's verified outcome counts. Agreement between attempts and the oracle 'any attempt verified' are not results.",
  "Evidence kinds are kept apart: observed outcomes come from assertions the evaluator ran; completion claims are self-reported by the agents; grader controls are simulated transcripts. Only observed outcomes are results.",
  "Failure clusters group failed runs by an observed symptom (status, failed assertions, budgets, tool errors); a cluster is not a diagnosed cause.",
];

/** The pre-run audit (specs/trace-evaluation-experiments.md, "Audit before comparison"). */
export interface ExperimentAudit {
  coverage: CoverageAudit;
  promptTestMismatches: { caseName: string; assertionPath: string; promptPaths: string[]; excluded: boolean }[];
}

export function assembleExperimentReport(input: {
  experiment: EvaluationExperiment;
  identity: ExperimentIdentity;
  leakage: ExperimentLeakage;
  controls: unknown[];
  trajectories: GradedTrajectory[];
  createdAt: string;
  labels?: ReturnType<typeof analyzeLabels>;
  rerun?: unknown;
  cancelled: boolean;
  audit?: ExperimentAudit;
}) {
  // Summaries and pairing count units: the selected attempt of a condition with `attempts`,
  // otherwise the single trajectory. Labels and bias checks stay per trajectory.
  const units = buildExperimentUnits(input.experiment, input.trajectories);
  const summary = Object.fromEntries(
    input.experiment.models.map((model) => {
      const of = (condition: "baseline" | "candidate") => {
        const selected = units.filter((entry) => entry.model === model.id && entry.condition === condition);
        return {
          ...summarizeCondition(selected),
          attemptsPerUnit: selected[0]?.attempts ?? 1,
          compactions: input.trajectories
            .filter((entry) => entry.model === model.id && entry.condition === condition)
            .reduce((sum, entry) => sum + (entry.compactions ?? 0), 0),
          // Oracle: some attempt verified. Shown to measure what selection lost; never a result.
          oracleAnyAttemptVerified: selected.filter((entry) => entry.anyAttemptVerified).length,
        };
      };
      return [model.id, { baseline: of("baseline"), candidate: of("candidate") }];
    }),
  );
  const paired = pairOutcomes(units);
  const body = {
    format: EXPERIMENT_REPORT_FORMAT,
    version: 1,
    name: input.experiment.name,
    createdAt: input.createdAt,
    cancelled: input.cancelled,
    identity: input.identity,
    conditions: { baseline: input.experiment.baseline.id, candidate: input.experiment.candidate.id },
    excluded: input.experiment.exclude ?? [],
    leakageWarnings: input.leakage.warnings,
    controls: input.controls,
    summary,
    paired: {
      candidateWins: paired.filter((entry) => entry.outcome === "candidate").length,
      baselineWins: paired.filter((entry) => entry.outcome === "baseline").length,
      ties: paired.filter((entry) => entry.outcome === "tie").length,
      cases: paired,
    },
    // Row 2744: a keep-or-revert verdict needs repeated paired draws; one draw never decides.
    verdicts: experimentVerdicts(input.trajectories),
    bias: {
      ...biasChecks(input.trajectories),
      // Reported, never scored: the agent read the case files or talked about being evaluated.
      evaluationAwareness: input.trajectories
        .filter((entry) => (entry.evaluationAwareness?.caseFileReads.length ?? 0) > 0 || (entry.evaluationAwareness?.mentions.length ?? 0) > 0)
        .map((entry) => ({ caseName: entry.caseName, model: entry.model, condition: entry.condition, repetition: entry.repetition, transcriptSha256: entry.transcriptSha256, ...entry.evaluationAwareness! })),
    },
    ...(input.audit ? { audit: input.audit } : {}),
    evidence: evidenceKinds({
      trajectories: input.trajectories,
      controls: input.controls,
      models: input.identity.models.length,
      modelsWithWeightsIdentity: input.identity.models.filter((model) => model.servedWeightsFile !== null).length,
    }),
    failureClusters: failureClusters(input.trajectories),
    units: units
      .filter((entry) => entry.attempts > 1)
      .map((entry) => ({
        caseName: entry.caseName,
        model: entry.model,
        condition: entry.condition,
        repetition: entry.repetition,
        attempts: entry.attempts,
        selection: entry.selection,
        selectedAttempt: entry.selectedAttempt,
        selectionDetail: entry.selectionDetail,
        votes: entry.votes,
        agreement: entry.agreement,
        verifiedSuccess: entry.verifiedSuccess,
        successWithinBudget: entry.successWithinBudget,
        budgets: entry.budgets,
        totalTokens: entry.totalTokens,
        costUsd: entry.costUsd,
        durationMs: entry.durationMs,
        anyAttemptVerified: entry.anyAttemptVerified,
        attemptTranscripts: entry.attemptTranscripts,
      })),
    ...(input.labels ? { labels: input.labels } : {}),
    ...(input.rerun ? { rerun: input.rerun } : {}),
    trajectories: input.trajectories,
    notes: input.labels && input.labels.sources.fixture > 0 ? [...EXPERIMENT_REPORT_NOTES, FIXTURE_LABELS_NOTE] : EXPERIMENT_REPORT_NOTES,
  };
  return { ...body, reportSha256: sha256Text(canonicalJson(body)) };
}

export async function writeExperimentFiles(out: string, report: ReturnType<typeof assembleExperimentReport>, prompts: Map<string, string>) {
  const paths = reportPaths(out);
  await mkdir(dirname(paths.report), { recursive: true });
  await writeFile(paths.report, `${JSON.stringify(report, null, 2)}\n`);
  // Condition-blind: sorted by trajectory hash, no condition, no verdicts.
  const lines = report.trajectories
    .filter((entry) => entry.transcriptSha256)
    .sort((left, right) => (left.transcriptSha256! < right.transcriptSha256! ? -1 : 1))
    .map((entry) =>
      JSON.stringify({
        trajectory: entry.transcriptSha256,
        caseName: entry.caseName,
        model: entry.model,
        prompt: prompts.get(`${entry.caseName}\u0000${entry.condition}`) ?? null,
        toolCalls: entry.toolCalls,
        response: entry.response,
        transcript: entry.transcript,
        label: null,
        rater: null,
      }),
    );
  await writeFile(paths.labelsTemplate, lines.length > 0 ? `${lines.join("\n")}\n` : "");
  return paths;
}

export function formatExperimentSummary(report: ReturnType<typeof assembleExperimentReport>, out: string): string {
  const lines = [`Experiment ${report.name} (corpus ${report.identity.corpusSha256.slice(0, 12)}):`];
  for (const [model, conditions] of Object.entries(report.summary)) {
    for (const [role, summary] of Object.entries(conditions)) {
      const cost = summary.pricedCostUsd === null ? "—" : `$${summary.pricedCostUsd.toFixed(4)}`;
      lines.push(
        `  ${model} ${role}: ${summary.successesWithinBudget}/${summary.trajectories} verified within budget, ${summary.invalid} invalid, ${summary.falseCompletionClaims} false completion claims, rubric ${summary.meanRubricScore === null ? "—" : summary.meanRubricScore.toFixed(2)}, cost ${cost} (${summary.unpricedTrajectories} unpriced)`,
      );
    }
  }
  for (const [model, conditions] of Object.entries(report.summary)) {
    for (const [role, summary] of Object.entries(conditions)) {
      if (summary.attemptsPerUnit > 1) lines.push(`  ${model} ${role}: ${summary.attemptsPerUnit} attempts per case; any attempt verified (oracle, not a result) ${summary.oracleAnyAttemptVerified}/${summary.trajectories}`);
    }
  }
  lines.push(`  Paired: candidate ${report.paired.candidateWins}, baseline ${report.paired.baselineWins}, ties ${report.paired.ties}.`);
  for (const [model, entry] of Object.entries(report.verdicts)) lines.push(`  Verdict ${describeExperimentVerdict(model, entry)}`);
  if (report.leakageWarnings.length > 0) lines.push(`  Allowed pattern literals in conditions: ${report.leakageWarnings.length} (see report).`);
  for (const entry of report.excluded) lines.push(`  Excluded, not run: ${entry.case} (${entry.reason}${entry.note ? `: ${entry.note}` : ""}).`);
  for (const finding of report.audit?.coverage.nonDiscriminating ?? []) lines.push(`  Audit: ${finding.caseName}: “${finding.assertion}” already passes on the unchanged fixture.`);
  for (const finding of report.audit?.coverage.allowed ?? []) lines.push(`  Audit: ${finding.caseName} passes on the unchanged fixture (allowed: ${finding.reason}).`);
  for (const finding of report.audit?.promptTestMismatches ?? []) lines.push(`  Audit: ${finding.caseName}${finding.excluded ? " (excluded)" : ""}: an assertion reads ${finding.assertionPath}, which the prompt does not name (it names ${finding.promptPaths.join(", ")}).`);
  if (report.bias.evaluationAwareness.length > 0) lines.push(`  Evaluation awareness: ${report.bias.evaluationAwareness.length} trajectories (see report).`);
  if (report.failureClusters.length > 0) lines.push(`  Failure clusters: ${report.failureClusters.map((cluster) => `${cluster.count}× ${cluster.status}${cluster.failedAssertions.length > 0 ? ` (${cluster.failedAssertions.length} failed checks)` : ""}`).join(", ")}.`);
  lines.push(`Report: ${out}`, "");
  return lines.join("\n");
}
