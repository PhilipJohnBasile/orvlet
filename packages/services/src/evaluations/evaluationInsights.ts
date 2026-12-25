// Judges and failure proposals of the Local Host evaluation service (specs/post-run-model-scorers.md,
// specs/failure-cohort-proposals.md). Models are called through the project's agent.
import { randomInt, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import {
  COHORT_RUN_WINDOW,
  EVALUATION_JUDGE_QUERY_SOURCE,
  EVALUATION_PROPOSAL_QUERY_SOURCE,
  JUDGE_MAX_OUTPUT_TOKENS,
  JUDGE_TRANSCRIPT_MAX_BYTES,
  JUDGE_TIMEOUT_MS,
  PROPOSAL_EVIDENCE_LIMIT,
  PROPOSAL_MAX_OUTPUT_TOKENS,
  PROPOSAL_TIMEOUT_MS,
  buildAnchorJudgeMessages,
  buildJudgeMessages,
  buildProposalMessages,
  evaluationScorerInputSchema,
  failureCohorts,
  finalAnswerFromTranscript,
  judgeScorerAnchors,
  scoreFromVerdict,
  DEFAULT_SCORING_COST_CAP_USD,
  worstCaseJudgeCostUsd,
  type ScoringEstimate,
  parseJudgeAnswer,
  parseProposalAnswer,
  sampledForScoring,
  type EvaluationScore,
  type EvaluationScorer,
  type EvaluationScorerInput,
  type FailureCohort,
  type ImprovementProposal,
} from "@orvlet/shared/evaluation-insights";
import type { AnchorVerdict } from "@orvlet/shared/anchor-check";
import type { EvaluationCaseEntry, EvaluationWorkspaceRef } from "@orvlet/shared/evaluations";
import { AUDIT_SCORER_SUFFIX, judgeAgreement, type JudgeAgreementLine } from "@orvlet/shared/judge-agreement";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import * as insightsRepo from "./evaluationInsightsRepo.js";
import type { EvaluationResultsRepo } from "./evaluationResultsRepo.js";
import type { IEvaluationService } from "./evaluation.js";

const logger = createServiceLogger("evaluations");

export interface EvaluationTextGenerator {
  generateText(params: {
    workspacePath: string;
    selection: { providerId: string; modelId: string; options?: { reasoningLevel: string } };
    messages: Array<{ role: "system" | "user"; content: string }>;
    querySource: string;
    maxOutputTokens: number;
    requestTimeoutMs: number;
    signal: AbortSignal;
  }): Promise<{ text: string }>;
  /** The level used when none was chosen: the first the model's configuration lists. */
  defaultReasoningLevel?: (model: string) => string | undefined;
  /** The user's own price of a `provider/model`, when they entered one (specs/model-cost-and-budgets.md). */
  modelPrice?: (model: string) => import("@orvlet/shared/model-config").ModelPriceData | undefined;
}

export class EvaluationInsightError extends Error {}

/**
 * The last `JUDGE_TRANSCRIPT_MAX_BYTES` of a transcript (the final answer is its last result line),
 * or "" when it cannot be read. A huge transcript is never read into memory whole.
 */
export async function readTranscriptTail(path: string, maxBytes = JUDGE_TRANSCRIPT_MAX_BYTES): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function selectionOf(model: string, level: string | null | undefined, generator: EvaluationTextGenerator) {
  const slash = model.indexOf("/");
  const reasoningLevel = level ?? generator.defaultReasoningLevel?.(model);
  return {
    providerId: model.slice(0, slash),
    modelId: model.slice(slash + 1),
    ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
  };
}

export function createEvaluationInsights(options: {
  repo: EvaluationResultsRepo;
  generator?: EvaluationTextGenerator;
  listCases: (workspacePath: string) => Promise<EvaluationCaseEntry[]>;
  onChange: (workspaceKey: string, runId: string) => void;
  now: () => number;
  /** Uniform in [0, 1). */
  random?: () => number;
}) {
  const random = options.random ?? (() => randomInt(1_000_000) / 1_000_000);
  const scoring = new Map<string, AbortController>();
  const db = () => options.repo.connection();

  const requireGenerator = () => {
    if (!options.generator) throw new EvaluationInsightError("This Host cannot call models for evaluations.");
    return options.generator;
  };

  async function scoreOne(input: {
    workspacePath: string;
    runId: string;
    resultSeq: number;
    scorer: EvaluationScorer;
    cases: EvaluationCaseEntry[];
    anchors: AnchorVerdict;
    signal: AbortSignal;
  }): Promise<void> {
    const run = options.repo.getRun(input.runId);
    const result = run?.results[input.resultSeq - 1];
    if (!run || !result) return;
    const { scorer } = input;
    const base = {
      runId: input.runId,
      resultSeq: input.resultSeq,
      scorerId: scorer.id,
      scorerName: scorer.name,
      judgeModel: scorer.judgeModel,
      scaleMin: scorer.scaleMin,
      scaleMax: scorer.scaleMax,
    };
    let score: EvaluationScore;
    if (!input.anchors.passed) {
      // The judge cannot tell the committed good anchor from the bad one: its scores are withheld (row 2732).
      insightsRepo.saveScore(db(), { ...base, status: "error", score: null, passed: null, reasoning: null, error: input.anchors.summary, scoredAt: options.now() });
      return;
    }
    try {
      const transcript = result.transcriptPath ? await readTranscriptTail(result.transcriptPath) : "";
      const casePrompt = input.cases.find((entry) => entry.name === result.caseName)?.prompt ?? "(The case's prompt is no longer in the project.)";
      const messages = buildJudgeMessages({ scorer, casePrompt, result, finalAnswer: finalAnswerFromTranscript(transcript) });
      const answer = await requireGenerator().generateText({
        workspacePath: input.workspacePath,
        selection: selectionOf(scorer.judgeModel, scorer.reasoningLevel, requireGenerator()),
        messages: [
          { role: "system", content: messages.system },
          { role: "user", content: messages.user },
        ],
        querySource: EVALUATION_JUDGE_QUERY_SOURCE,
        maxOutputTokens: JUDGE_MAX_OUTPUT_TOKENS,
        requestTimeoutMs: JUDGE_TIMEOUT_MS,
        signal: input.signal,
      });
      const verdict = parseJudgeAnswer(answer.text, scorer);
      score = verdict.ok
        ? { ...base, status: "scored", ...scoreFromVerdict(verdict, scorer, result.status, input.anchors.summary), error: null, scoredAt: options.now() }
        : { ...base, status: "error", score: null, passed: null, reasoning: null, error: verdict.error, scoredAt: options.now() };
    } catch (error) {
      if (input.signal.aborted) return;
      score = { ...base, status: "error", score: null, passed: null, reasoning: null, error: (error instanceof Error ? error.message : String(error)).slice(0, 500), scoredAt: options.now() };
    }
    insightsRepo.saveScore(db(), score);
  }

  /** What scoring `results` results with these judges can cost at most, and whether it needs the user's confirmation (row 2738). */
  function estimateScoring(resultCount: number, scorers: readonly EvaluationScorer[]): ScoringEstimate {
    // An audit judge (row 2731) scores every fourth result with its own model, after its own two anchors.
    const entries = scorers.flatMap((scorer) => [
      { name: scorer.name, model: scorer.judgeModel, rubric: scorer.instructions.length, requests: 2 + resultCount },
      ...(scorer.auditJudgeModel ? [{ name: `${scorer.name} (audit)`, model: scorer.auditJudgeModel, rubric: scorer.instructions.length, requests: 2 + Math.ceil(resultCount / 4) }] : []),
    ]);
    const judges = entries.map((entry) => ({
      name: entry.name,
      model: entry.model,
      requests: entry.requests,
      worstCaseUsd: worstCaseJudgeCostUsd({ requests: entry.requests, rubricChars: entry.rubric, price: options.generator?.modelPrice?.(entry.model) }),
    }));
    const worstCaseUsd = Math.round(judges.reduce((sum, judge) => sum + (judge.worstCaseUsd ?? 0), 0) * 1e6) / 1e6;
    return { worstCaseUsd, capUsd: DEFAULT_SCORING_COST_CAP_USD, needsConfirmation: worstCaseUsd > DEFAULT_SCORING_COST_CAP_USD, judges };
  }

  /** Judges the committed good and bad anchors with this judge; an unscored anchor fails the check. */
  async function checkAnchors(workspacePath: string, scorer: EvaluationScorer, signal: AbortSignal): Promise<AnchorVerdict | null> {
    const scores: Record<"good" | "bad", number> = { good: Number.NaN, bad: Number.NaN };
    for (const which of ["good", "bad"] as const) {
      const messages = buildAnchorJudgeMessages(scorer, which);
      try {
        const answer = await requireGenerator().generateText({
          workspacePath,
          selection: selectionOf(scorer.judgeModel, scorer.reasoningLevel, requireGenerator()),
          messages: [
            { role: "system", content: messages.system },
            { role: "user", content: messages.user },
          ],
          querySource: EVALUATION_JUDGE_QUERY_SOURCE,
          maxOutputTokens: JUDGE_MAX_OUTPUT_TOKENS,
          requestTimeoutMs: JUDGE_TIMEOUT_MS,
          signal,
        });
        const verdict = parseJudgeAnswer(answer.text, scorer);
        if (verdict.ok) scores[which] = verdict.score;
      } catch {
        if (signal.aborted) return null;
      }
    }
    return judgeScorerAnchors(scorer, scores);
  }

  /** Scores the run's results in the background; one job per run. */
  function startScoring(workspace: { path: string; key: string }, runId: string, plan: (seq: number, scorer: EvaluationScorer) => boolean, scorers: EvaluationScorer[]) {
    if (scoring.has(runId)) throw new EvaluationInsightError("This run is already being scored.");
    const run = options.repo.getRun(runId);
    if (!run) throw new EvaluationInsightError("Unknown run.");
    const controller = new AbortController();
    scoring.set(runId, controller);
    const job = async () => {
      const cases = await options.listCases(workspace.path).catch(() => [] as EvaluationCaseEntry[]);
      const anchorVerdicts = new Map<string, AnchorVerdict>();
      for (let seq = 1; seq <= run.results.length; seq += 1) {
        for (const scorer of scorers) {
          if (controller.signal.aborted) return;
          if (!plan(seq, scorer)) continue;
          let anchors = anchorVerdicts.get(scorer.id);
          if (!anchors) {
            const checked = await checkAnchors(workspace.path, scorer, controller.signal);
            if (!checked) return;
            anchors = checked;
            anchorVerdicts.set(scorer.id, checked);
          }
          await scoreOne({ workspacePath: workspace.path, runId, resultSeq: seq, scorer, cases, anchors, signal: controller.signal });
          options.onChange(workspace.key, runId);
          // Row 2731: every fourth result is also scored by the audit judge of another model family.
          if (scorer.auditJudgeModel && (seq - 1) % 4 === 0 && !controller.signal.aborted) {
            // The audit judge is a different model, so it separates the golden anchors itself.
            const audit: EvaluationScorer = { ...scorer, id: `${scorer.id}${AUDIT_SCORER_SUFFIX}`, name: `${scorer.name} (audit)`, judgeModel: scorer.auditJudgeModel };
            let auditAnchors = anchorVerdicts.get(audit.id);
            if (!auditAnchors) {
              auditAnchors = (await checkAnchors(workspace.path, audit, controller.signal)) ?? undefined;
              if (!auditAnchors) return;
              anchorVerdicts.set(audit.id, auditAnchors);
            }
            await scoreOne({ workspacePath: workspace.path, runId, resultSeq: seq, scorer: audit, cases, anchors: auditAnchors, signal: controller.signal });
            options.onChange(workspace.key, runId);
          }
        }
      }
    };
    return job()
      .catch((error) => logger.warn(undefined, "Scoring a run failed", { runId, error: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        scoring.delete(runId);
        options.onChange(workspace.key, runId);
      });
  }

  function failurePatterns(workspaceKey: string): { cohorts: FailureCohort[]; proposals: ImprovementProposal[] } {
    const runs = options.repo
      .listRuns(workspaceKey, COHORT_RUN_WINDOW)
      .map((summary) => {
        const detail = options.repo.getRun(summary.runId);
        return detail
          ? { runId: detail.runId, startedAt: detail.startedAt, results: detail.results, scores: insightsRepo.listScores(db(), detail.runId).filter((score) => !score.scorerId.endsWith(AUDIT_SCORER_SUFFIX)) }
          : null;
      })
      .filter((run): run is NonNullable<typeof run> => run !== null);
    return { cohorts: failureCohorts(runs), proposals: insightsRepo.listProposals(db(), workspaceKey) };
  }

  return {
    listScorers: (workspaceKey: string) => insightsRepo.listScorers(db(), workspaceKey),

    saveScorer(workspaceKey: string, input: EvaluationScorerInput, scorerId?: string) {
      const parsed = evaluationScorerInputSchema.safeParse(input);
      if (!parsed.success) throw new EvaluationInsightError(parsed.error.issues[0]?.message ?? "The judge is not valid.");
      const existing = scorerId ? insightsRepo.getScorer(db(), scorerId) : null;
      if (scorerId && (!existing || existing.workspaceKey !== workspaceKey)) throw new EvaluationInsightError("Unknown judge.");
      if (insightsRepo.listScorers(db(), workspaceKey).some((scorer) => scorer.name === parsed.data.name && scorer.id !== scorerId)) {
        throw new EvaluationInsightError("A judge with this name already exists.");
      }
      insightsRepo.upsertScorer(db(), { ...parsed.data, id: scorerId ?? randomUUID(), workspaceKey, createdAt: existing?.createdAt ?? options.now() });
      return insightsRepo.listScorers(db(), workspaceKey);
    },

    deleteScorer(workspaceKey: string, scorerId: string) {
      const existing = insightsRepo.getScorer(db(), scorerId);
      if (existing?.workspaceKey === workspaceKey) insightsRepo.deleteScorer(db(), scorerId);
      return insightsRepo.listScorers(db(), workspaceKey);
    },

    /** After a finished run: each enabled judge scores each result with its sample rate. */
    autoScore(workspace: { path: string; key: string }, runId: string) {
      if (!options.generator) return;
      const scorers = insightsRepo.listScorers(db(), workspace.key).filter((scorer) => scorer.enabled && scorer.sampleRate > 0);
      if (scorers.length === 0) return;
      const run = options.repo.getRun(runId);
      const estimate = estimateScoring(run?.results.length ?? 0, scorers);
      if (estimate.needsConfirmation && run) {
        // A paid scoring job above the cap never starts by itself: each result records why, and Score run asks first.
        const reason = `Not scored: worst-case cost $${estimate.worstCaseUsd.toFixed(2)} is above the $${estimate.capUsd.toFixed(2)} cap. Use Score run and confirm the amount.`;
        for (let seq = 1; seq <= run.results.length; seq += 1) {
          for (const scorer of scorers) insightsRepo.saveScore(db(), { runId, resultSeq: seq, scorerId: scorer.id, scorerName: scorer.name, judgeModel: scorer.judgeModel, scaleMin: scorer.scaleMin, scaleMax: scorer.scaleMax, status: "error", score: null, passed: null, reasoning: null, error: reason, scoredAt: options.now() });
        }
        options.onChange(workspace.key, runId);
        return;
      }
      void startScoring(workspace, runId, (_seq, scorer) => sampledForScoring(scorer.sampleRate, random()), scorers);
    },

    /** Every result of the run with every enabled (or chosen) judge; resolves when admitted. */
    /** The worst-case cost of Score run for the chosen (or enabled) judges, before anything is requested. */
    estimateScoreRun(workspace: { path: string; key: string }, runId: string, scorerIds?: readonly string[]): ScoringEstimate {
      const run = options.repo.getRun(runId);
      if (!run || run.workspaceKey !== workspace.key) throw new EvaluationInsightError("Unknown run.");
      const scorers = insightsRepo.listScorers(db(), workspace.key).filter((scorer) => scorer.enabled && (!scorerIds || scorerIds.includes(scorer.id)));
      return estimateScoring(run.results.length, scorers);
    },

    scoreRun(workspace: { path: string; key: string }, runId: string, scorerIds?: readonly string[], confirmAmountUsd?: number) {
      requireGenerator();
      const run = options.repo.getRun(runId);
      if (!run || run.workspaceKey !== workspace.key) throw new EvaluationInsightError("Unknown run.");
      if (run.status === "running") throw new EvaluationInsightError("Score a run after it finished.");
      const scorers = insightsRepo
        .listScorers(db(), workspace.key)
        .filter((scorer) => scorer.enabled && (!scorerIds || scorerIds.includes(scorer.id)));
      if (scorers.length === 0) throw new EvaluationInsightError("Add or enable a judge first.");
      const estimate = estimateScoring(run.results.length, scorers);
      if (estimate.needsConfirmation && !(confirmAmountUsd !== undefined && Number.isFinite(confirmAmountUsd) && confirmAmountUsd >= estimate.worstCaseUsd)) {
        throw new EvaluationInsightError(`Scoring this run could cost up to $${estimate.worstCaseUsd.toFixed(2)} (worst case), above the $${estimate.capUsd.toFixed(2)} cap. Confirm that amount to run it.`);
      }
      return { done: startScoring(workspace, runId, () => true, scorers) };
    },

    isScoring: (runId: string) => scoring.has(runId),
    listScores: (runId: string) => insightsRepo.listScores(db(), runId),

    failurePatterns,

    async draftProposal(workspace: { path: string; key: string }, cohortKey: string, model: string): Promise<ImprovementProposal> {
      const generator = requireGenerator();
      const cohort = failurePatterns(workspace.key).cohorts.find((entry) => entry.key === cohortKey);
      if (!cohort) throw new EvaluationInsightError("This failure pattern is no longer in the latest runs.");
      const messages = buildProposalMessages(cohort);
      const answer = await generator.generateText({
        workspacePath: workspace.path,
        selection: selectionOf(model, null, generator),
        messages: [
          { role: "system", content: messages.system },
          { role: "user", content: messages.user },
        ],
        querySource: EVALUATION_PROPOSAL_QUERY_SOURCE,
        maxOutputTokens: PROPOSAL_MAX_OUTPUT_TOKENS,
        requestTimeoutMs: PROPOSAL_TIMEOUT_MS,
        signal: AbortSignal.timeout(PROPOSAL_TIMEOUT_MS),
      });
      const parsed = parseProposalAnswer(answer.text);
      if (!parsed.ok) throw new EvaluationInsightError(parsed.error);
      const proposal: ImprovementProposal = {
        ...parsed.proposal,
        id: randomUUID(),
        workspaceKey: workspace.key,
        cohortKey: cohort.key,
        signature: cohort.signature,
        evidence: cohort.evidence.slice(0, PROPOSAL_EVIDENCE_LIMIT).map((entry) => ({ runId: entry.runId, caseName: entry.caseName, model: entry.model })),
        model,
        status: "pending_review",
        createdAt: options.now(),
        decidedAt: null,
      };
      insightsRepo.insertProposal(db(), proposal);
      return proposal;
    },

    decideProposal(workspaceKey: string, proposalId: unknown, decision: unknown): ImprovementProposal | null {
      if (decision !== "accepted" && decision !== "rejected") throw new EvaluationInsightError("Choose accept or reject.");
      if (typeof proposalId !== "string" || !proposalId) throw new EvaluationInsightError("Unknown proposal.");
      const result = insightsRepo.decideProposal(db(), workspaceKey, proposalId, decision, options.now());
      if (result.ok) return result.proposal;
      if (result.reason === "unknown") return null;
      if (result.proposal?.status === decision) return result.proposal;
      throw new EvaluationInsightError("This proposal was already decided.");
    },

    /** Scores of a run of the workspace; none for a run of another workspace or an unknown run. */
    runScores(workspaceKey: string, runId: string): { scores: EvaluationScore[]; scoring: boolean; agreement: JudgeAgreementLine[] } {
      const run = options.repo.getRun(runId);
      if (!run || run.workspaceKey !== workspaceKey) return { scores: [], scoring: false, agreement: [] };
      const all = insightsRepo.listScores(db(), runId);
      const agreement: JudgeAgreementLine[] = [];
      for (const scorer of insightsRepo.listScorers(db(), workspaceKey)) {
        if (!scorer.auditJudgeModel) continue;
        const own = all.filter((score) => score.scorerId === scorer.id && score.status === "scored" && score.score !== null);
        const pairs = all
          .filter((score) => score.scorerId === `${scorer.id}${AUDIT_SCORER_SUFFIX}` && score.status === "scored" && score.score !== null)
          .flatMap((audit) => {
            const primary = own.find((score) => score.resultSeq === audit.resultSeq);
            return primary ? [{ primary: primary.score as number, audit: audit.score as number }] : [];
          });
        if (pairs.length === 0) continue;
        const line = judgeAgreement(pairs.map((pair) => pair.primary), pairs.map((pair) => pair.audit), scorer.auditAlarmThreshold);
        agreement.push({ ...line, scorerId: scorer.id, scorerName: scorer.name, auditModel: scorer.auditJudgeModel });
      }
      return { scores: all, scoring: scoring.has(runId), agreement };
    },

    disposeAll() {
      for (const controller of scoring.values()) controller.abort();
    },
  };
}

type EvaluationInsights = ReturnType<typeof createEvaluationInsights>;

/**
 * The judge, score and proposal methods of IEvaluationService over the insights, with the
 * service's workspace check and its request error for user-facing refusals.
 */
export function evaluationInsightMethods(
  insights: EvaluationInsights,
  localWorkspace: (ref: EvaluationWorkspaceRef) => { path: string; key: string },
  requestError: (message: string) => Error,
): Pick<
  IEvaluationService,
  "listScorers" | "saveScorer" | "deleteScorer" | "scoreRun" | "estimateScoreRun" | "getRunScores" | "listFailurePatterns" | "draftProposal" | "decideProposal"
> {
  const guard = async <T>(work: () => T | Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof EvaluationInsightError) throw requestError(error.message);
      throw error;
    }
  };
  return {
    listScorers: async (ref) => insights.listScorers(localWorkspace(ref).key),
    saveScorer: (params) => guard(() => insights.saveScorer(localWorkspace(params).key, params.scorer, params.scorerId)),
    deleteScorer: async (params) => insights.deleteScorer(localWorkspace(params).key, params.scorerId),
    scoreRun: (params) =>
      guard(() => {
        insights.scoreRun(localWorkspace(params), params.runId, params.scorerIds, params.confirmAmountUsd);
      }),
    estimateScoreRun: (params) => guard(() => insights.estimateScoreRun(localWorkspace(params), params.runId, params.scorerIds)),
    getRunScores: async (params) => insights.runScores(localWorkspace(params).key, params.runId),
    listFailurePatterns: async (ref) => insights.failurePatterns(localWorkspace(ref).key),
    draftProposal: (params) => guard(() => insights.draftProposal(localWorkspace(params), params.cohortKey, params.model)),
    decideProposal: (params) =>
      guard(() => insights.decideProposal(localWorkspace(params).key, params.proposalId, params.decision)),
  };
}
