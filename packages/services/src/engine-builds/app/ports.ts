// Engine builds (specs/agent-built-inference-engines.md): what the run owner needs from outside.
// The Local Host wires these to Orvlet-owned run storage and the bundled Orvlet Engine; tests pass fakes.
import type {
  AttemptRecord,
  CandidateRecord,
  CheckpointIdentity,
  EngineBuildEvaluation,
  EngineBuildKernelDigest,
  EngineBuildMeasurement,
  EngineBuildRunState,
  EngineBuildWorkload,
  EngineProfile,
  FrozenRun,
  PhysicalLimits,
  SealManifest,
  TargetIdentity,
} from "../domain/engineBuildModel.js";

export interface EngineBuildStorePort {
  /** Write-once: refuses to replace an existing frozen run. */
  createRun(run: FrozenRun, state: EngineBuildRunState): Promise<void>;
  readRun(runId: string): Promise<{ run: FrozenRun; state: EngineBuildRunState } | null>;
  listRuns(): Promise<string[]>;
  writeState(state: EngineBuildRunState): Promise<void>;
  /** Write-once per candidate id. */
  createCandidate(candidate: CandidateRecord): Promise<void>;
  listCandidates(runId: string): Promise<CandidateRecord[]>;
  /** Attempts move from `reserved` to one settled status exactly once. */
  writeAttempt(attempt: AttemptRecord): Promise<void>;
  listAttempts(runId: string): Promise<AttemptRecord[]>;
  writeEvaluation(runId: string, evaluation: EngineBuildEvaluation): Promise<void>;
  listEvaluations(runId: string): Promise<EngineBuildEvaluation[]>;
  /** Copies the package files, writes the manifest, then makes the package read-only. */
  sealPackage(runId: string, manifest: Omit<SealManifest, "files" | "packageDigest">, files: Array<{ path: string; contents: string }>): Promise<SealManifest>;
  readSeal(runId: string, candidateId: string): Promise<SealManifest | null>;
  /** Re-hashes every sealed file; false when anything changed. */
  verifySeal(runId: string, candidateId: string): Promise<boolean>;
}

export interface EngineBuildInspectorPort {
  inspectCheckpoint(modelPath: string): Promise<CheckpointIdentity>;
  inspectTarget(engineBinary: string): Promise<TargetIdentity>;
  physicalLimits(engineBinary: string, weightBytes: number): Promise<PhysicalLimits>;
  sha256File(path: string): Promise<string>;
}

export interface EngineBuildMeasureRequest {
  engineBinary: string;
  modelPath: string;
  profile: EngineProfile;
  workloads: EngineBuildWorkload[];
  deadlineMs: number;
  signal: AbortSignal;
}

export interface EngineBuildServeHandle {
  /** OpenAI-compatible base URL (`…/v1`) and the per-run bearer token. */
  baseUrl: string;
  token: string;
  modelId: string;
  /** For a `fusedDecode` candidate: the kernels the engine generated after this load (name, digest, size). */
  kernels?: EngineBuildKernelDigest[];
  /** Stops the engine process tree and resolves once it has exited. */
  stop(): Promise<{ processTreeEnded: boolean }>;
}

export interface EngineBuildRuntimePort {
  /** Loads the checkpoint with the profile, runs warmups and repetitions, and ends the process tree. */
  measure(request: EngineBuildMeasureRequest): Promise<{ measurement: EngineBuildMeasurement; processTreeEnded: boolean }>;
  serve(request: Omit<EngineBuildMeasureRequest, "workloads" | "deadlineMs">): Promise<EngineBuildServeHandle>;
}

/** Only one model-loading measurement or serving process holds the device at a time. */
export interface EngineBuildDeviceLockPort {
  acquire(owner: string): Promise<{ release(): Promise<void> }>;
  holder(): Promise<string | null>;
}

export interface EngineBuildClock {
  now(): Date;
  newId(prefix: string): string;
  sha256(text: string): string;
}
