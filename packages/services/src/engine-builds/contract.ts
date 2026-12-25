/**
 * Engine builds module public contract (specs/agent-built-inference-engines.md): the Local Host
 * owner of bespoke engine-build runs for one exact local checkpoint, one target Mac and one frozen
 * workload. Persistence, process control and hashing are internal.
 */
export type {
  AttemptRecord,
  CandidateProposal,
  CandidateRecord,
  EngineBuildCriteria,
  EngineBuildBudgets,
  EngineBuildEvaluation,
  EngineBuildMeasurement,
  EngineBuildRunRequest,
  EngineBuildRunState,
  EngineBuildWorkload,
  EngineProfile,
  FrozenRun,
  SealManifest,
} from "./domain/engineBuildModel.js";
import type {
  AttemptRecord,
  CandidateRecord,
  EngineBuildEvaluation,
  EngineBuildRunState,
  FrozenRun,
  SealManifest,
} from "./domain/engineBuildModel.js";

export interface EngineBuildRunSnapshot {
  run: FrozenRun;
  state: EngineBuildRunState;
  candidates: CandidateRecord[];
  attempts: AttemptRecord[];
  evaluations: EngineBuildEvaluation[];
}

export interface EngineBuildServedCandidate {
  /** OpenAI-compatible base URL (`…/v1`) of the Orvlet Engine serving the selected package. */
  baseUrl: string;
  token: string;
  modelId: string;
  /** Ends the serving engine's process tree and releases the device. */
  stop(): Promise<{ processTreeEnded: boolean }>;
}

export interface IEngineBuildService {
  /** From an explicit user command: freezes checkpoint, target, workloads, criteria, budgets and limits. */
  createRun(request: unknown): Promise<EngineBuildRunSnapshot>;
  snapshot(runId: string): Promise<EngineBuildRunSnapshot>;
  /** An agent's or user's candidate profile, budgeted and source-frozen; unknown knobs are refused. */
  proposeCandidate(runId: string, proposal: unknown): Promise<CandidateRecord>;
  /** Reserves and settles one attempt (also on failure, timeout or cancellation) and records the gates. */
  evaluate(runId: string, candidateId: string, options?: { signal?: AbortSignal }): Promise<{ attempt: AttemptRecord; evaluation: EngineBuildEvaluation | null }>;
  seal(runId: string, candidateId: string): Promise<SealManifest>;
  /** Only the user selects, and only a sealed, unchanged, eligible candidate. */
  select(runId: string, candidateId: string, by: "user"): Promise<EngineBuildRunState>;
  serveSelected(runId: string): Promise<EngineBuildServedCandidate>;
  stop(runId: string, reason: string): Promise<EngineBuildRunState>;
  /** Adds a bounded segment; frozen criteria and sealed evidence are unchanged. */
  resume(runId: string, reason: string): Promise<EngineBuildRunState>;
}

