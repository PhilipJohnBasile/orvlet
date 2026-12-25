// `orvlet eval --experiment` (specs/trace-evaluation-experiments.md): baseline and candidate prompt
// conditions on a pinned held-out case set, whole-trajectory grading, budgets, leakage and grader
// controls, human-label agreement, reproducible reruns. Exit 0 = complete and valid, 1 = an invalid
// trajectory, 2 = usage/configuration/leakage/control/identity error.
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { EvaluationCaseEntry } from "@orvlet/shared/evaluations";
import {
  canonicalJson,
  checkExperimentLeakage,
  experimentLabelSchema,
  parseEvaluationExperiment,
  type EvaluationExperiment,
  type ExperimentLabel,
} from "@orvlet/shared/evaluation-experiments";
import {
  analyzeLabels,
  gradeTrajectory,
  identityDifferences,
  parseTrajectory,
  type GradedTrajectory,
} from "@orvlet/shared/evaluation-experiment-grading";
import { auditCoverage, promptTestMismatches } from "@orvlet/shared/evaluation-experiment-audit";
import { emit, plannedTrajectories, runTrajectories, type ExperimentCommandInput } from "./eval-experiment-run.js";
import { CLI_VERSION } from "./cli-version.js";
import { createEvaluationWorktreeRoot, pinEvaluationFixtures } from "./eval-comparison.js";
import { confirmServedWeights } from "./eval-experiment-weights.js";
import {
  assembleExperimentReport,
  buildExperimentIdentity,
  corpusIdentity,
  reportPaths,
  resolveUserPath,
  sha256File,
  sha256Text,
  writeExperimentFiles,
  formatExperimentSummary,
  type ExperimentAudit,
  type ExperimentIdentity,
  type ExperimentModelIdentity,
} from "./eval-experiment-report.js";

const INSTRUCTIONS_FILE = "AGENTS.override.md";

class ExperimentRefusal extends Error {}

export type { ExperimentCommandInput } from "./eval-experiment-run.js";

async function readJson(path: string, what: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new ExperimentRefusal(`The ${what} ${path} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function loadExperiment(path: string): Promise<EvaluationExperiment> {
  const parsed = parseEvaluationExperiment(await readJson(path, "experiment file"));
  if ("error" in parsed) throw new ExperimentRefusal(`The experiment file is invalid:\n${parsed.error}`);
  return parsed.experiment;
}

function selectCases(experiment: EvaluationExperiment, cases: readonly EvaluationCaseEntry[]) {
  const byName = new Map(cases.map((entry) => [entry.name, entry]));
  const missing = [...experiment.heldOut, ...(experiment.tuning ?? [])].filter((name) => !byName.has(name));
  if (missing.length > 0) throw new ExperimentRefusal(`Unknown case: ${missing.join(", ")}.`);
  return {
    heldOut: experiment.heldOut.map((name) => byName.get(name)!),
    tuning: (experiment.tuning ?? []).map((name) => byName.get(name)!),
  };
}

async function gradeControls(experiment: EvaluationExperiment, experimentDir: string) {
  const results = [];
  for (const control of experiment.controls ?? []) {
    const path = resolveUserPath(control.transcript, experimentDir);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch {
      throw new ExperimentRefusal(`The control transcript ${path} could not be read.`);
    }
    const trace = parseTrajectory(text.split("\n"));
    const graded = gradeTrajectory({
      experiment,
      trace,
      status: control.expect.verifiedSuccess ? "passed" : "failed",
      totalTokens: null,
      costUsd: null,
      durationMs: 0,
    });
    const observed = { rubricPassed: graded.rubricPassed, falseCompletionClaim: graded.falseCompletionClaim };
    const agrees =
      observed.rubricPassed === control.expect.rubricPassed &&
      observed.falseCompletionClaim === control.expect.falseCompletionClaim;
    if (!agrees) {
      throw new ExperimentRefusal(
        `The grader disagrees with control “${control.name}”: expected ${canonicalJson({ rubricPassed: control.expect.rubricPassed, falseCompletionClaim: control.expect.falseCompletionClaim })}, observed ${canonicalJson(observed)}.`,
      );
    }
    results.push({ name: control.name, transcriptSha256: sha256Text(text), expect: control.expect, observed, toolCalls: trace.toolCalls, agrees });
  }
  return results;
}

async function modelIdentities(input: ExperimentCommandInput, experiment: EvaluationExperiment, experimentDir: string) {
  const runtime = await input.bootstrap.startProcessProviderRegistryRuntime(input.env);
  let resolved;
  const baseUrls = new Map<string, string | undefined>();
  try {
    resolved = input.bootstrap.resolveEvaluationModels({
      requested: experiment.models.map((model) => model.id),
      configuredDefault: runtime.configuredDefaultModelSelection ?? null,
      registry: runtime.runtime.registryService,
    });
    for (const model of experiment.models) {
      const providerId = model.id.slice(0, model.id.indexOf("/"));
      baseUrls.set(model.id, runtime.runtime.registryService.getProvider(providerId)?.config?.api?.baseUrl);
    }
  } catch (error) {
    throw new ExperimentRefusal(error instanceof Error ? error.message : String(error));
  } finally {
    runtime.dispose();
  }
  const identities: ExperimentModelIdentity[] = [];
  for (const model of experiment.models) {
    const entry = resolved.find((candidate) => candidate.id === model.id)!;
    let weightsSha256: string | null = null;
    let servedWeightsFile: string | null = null;
    if (model.weightsFile) {
      const path = resolveUserPath(model.weightsFile, experimentDir);
      const served = await confirmServedWeights({ baseUrl: baseUrls.get(model.id), weightsFile: path });
      if (!served.ok) {
        throw new ExperimentRefusal(
          `The weights of ${model.id} cannot be tied to the model it serves: ${served.reason}. Remove weightsFile to run without a weights identity.`,
        );
      }
      servedWeightsFile = served.servedFile;
      weightsSha256 = await sha256File(path).catch(() => {
        throw new ExperimentRefusal(`The weights file ${path} could not be read.`);
      });
      if (model.weightsSha256 && model.weightsSha256 !== weightsSha256) {
        throw new ExperimentRefusal(`The weights of ${model.id} have SHA-256 ${weightsSha256}, not the declared ${model.weightsSha256}.`);
      }
    }
    identities.push({
      id: model.id,
      local: entry.local,
      promptProfile: entry.promptProfile ?? null,
      weightsSha256,
      declaredWeightsSha256: model.weightsSha256 ?? null,
      servedWeightsFile,
    });
  }
  return { resolved, identities };
}

async function prepare(input: ExperimentCommandInput) {
  const experimentPath = resolve(input.cwd, input.experimentPath);
  const experimentDir = dirname(experimentPath);
  const experiment = await loadExperiment(experimentPath);
  const selected = selectCases(experiment, input.cases);
  const leakage = checkExperimentLeakage({ experiment, heldOut: selected.heldOut, tuning: selected.tuning });
  if (leakage.errors.length > 0) throw new ExperimentRefusal(`Leakage between the conditions and the held-out cases:\n${leakage.errors.join("\n")}`);
  const pinned = await pinEvaluationFixtures(input.projectRoot, selected.heldOut, input.bootstrap.runGit);
  if ("error" in pinned) throw new ExperimentRefusal(pinned.error);
  const corpus = corpusIdentity(pinned.cases);
  if (experiment.corpusSha256 && experiment.corpusSha256 !== corpus.corpusSha256) {
    throw new ExperimentRefusal(`The held-out corpus has SHA-256 ${corpus.corpusSha256}, not the pinned ${experiment.corpusSha256}.`);
  }
  // Reference answers must stay unavailable while the agent works: a fixture that contains the
  // case file (prompt and assertions) lets the agent read them.
  const visible: string[] = [];
  for (const entry of pinned.cases) {
    const probe = await input.bootstrap.runGit(input.projectRoot, ["cat-file", "-e", `${entry.fixture}:${entry.file}`]);
    if (probe.code === 0) visible.push(`${entry.name} (${entry.file})`);
  }
  if (visible.length > 0 && !experiment.allowVisibleCaseFiles) {
    throw new ExperimentRefusal(
      `The fixture of these held-out cases contains their case file, so the agent could read the expected answers: ${visible.join(", ")}. Use a fixture ref without the case files, or set allowVisibleCaseFiles with a reason.`,
    );
  }
  if (experiment.baseline.instructions || experiment.candidate.instructions) {
    for (const commit of new Set(pinned.cases.map((entry) => entry.fixture!))) {
      const probe = await input.bootstrap.runGit(input.projectRoot, ["cat-file", "-e", `${commit}:${INSTRUCTIONS_FILE}`]);
      if (probe.code === 0) throw new ExperimentRefusal(`The fixture ${commit} already has ${INSTRUCTIONS_FILE}; condition instructions would replace it.`);
    }
  }
  const controls = await gradeControls(experiment, experimentDir);
  const audit = await auditBeforeComparison(input, experiment, pinned.cases);
  const head = await input.bootstrap.runGit(input.projectRoot, ["rev-parse", "HEAD"]);
  const models = await modelIdentities(input, experiment, experimentDir);
  const identity = buildExperimentIdentity({
    experiment,
    heldOut: pinned.cases,
    tuning: selected.tuning,
    models: models.identities,
    cliVersion: CLI_VERSION,
    projectHead: head.stdout.trim(),
  });
  const warnings = visible.length > 0 ? [...leakage.warnings, `Case files visible to the agent (allowed: ${experiment.allowVisibleCaseFiles!.reason}): ${visible.join(", ")}.`] : leakage.warnings;
  return { experiment, heldOut: pinned.cases, leakage: { ...leakage, warnings }, controls, identity, models: models.resolved, audit };
}

/**
 * Before any agent starts: every held-out case that will run has its assertions checked on a fresh
 * worktree of its pinned fixture. A case whose assertions all pass there cannot detect a finished
 * task and refuses the experiment unless it is excluded; prompt/test mismatches are reported.
 */
async function auditBeforeComparison(input: ExperimentCommandInput, experiment: EvaluationExperiment, heldOut: readonly EvaluationCaseEntry[]): Promise<ExperimentAudit> {
  const excluded = new Set((experiment.exclude ?? []).map((entry) => entry.case));
  const runnable = heldOut.filter((entry) => !excluded.has(entry.name));
  const worktreeRoot = await createEvaluationWorktreeRoot(input.bootstrap.resolveCliStorageRoot(input.env, input.storageOptions));
  let probes;
  try {
    input.ctx.stderr.write(`Coverage audit: checking ${runnable.length} cases on their unchanged fixtures…\n`);
    probes = await input.bootstrap.probeCasesOnUnchangedFixture({ projectRoot: input.projectRoot, cases: runnable, worktreeRoot, env: input.env });
  } finally {
    await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined);
  }
  const coverage = auditCoverage(probes, experiment.coverageAllow ?? []);
  if (coverage.unknown.length > 0) {
    throw new ExperimentRefusal(`The coverage audit could not check these cases: ${coverage.unknown.map((entry) => `${entry.caseName} (${entry.error})`).join(", ")}.`);
  }
  if (coverage.inadequate.length > 0) {
    throw new ExperimentRefusal(
      `These held-out cases already pass every assertion on the unchanged fixture, so they cannot tell a finished task from no work: ${coverage.inadequate.join(", ")}. Strengthen their assertions, exclude them with reason inadequate-coverage, or list them in coverageAllow with a reason when the expected outcome is no change.`,
    );
  }
  // Over every held-out case, excluded ones included: a mismatch is often why a case was excluded.
  return { coverage, promptTestMismatches: heldOut.flatMap((entry) => promptTestMismatches(entry).map((finding) => ({ ...finding, excluded: excluded.has(entry.name) }))) };
}

async function readLabels(path: string): Promise<ExperimentLabel[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new ExperimentRefusal(`The labels file ${path} could not be read.`);
  }
  return text.split("\n").flatMap((line, index) => {
    if (!line.trim()) return [];
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new ExperimentRefusal(`Line ${index + 1} of the labels file is not JSON.`);
    }
    const parsed = experimentLabelSchema.safeParse(value);
    if (!parsed.success) throw new ExperimentRefusal(`Line ${index + 1} of the labels file is not a valid label: ${parsed.error.issues[0]?.message ?? "invalid"}.`);
    return [parsed.data];
  });
}

interface StoredReport {
  identity: ExperimentIdentity;
  trajectories: GradedTrajectory[];
  controls: unknown[];
  leakageWarnings: string[];
  cancelled: boolean;
  reportSha256: string;
  audit?: ExperimentAudit;
}

async function readReport(path: string): Promise<StoredReport> {
  const value = (await readJson(path, "report")) as Partial<StoredReport> & { format?: string };
  if (value.format !== "orvlet.trace-experiment" || !value.identity || !Array.isArray(value.trajectories)) {
    throw new ExperimentRefusal(`${path} is not an experiment report.`);
  }
  return value as StoredReport;
}

async function regrade(input: ExperimentCommandInput, experiment: EvaluationExperiment, reportPath: string) {
  const report = await readReport(reportPath);
  const manifest = sha256Text(canonicalJson(experiment));
  if (manifest !== report.identity.experimentSha256) {
    throw new ExperimentRefusal("The experiment file changed since the report was written; regrading would use different rules.");
  }
  const base = dirname(reportPath);
  const trajectories: GradedTrajectory[] = [];
  for (const entry of report.trajectories) {
    if (!entry.transcript || !entry.transcriptSha256) {
      trajectories.push(entry);
      continue;
    }
    const path = join(base, entry.transcript);
    const text = await readFile(path, "utf8").catch(() => null);
    if (text === null || sha256Text(text) !== entry.transcriptSha256) {
      throw new ExperimentRefusal(`The retained transcript ${path} is missing or changed.`);
    }
    const trace = parseTrajectory(text.split("\n"));
    trajectories.push({ ...entry, compactions: trace.compactions, compactionAttempts: trace.compactionAttempts, ...gradeTrajectory({ experiment, trace, status: entry.status, totalTokens: entry.totalTokens, costUsd: entry.costUsd, durationMs: entry.durationMs }) });
  }
  const labels = input.labels ? analyzeLabels(trajectories, await readLabels(resolve(input.cwd, input.labels))) : undefined;
  return assembleExperimentReport({
    experiment,
    identity: report.identity,
    leakage: { errors: [], warnings: report.leakageWarnings },
    controls: report.controls,
    trajectories,
    createdAt: new Date().toISOString(),
    cancelled: report.cancelled,
    ...(report.audit ? { audit: report.audit } : {}),
    ...(labels ? { labels } : {}),
    rerun: { regradedFrom: report.reportSha256 },
  });
}

export async function runEvaluationExperimentCommand(input: ExperimentCommandInput): Promise<number> {
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    if (input.grade) {
      const experiment = await loadExperiment(resolve(input.cwd, input.experimentPath));
      const reportPath = resolve(input.cwd, input.grade);
      const report = await regrade(input, experiment, reportPath);
      const out = resolve(input.cwd, input.out ?? reportPath.replace(/\.json$/iu, "-graded.json"));
      await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
      if (input.json) emit(input, { type: "graded", report: out, reportSha256: report.reportSha256, labelled: report.labels?.labelled ?? null });
      else input.ctx.stdout.write(`${out}\n`);
      return EXIT_CODES.ok;
    }
    const prepared = await prepare(input);
    let rerun: { of: string; outcomes?: unknown } | undefined;
    let earlier: StoredReport | undefined;
    if (input.rerun) {
      earlier = await readReport(resolve(input.cwd, input.rerun));
      const differences = identityDifferences(
        earlier.identity as unknown as Record<string, unknown>,
        prepared.identity as unknown as Record<string, unknown>,
        canonicalJson,
      );
      if (differences.length > 0) {
        throw new ExperimentRefusal(`The rerun does not reproduce the earlier experiment; these identity fields differ: ${differences.join(", ")}.`);
      }
      rerun = { of: earlier.reportSha256 };
    }
    const out = resolve(input.cwd, input.out ?? `${prepared.experiment.name.replace(/[^A-Za-z0-9._-]+/gu, "_")}-report.json`);
    const paths = reportPaths(out);
    const excluded = prepared.experiment.exclude ?? [];
    emit(input, {
      type: "experiment-started",
      name: prepared.experiment.name,
      experimentSha256: prepared.identity.experimentSha256,
      corpusSha256: prepared.identity.corpusSha256,
      models: prepared.models.map((model) => model.id),
      heldOut: prepared.heldOut.length,
      excluded: excluded.map((entry) => ({ case: entry.case, reason: entry.reason })),
      plannedTrajectories: plannedTrajectories(prepared.experiment, prepared.heldOut.length - excluded.length, prepared.models.length),
      leakageWarnings: prepared.leakage.warnings,
    });
    const { trajectories, prompts } = await runTrajectories(input, prepared, paths.transcripts, abort.signal);
    if (earlier && rerun) {
      const key = (entry: GradedTrajectory) => canonicalJson([entry.caseName, entry.model, entry.condition, entry.repetition, entry.attempt ?? 1]);
      const before = new Map(earlier.trajectories.map((entry) => [key(entry), entry.verifiedSuccess]));
      const outcomes = trajectories.map((entry) => ({ caseName: entry.caseName, model: entry.model, condition: entry.condition, repetition: entry.repetition, ...(entry.attempt ? { attempt: entry.attempt } : {}), before: before.get(key(entry)) ?? null, after: entry.verifiedSuccess }));
      rerun.outcomes = { matched: outcomes.filter((entry) => entry.before === entry.after).length, total: outcomes.length, entries: outcomes };
    }
    const report = assembleExperimentReport({
      experiment: prepared.experiment,
      identity: prepared.identity,
      leakage: prepared.leakage,
      controls: prepared.controls,
      trajectories,
      createdAt: new Date().toISOString(),
      cancelled: abort.signal.aborted,
      audit: prepared.audit,
      ...(rerun ? { rerun } : {}),
    });
    await writeExperimentFiles(out, report, prompts);
    const exitCode = !abort.signal.aborted && trajectories.every((entry) => !entry.invalid) ? EXIT_CODES.ok : EXIT_CODES.invalid;
    if (input.json) {
      emit(input, {
        type: "experiment-finished",
        report: out,
        reportSha256: report.reportSha256,
        cancelled: report.cancelled,
        exitCode,
        summary: Object.fromEntries(Object.entries(report.summary).map(([model, value]) => [model, { baseline: { ...value.baseline }, candidate: { ...value.candidate } }])),
        paired: { candidateWins: report.paired.candidateWins, baselineWins: report.paired.baselineWins, ties: report.paired.ties },
      });
    } else {
      input.ctx.stdout.write(formatExperimentSummary(report, out));
    }
    return exitCode;
  } catch (error) {
    if (error instanceof ExperimentRefusal) {
      input.ctx.stderr.write(`Error: ${error.message}\n`);
      emit(input, { type: "error", message: error.message, exitCode: 2 });
      return EXIT_CODES.usage;
    }
    throw error;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

const EXIT_CODES = { ok: 0, invalid: 1, usage: 2 } as const;
