// `orvlet improve evaluate`: the unchanged baseline and the candidate on the regression case and the
// pinned held-out cases, through the ordinary evaluation runner (specs/reviewed-agent-improvement.md,
// "Evaluate"). The project's own files are never written; only private worktrees are prepared.
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { EvaluationCaseEntry, EvaluationResult } from "@orvlet/shared/evaluations";
import { appendAuditEvent, sha256 } from "./improvement-audit.js";
import { conditionTotals, decideImprovementGate } from "./improvement-gate.js";
import { heldOutCaseHash, resolveCommit, type ImprovementProjectDeps } from "./improvement-propose.js";
import type { ImprovementEvaluation } from "./improvement-schema.js";
import { readTargetText, writeArtifact, type LoadedImprovement } from "./improvement-store.js";

export type ImprovementCondition = "baseline" | "candidate";

/** Runs the given cases for one condition; `prepare` must be awaited in each worktree before the agent starts. */
export type RunImprovementCondition = (input: {
  condition: ImprovementCondition;
  cases: readonly EvaluationCaseEntry[];
  prepare: (cwd: string) => Promise<void>;
}) => Promise<EvaluationResult[]>;

/** Writes the condition's exact target bytes into an evaluation worktree and checks them. */
export async function writeTargetIntoWorktree(cwd: string, target: string, content: string): Promise<void> {
  const path = join(cwd, target);
  if (relative(cwd, path).startsWith("..")) throw new Error(`${target} is outside the worktree.`);
  const existing = await lstat(path).catch(() => null);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`${target} is not a regular file in the evaluation worktree.`);
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  if (sha256(await readFile(path)) !== sha256(content)) throw new Error(`${target} could not be prepared in the evaluation worktree.`);
}

export async function evaluateImprovement(input: {
  improvement: LoadedImprovement;
  storageRoot: string;
  models: readonly string[];
  restricted: boolean;
  deps: ImprovementProjectDeps;
  runCondition: RunImprovementCondition;
}): Promise<ImprovementEvaluation> {
  const { improvement, deps } = input;
  const now = deps.now ?? (() => new Date());
  if (improvement.status === "adopted") {
    throw new Error(`${improvement.id} is adopted; roll it back before evaluating it again.`);
  }
  const target = improvement.proposal.target;
  const current = await readTargetText(improvement.projectRoot, target);
  if (current === null || sha256(current) !== improvement.proposal.baseSha256) {
    throw new Error(`${target} changed since the proposal, so the baseline is no longer the recorded one. Propose the correction again.`);
  }
  const discovery = await deps.discoverCases(improvement.projectRoot);
  const fixtures: Record<string, string> = {};
  const heldOut: EvaluationCaseEntry[] = [];
  for (const recorded of improvement.proposal.heldOut) {
    const entry = discovery.cases.find((candidate) => candidate.name === recorded.name);
    if (!entry) throw new Error(`The held-out case ${recorded.name} no longer exists.`);
    if (heldOutCaseHash(entry) !== recorded.sha256) {
      throw new Error(`The held-out case ${recorded.name} changed since the proposal; the held-out set must stay fixed.`);
    }
    const ref = entry.fixture ?? "HEAD";
    fixtures[ref] ??= await resolveCommit(deps, improvement.projectRoot, ref);
    heldOut.push({ ...entry, fixture: fixtures[ref]! });
  }
  const regressionEntry: EvaluationCaseEntry = {
    ...improvement.regressionCase,
    file: relative(improvement.projectRoot, join(improvement.directory, "regression-case.json")),
  };
  fixtures[improvement.regressionCase.fixture!] = improvement.regressionCase.fixture!;
  const cases = [regressionEntry, ...heldOut];
  const startedAt = now().toISOString();
  const candidate = await input.runCondition({
    condition: "candidate",
    cases,
    prepare: (cwd) => writeTargetIntoWorktree(cwd, target, improvement.candidate),
  });
  const baseline = await input.runCondition({
    condition: "baseline",
    cases,
    prepare: (cwd) => writeTargetIntoWorktree(cwd, target, improvement.base),
  });
  const gate = decideImprovementGate({
    regressionCaseName: improvement.proposal.regressionCaseName,
    heldOutNames: heldOut.map((entry) => entry.name),
    models: input.models,
    baseline,
    candidate,
  });
  const sequence = improvement.evaluations.length + 1;
  const evaluation: ImprovementEvaluation = {
    schemaVersion: 1,
    id: improvement.id,
    sequence,
    startedAt,
    finishedAt: now().toISOString(),
    models: [...input.models],
    restricted: input.restricted,
    baseSha256: improvement.proposal.baseSha256,
    candidateSha256: improvement.proposal.candidateSha256,
    fixtures,
    baseline,
    candidate,
    totals: { baseline: conditionTotals(baseline), candidate: conditionTotals(candidate) },
    gate,
  };
  const file = `evaluation-${sequence}.json`;
  const evaluationSha256 = await writeArtifact(improvement.directory, file, `${JSON.stringify(evaluation, null, 2)}\n`);
  await appendAuditEvent({
    directory: improvement.directory,
    storageRoot: input.storageRoot,
    projectRoot: improvement.projectRoot,
    id: improvement.id,
    chain: improvement.chain,
    type: "evaluated",
    actor: null,
    details: {
      file,
      sha256: evaluationSha256,
      gatePassed: gate.passed,
      baseSha256: evaluation.baseSha256,
      candidateSha256: evaluation.candidateSha256,
      models: input.models.join(", "),
      restricted: input.restricted,
    },
    now,
  });
  return evaluation;
}
