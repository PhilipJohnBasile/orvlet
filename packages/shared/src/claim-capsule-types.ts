/**
 * Public types and constants for pre-registered claim capsules
 * (specs/claim-capsules-and-verifier-receipts.md).
 */
import type {
  SignedVerifierReceipt,
  VerifierReceipt,
  VerifierReceiptPolicy,
  WispVerifierAuditReceipt,
} from "./verifier-receipt.js";

export const CLAIM_CAPSULE_STATES = ["draft", "registered", "run", "verdict", "corrected", "superseded"] as const;
export type ClaimCapsuleState = (typeof CLAIM_CAPSULE_STATES)[number];

export const CLAIM_VERDICT_OUTCOMES = ["cleared", "not_cleared", "refuted", "inconclusive"] as const;
export type ClaimVerdictOutcome = (typeof CLAIM_VERDICT_OUTCOMES)[number];

export const DEFAULT_SPDX_ALLOWLIST = ["apache-2.0", "mit"] as const;

export const MUTANT_CONTROL_KINDS = [
  "trivial_stub",
  "wrong_return",
  "reward_hack_bypass",
  "other",
] as const;
export type MutantControlKind = (typeof MUTANT_CONTROL_KINDS)[number];

export interface ClaimCapsuleRegistered {
  decisionRule: string;
  registeredAt: string;
  positiveControl: string;
}

export interface ClaimCapsuleRerun {
  command: string;
  workingDirectory?: string;
  notes?: string;
}

export interface ClaimCapsuleReceipt {
  sha256: string;
  recordedAt: string;
  positiveControlObserved?: boolean;
  data?: unknown;
  url?: string;
  verifierReceipt?: VerifierReceipt | SignedVerifierReceipt | WispVerifierAuditReceipt;
  additionalTimestamps?: readonly string[];
}

export interface ClaimCapsuleVerdict {
  outcome: ClaimVerdictOutcome;
  summary: string;
  decidedAt?: string;
}

export interface ClaimCapsuleCorrection {
  date: string;
  originalText: string;
  correctedText: string;
  reason: string;
  field?: string;
}

export interface ClaimLicenseLineageEntry {
  artifact: string;
  license: string;
  source?: string;
}

export interface ClaimLicenseLineage {
  readOnlyEvalOnly?: boolean;
  inputs: readonly ClaimLicenseLineageEntry[];
}

export interface ClaimBlindPassBudget {
  family?: string;
  used: number;
  limit?: number;
}

export interface ClaimQuantParityReceipt {
  logitCosine: number;
  argmaxAgreement: number;
  verifierRevisionSha256?: string;
  auditSuiteSha256?: string;
  recordedAt?: string;
}

export interface ClaimDevSlicePassTarget {
  datasetSliceSha256: string;
  metric: string;
  targetPassRate: number;
  targetAboveTeacherExplicitlyRegistered?: boolean;
  rationale?: string;
}

export interface ClaimTeacherBaseline {
  datasetSliceSha256: string;
  teacherModel: string;
  teacherPassRate: number;
  unprivileged: boolean;
  receiptSha256?: string;
  recordedAt?: string;
}

export interface ClaimKilledMutant {
  name: string;
  kind: MutantControlKind;
  verdict: string;
  killed: boolean;
}

export interface ClaimMutantControls {
  goldPassRate: number;
  missingToolchainTreatedAsFail: boolean;
  killedMutants: readonly ClaimKilledMutant[];
}

export interface ClaimHardwareGuard {
  contentionDetected: boolean;
  activeGpuProcesses?: readonly string[];
  warmP50Ms?: number;
  fixedWorkMsPerToken?: number;
  horizonTokens?: number;
}

export interface ClaimStageSnapshot {
  stageId: string;
  manifestSha256: string;
  checkpointSha256: string;
  parentStageSha256?: string;
  backupRef?: string;
  createdAt: string;
}

export interface ClaimRetrievalRankerAudit {
  rankerFilesAudited: readonly string[];
  hardcodedRepoPathBoosts: boolean;
  literalBenchmarkLookupMatches: readonly {
    file: string;
    line?: number;
    pattern: string;
    snippet?: string;
  }[];
}

export interface ClaimBlindHoldoutSlice {
  holdoutSliceSha256: string;
  unseenRepoCount: number;
  postCutoffCaseCount: number;
  trainingOverlapRepoCount: number;
  baselineName: string;
  candidateMetric: number;
  baselineMetric: number;
  /** Advisory only: the validator recomputes the paired-bootstrap lift from raw cases and never trusts this flag. */
  statisticallyPositiveLift?: boolean;
  /** Absolute location of the holdout labels; must be outside every agent-readable root (`holdoutIsolation`). */
  holdoutLabelsPath?: string;
  p95LatencyMs?: number;
  maxP95LatencyMs?: number;
}

/** Filesystem facts about holdout labels, gathered by an adapter such as `--holdout-labels-path`. */
export interface ClaimHoldoutLabelsIsolationProbe {
  readonly labelsPath: string;
  readonly insideRepository: boolean;
  readonly insideAgentWorkspace: boolean;
  readonly groupOrWorldWritable: boolean;
  readonly worldReadable: boolean;
}

export interface ClaimRetrievalGate {
  rankerAudit: ClaimRetrievalRankerAudit;
  blindHoldout: ClaimBlindHoldoutSlice;
}

export interface ClaimCapsuleGovernance {
  candidateRevision: string;
  gateId?: string;
  licenseLineage?: ClaimLicenseLineage;
  strataSha256?: string;
  blindPassBudget?: ClaimBlindPassBudget;
  quantParityReceipt?: ClaimQuantParityReceipt;
  devSlicePassTarget?: ClaimDevSlicePassTarget;
  teacherBaseline?: ClaimTeacherBaseline;
  mutantControls?: ClaimMutantControls;
  hardwareGuard?: ClaimHardwareGuard;
  stageSnapshot?: ClaimStageSnapshot;
  retrievalGate?: ClaimRetrievalGate;
}

export interface ClaimCapsule {
  version?: 1;
  capsule: string;
  state: ClaimCapsuleState;
  title: string;
  claim: string;
  registered?: ClaimCapsuleRegistered;
  environment?: Record<string, unknown>;
  rerun?: ClaimCapsuleRerun;
  receipt?: ClaimCapsuleReceipt;
  receipts?: readonly ClaimCapsuleReceipt[];
  verdict?: ClaimCapsuleVerdict;
  corrections?: readonly ClaimCapsuleCorrection[];
  supersededBy?: string;
  governance?: ClaimCapsuleGovernance;
}

export interface ClaimCapsuleValidationOptions {
  readonly expectedCandidateRevision?: string;
  readonly expectedHoldoutSha256?: string;
  readonly licenseAllowlist?: readonly string[];
  readonly verifierPolicy?: VerifierReceiptPolicy;
  readonly minQuantLogitCosine?: number;
  readonly minQuantArgmaxAgreement?: number;
  /** Optional raw capsule JSON text so embedded Python verifier receipts preserve `0.0` float lexemes. */
  readonly rawCapsuleJson?: string;
  /** Optional map of ranker file paths -> source text to scan deterministically for FM-BENCHMARK-LOOKUP-MEMORIZATION. */
  readonly rankerSources?: Readonly<Record<string, string>>;
  /** Adapter-verified facts about the holdout labels location (`holdoutIsolation`). */
  readonly holdoutIsolation?: ClaimHoldoutLabelsIsolationProbe;
  /** Absolute roots the implementing agent can read; a declared `holdoutLabelsPath` must be outside them. */
  readonly agentReadableRoots?: readonly string[];
}

export interface ClaimCapsuleValidationFinding {
  readonly code: string;
  readonly message: string;
  readonly field?: string;
}

export type ClaimCapsuleEffectiveStatus =
  | "draft"
  | "registered"
  | "run"
  | "cleared"
  | "not_cleared"
  | "refuted"
  | "inconclusive"
  | "corrected"
  | "superseded"
  | "stale"
  | "invalid";

export type ClaimCapsuleGateStatus = "cleared" | "failed" | "inconclusive";

export interface ClaimCapsuleValidationResult {
  readonly valid: boolean;
  readonly state: ClaimCapsuleState | null;
  readonly effectiveStatus: ClaimCapsuleEffectiveStatus;
  readonly stale: boolean;
  readonly checks: Readonly<Record<string, boolean>>;
  readonly findings: readonly ClaimCapsuleValidationFinding[];
  readonly reasons: readonly string[];
}
