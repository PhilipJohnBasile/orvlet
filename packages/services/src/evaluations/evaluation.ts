import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import type {
  EvaluationCasesResult,
  EvaluationRunChange,
  EvaluationRunDetail,
  EvaluationRunSummary,
  EvaluationWorkspaceRef,
} from "@orvlet/shared/evaluations";
import type {
  EvaluationScore,
  EvaluationScorer,
  EvaluationScorerInput,
  FailureCohort,
  ImprovementProposal,
  ScoringEstimate,
} from "@orvlet/shared/evaluation-insights";
import type {
  EvaluationExperimentListing,
  EvaluationExperimentRunState,
} from "@orvlet/shared/evaluation-experiment-protocol";
import type { JudgeAgreementLine } from "@orvlet/shared/judge-agreement";
import type { ToolProtocolScorecard } from "@orvlet/shared/tool-protocol-eval";
import { createServiceDescriptor } from "../descriptors.js";

/** Local Host evaluations (specs/evaluations.md). Local workspaces only. */
export interface IEvaluationService {
  /** The project's cases and file problems, from `orvlet eval --list --json`. */
  listCases(ref: EvaluationWorkspaceRef): Promise<EvaluationCasesResult>;
  /** Starts a run; refused while another run of the same workspace is running. */
  startRun(
    params: EvaluationWorkspaceRef & { cases: string[]; models: string[]; parallel: boolean },
  ): Promise<EvaluationRunSummary>;
  /** Stops a running run; its current case is cancelled and its worktree removed. */
  cancelRun(params: { runId: string }): Promise<EvaluationRunSummary | null>;
  listRuns(ref: EvaluationWorkspaceRef): Promise<EvaluationRunSummary[]>;
  getRun(params: { runId: string }): Promise<EvaluationRunDetail | null>;
  /** Writes a bundled benchmark suite into the project (`orvlet eval --add-suite`). */
  addSuite(params: EvaluationWorkspaceRef & { suite: string }): Promise<{ path: string }>;
  /** Judges of the project (specs/post-run-model-scorers.md). */
  listScorers(ref: EvaluationWorkspaceRef): Promise<EvaluationScorer[]>;
  saveScorer(params: EvaluationWorkspaceRef & { scorerId?: string; scorer: EvaluationScorerInput }): Promise<EvaluationScorer[]>;
  deleteScorer(params: EvaluationWorkspaceRef & { scorerId: string }): Promise<EvaluationScorer[]>;
  /** Scores every result of a finished run with the enabled (or chosen) judges; resolves when admitted. */
  scoreRun(params: EvaluationWorkspaceRef & { runId: string; scorerIds?: string[]; confirmAmountUsd?: number }): Promise<void>;
  /** What Score run can cost at most at the user's own model prices; above the cap it needs `confirmAmountUsd` (row 2738). */
  estimateScoreRun(params: EvaluationWorkspaceRef & { runId: string; scorerIds?: string[] }): Promise<ScoringEstimate>;
  /** Scores of one of the project's runs; empty for a run of another project. */
  getRunScores(params: EvaluationWorkspaceRef & { runId: string }): Promise<{ scores: EvaluationScore[]; scoring: boolean; agreement?: JudgeAgreementLine[] }>;
  /** Failure cohorts of the latest runs and the stored proposals (specs/failure-cohort-proposals.md). */
  listFailurePatterns(ref: EvaluationWorkspaceRef): Promise<{ cohorts: FailureCohort[]; proposals: ImprovementProposal[] }>;
  draftProposal(params: EvaluationWorkspaceRef & { cohortKey: string; model: string }): Promise<ImprovementProposal>;
  /** Records the decision on a pending proposal of the project; a decided proposal is final. */
  decideProposal(params: EvaluationWorkspaceRef & { proposalId: string; decision: "accepted" | "rejected" }): Promise<ImprovementProposal | null>;
  /** Experiment files, recent reports and the running experiment of the project (specs/trace-evaluation-experiments.md). */
  listExperiments(ref: EvaluationWorkspaceRef): Promise<EvaluationExperimentListing>;
  /** Starts `orvlet eval --experiment` for a project experiment file; one per project at a time. */
  startExperiment(params: EvaluationWorkspaceRef & { file: string }): Promise<EvaluationExperimentRunState>;
  getExperimentRun(params: { runId: string }): Promise<EvaluationExperimentRunState | null>;
  /** Stops a running experiment; the CLI still writes its cancelled report. */
  cancelExperiment(params: { runId: string }): Promise<EvaluationExperimentRunState | null>;
  /** Offline deterministic 24-turn mock-tool protocol benchmark against a local endpoint (specs/tool-protocol-eval.md). */
  runToolProtocolBenchmark?(params: {
    endpoint: string;
    model: string;
    timeoutMs?: number;
  }): Promise<ToolProtocolScorecard>;
  readonly onDidChangeRun: Event<EvaluationRunChange>;
}

export const IEvaluationService = createServiceDescriptor<IEvaluationService>(
  ServiceChannels.Evaluations,
);
