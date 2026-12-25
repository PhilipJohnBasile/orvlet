import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import type { ClaimCapsule } from "@orvlet/shared/claim-capsule";
import type {
  ArenaStanding,
  ArenaVerdict,
  ArenaVoteRecord,
  ComparisonPreset,
  CouncilChairStrategy,
  CouncilSessionConfig,
  CrossLabMotion,
  DecisionId,
  DecisionLedgerEntry,
  ModelComparisonMode,
  ModelComparisonSummary,
  ModelComparisonView,
} from "@orvlet/shared/model-comparisons";
import { createServiceDescriptor } from "../descriptors.js";

export interface ModelComparisonWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface ModelComparisonChange {
  comparisonId: string;
  /** Absent when the comparison was deleted. */
  summary?: ModelComparisonSummary;
}

export interface DecisionLedgerChange {
  workspaceKey: string;
  decisionId: DecisionId;
}

/** Model comparisons and the blind arena on the Local Host (specs/model-comparisons.md). */
export interface IModelComparisonService {
  listComparisons(): Promise<ModelComparisonSummary[]>;
  getComparison(params: { comparisonId: string }): Promise<ModelComparisonView | null>;
  createComparison(params: {
    mode: ModelComparisonMode;
    models: string[];
    /** Per model (same order); null: the model's first reasoning level. */
    reasoningLevels?: Array<string | null>;
    title?: string;
    config?: CouncilSessionConfig;
    /** The conversation this comparison is started from (row 3229). */
    origin?: import("@orvlet/shared/model-comparisons").ComparisonOrigin;
  }): Promise<ModelComparisonView>;
  renameComparison(params: { comparisonId: string; title: string }): Promise<ModelComparisonView>;
  deleteComparison(params: { comparisonId: string }): Promise<void>;
  /**
   * Sends one prompt to every model of the comparison through the workspace's agent. Resolves when
   * the turn is admitted; answers arrive through `onDidChangeComparison`.
   */
  sendPrompt(params: ModelComparisonWorkspaceRef & { comparisonId: string; prompt: string; config?: CouncilSessionConfig }): Promise<ModelComparisonView>;
  /** Cancels the running turn's requests; unfinished answers become "Stopped". */
  stopTurn(params: { comparisonId: string }): Promise<void>;
  vote(params: { comparisonId: string; turnId: string; verdict: ArenaVerdict; note?: string }): Promise<ModelComparisonView>;
  /**
   * Asks the chair model for a council verdict over one finished turn (specs/model-council.md).
   * Resolves when the council is admitted (the verdict is `pending`); the finished verdict
   * arrives through `onDidChangeComparison`.
   */
  runCouncil(
    params: ModelComparisonWorkspaceRef & {
      comparisonId: string;
      turnId: string;
      chairModel: string;
      config?: CouncilSessionConfig;
      chairStrategy?: CouncilChairStrategy;
    },
  ): Promise<ModelComparisonView>;
  leaderboard(): Promise<{ standings: ArenaStanding[]; votes: ArenaVoteRecord[] }>;
  listPresets(): Promise<ComparisonPreset[]>;
  savePreset(params: { name: string; mode: ModelComparisonMode; models: string[] }): Promise<ComparisonPreset[]>;
  deletePreset(params: { presetId: string }): Promise<ComparisonPreset[]>;
  /** 5x5 Cross-Lab Council: commit edited numbered motions and launch Wave 2 into the existing seat contexts. */
  approveCrossLabBallot(
    params: ModelComparisonWorkspaceRef & {
      comparisonId: string;
      turnId: string;
      motions: CrossLabMotion[];
    },
  ): Promise<ModelComparisonView>;
  /** 5x5 Cross-Lab Council: retry a single failed or invalid seat without re-running healthy seats. */
  retryCrossLabSeat(
    params: ModelComparisonWorkspaceRef & {
      comparisonId: string;
      turnId: string;
      wave: 1 | 2;
      seatId: string;
      useFallback?: boolean;
    },
  ): Promise<ModelComparisonView>;
  /** 5x5 Cross-Lab Council: atomically record a settled turn into the workspace Decision Ledger (D-NN). */
  ratifyCrossLabDecision(
    params: ModelComparisonWorkspaceRef & {
      comparisonId: string;
      turnId: string;
      supersedesDecisionId?: DecisionId;
    },
  ): Promise<DecisionLedgerEntry>;
  /** Workspace Decision Ledger operations (specs/cross-lab-5x5-council.md). */
  listDecisions(params: ModelComparisonWorkspaceRef): Promise<DecisionLedgerEntry[]>;
  getDecision(params: ModelComparisonWorkspaceRef & { decisionId: DecisionId }): Promise<DecisionLedgerEntry | null>;
  supersedeDecision(
    params: ModelComparisonWorkspaceRef & { decisionId: DecisionId; supersededByDecisionId: DecisionId },
  ): Promise<DecisionLedgerEntry>;
  exportDecisionLedgerMarkdown(params: ModelComparisonWorkspaceRef): Promise<{ markdown: string }>;
  exportDecisionClaimCapsule(
    params: ModelComparisonWorkspaceRef & {
      decisionId: DecisionId;
      candidateRevision?: string;
      rerunCommand?: string;
    },
  ): Promise<ClaimCapsule>;
  readonly onDidChangeComparison: Event<ModelComparisonChange>;
  readonly onDidChangeDecisionLedger: Event<DecisionLedgerChange>;
}

export const IModelComparisonService = createServiceDescriptor<IModelComparisonService>(
  ServiceChannels.ModelComparisons,
);
